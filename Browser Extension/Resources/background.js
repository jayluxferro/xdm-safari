"use strict";

(() => {
// ==== logger.js ====
class Logger {
    constructor() {
        this.loggingEnabled = false;
    }

    log(content) {
        if (this.loggingEnabled) {
            console.log(content);
        }
    }
}

// ==== blocked-sites.js ====
/**
 * Sites the extension never takes anything from, matching XDM's BlockedSites.kt.
 * Unlike XDM's blockedHosts, this list is not configurable.
 */
const { BLOCKED_MATCH_PATTERNS, isBlockedHost, isBlockedUrl } = (() => {
    const BLOCKED_DOMAINS = [
        "youtube.com",
        "youtu.be",
        "youtube-nocookie.com",
        "youtubekids.com",
        "ytimg.com"
    ];

    const BLOCKED_MATCH_PATTERNS = BLOCKED_DOMAINS.map(d => "*://*." + d + "/*");

    function isBlockedHost(hostname) {
        if (!hostname) {
            return false;
        }
        const host = hostname.toLowerCase().replace(/\.$/, "");
        return BLOCKED_DOMAINS.some(d => host === d || host.endsWith("." + d));
    }

    function isBlockedUrl(url) {
        if (!url) {
            return false;
        }
        try {
            return isBlockedHost(new URL(url).hostname);
        } catch (e) {
            return false;
        }
    }

    return { BLOCKED_MATCH_PATTERNS, isBlockedHost, isBlockedUrl };
})();

// ==== connector.js ====
const { APP_BASE_URL, XDM_HEADERS, Connector } = (() => {
const api = globalThis.browser || globalThis.chrome;

const APP_BASE_URL = "http://127.0.0.1:8597";
const NATIVE_APP_ID = "org.sperixlabs.xdm.extension";

/**
 * Sent with every request so XDM can identify the Safari extension and version.
 */
const XDM_HEADERS = { "X-XDM-Extension": "safari/" + api.runtime.getManifest().version };

/** Floor on how fast the long poll may be re-issued after an immediate empty reply. */
const MIN_POLL_INTERVAL_MS = 1000;

/**
 * Floor on how often the extension may reach out to XDM looking for it.
 */
const MIN_CONNECT_INTERVAL_MS = 5000;

/**
 * How long a /sync may take before XDM is taken to be absent.
 */
const SYNC_TIMEOUT_MS = 3000;

/** Name of the one watchdog alarm. */
const WATCHDOG_ALARM = "xdm-watchdog";

function fetchWithTimeout(url, options, timeoutMs) {
    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
        return fetch(url, Object.assign({}, options, { signal: AbortSignal.timeout(timeoutMs) }));
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    return fetch(url, Object.assign({}, options, { signal: controller.signal }))
        .finally(() => clearTimeout(timer));
}

class Connector {
    constructor(onMessage, onDisconnect) {
        this.logger = new Logger();
        this.onMessage = onMessage;
        this.onDisconnect = onDisconnect;
        this.connected = undefined;
        this.version = 0;
        this.instanceId = undefined;
        this.polling = false;
        this.lastAttemptAt = 0;
        this.attempt = undefined;
        this.clientId = undefined;
    }

    connect() {
        this.ensureWatchdog();
        if (api.alarms && api.alarms.onAlarm) {
            api.alarms.onAlarm.addListener(this.onTimer.bind(this));
        }
        return this.tryConnect("worker started");
    }

    ensureWatchdog() {
        if (!api.alarms) {
            return;
        }
        try {
            const p = api.alarms.get(WATCHDOG_ALARM);
            if (p && typeof p.then === "function") {
                p.then(alarm => {
                    if (!alarm) {
                        api.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 1 });
                    }
                }, () => { });
            } else {
                api.alarms.get(WATCHDOG_ALARM, alarm => {
                    if (!alarm) {
                        api.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 1 });
                    }
                });
            }
        } catch (e) {
            // alarms optional
        }
    }

    resetAlarms() {
        if (!api.alarms) {
            return;
        }
        try {
            const p = api.alarms.clearAll();
            if (p && typeof p.then === "function") {
                p.then(() => this.ensureWatchdog(), () => this.ensureWatchdog());
            } else {
                api.alarms.clearAll(() => this.ensureWatchdog());
            }
        } catch (e) {
            this.ensureWatchdog();
        }
    }

    onTimer() {
        this.tryConnect("watchdog alarm");
    }

    disconnect() {
        this.polling = false;
        this.connected = false;
        this.version = 0;
        this.instanceId = undefined;
        this.onDisconnect();
    }

    isConnected() {
        return this.connected;
    }

    tryConnect(reason) {
        if (this.polling) {
            return Promise.resolve();
        }
        if (this.attempt) {
            return this.attempt;
        }
        const since = Date.now() - this.lastAttemptAt;
        if (since < MIN_CONNECT_INTERVAL_MS) {
            this.logger.log("Not looking for XDM (" + reason + "): last attempt " + since + "ms ago");
            return Promise.resolve();
        }
        this.lastAttemptAt = Date.now();
        this.logger.log("Looking for XDM (" + reason + ")");
        this.attempt = fetchWithTimeout(APP_BASE_URL + "/sync", { headers: XDM_HEADERS }, SYNC_TIMEOUT_MS)
            .then(this.onResponse.bind(this))
            .catch(() => this.disconnect())
            .finally(() => { this.attempt = undefined; });
        return this.attempt;
    }

    onResponse(res) {
        if (!res || !res.ok) {
            this.disconnect();
            return;
        }
        this.connected = true;
        this.startLongPoll();
        return res.json().then(json => this.applyMessage(json)).catch(() => this.disconnect());
    }

    applyMessage(json) {
        if (!json) {
            return;
        }
        if (json.instanceId && json.instanceId !== this.instanceId) {
            this.logger.log("XDM instance " + json.instanceId + " (was " + this.instanceId + ")");
            this.instanceId = json.instanceId;
            this.version = 0;
        }
        if (typeof json.version === "number") {
            if (json.version < this.version) {
                this.logger.log("Ignoring stale state v" + json.version + " (have v" + this.version + ")");
                return;
            }
            this.version = json.version;
        }
        this.onMessage(json);
    }

    async getClientId() {
        if (this.clientId) {
            return this.clientId;
        }
        try {
            const stored = await api.storage.local.get("xdmClientId");
            let id = stored && stored.xdmClientId;
            if (!id) {
                id = crypto.randomUUID();
                await api.storage.local.set({ xdmClientId: id });
            }
            this.clientId = id;
        } catch (err) {
            this.clientId = crypto.randomUUID();
        }
        return this.clientId;
    }

    startLongPoll() {
        if (this.polling) {
            return;
        }
        this.polling = true;
        this.pollOnce();
    }

    async pollOnce() {
        if (!this.polling) {
            return;
        }
        const startedAt = Date.now();
        try {
            const clientId = await this.getClientId();
            const res = await fetch(APP_BASE_URL + "/poll", {
                method: "POST",
                headers: XDM_HEADERS,
                body: JSON.stringify({ clientId: clientId, version: this.version })
            });
            if (!res.ok && res.status !== 204) {
                this.polling = false;
                this.verifyConnection();
                return;
            }
            this.connected = true;
            if (res.status === 200) {
                const json = await res.json();
                if (json && json.bye === true) {
                    this.logger.log("XDM is shutting down");
                    this.disconnect();
                    return;
                }
                this.applyMessage(json);
                this.pollOnce();
                return;
            }
            const elapsed = Date.now() - startedAt;
            if (elapsed < MIN_POLL_INTERVAL_MS) {
                setTimeout(() => this.pollOnce(), MIN_POLL_INTERVAL_MS - elapsed);
            } else {
                this.pollOnce();
            }
        } catch (err) {
            this.polling = false;
            this.verifyConnection();
        }
    }

    verifyConnection() {
        this.lastAttemptAt = Date.now();
        fetchWithTimeout(APP_BASE_URL + "/sync", { headers: XDM_HEADERS }, SYNC_TIMEOUT_MS)
            .then(this.onResponse.bind(this))
            .catch(() => this.disconnect());
    }

    postMessage(url, data) {
        this.lastAttemptAt = Date.now();
        return fetch(APP_BASE_URL + url, {
            method: "POST",
            headers: XDM_HEADERS,
            body: JSON.stringify(data)
        })
            .then(this.onResponse.bind(this))
            .catch(() => this.disconnect());
    }

    async launchApp() {
        try {
            if (api.runtime && typeof api.runtime.sendNativeMessage === "function") {
                const reply = await api.runtime.sendNativeMessage(NATIVE_APP_ID, { action: "launchXDM" });
                if (reply && reply.ok) {
                    return true;
                }
            }
        } catch (err) {
            this.logger.log("Native launch failed: " + ((err && err.message) || err));
        }
        return false;
    }
}

return { APP_BASE_URL, XDM_HEADERS, Connector };
})();

// ==== request-watcher.js ====
const RequestWatcher = (() => {
const api = globalThis.browser || globalThis.chrome;

const REQUEST_TTL_MS = 60000;
const DOWNLOAD_RESOURCE_TYPES = new Set(["main_frame", "sub_frame", "other"]);
const INLINE_TYPE = /^\s*(text\/|image\/|video\/|audio\/|application\/(pdf|json|xml|xhtml\+xml|javascript|ogg)\b|[^;]*\+xml\b)/i;
// An HLS playlist response is held this long for its text from the page (hls-hook.js) before it is
// reported without it.
const PLAYLIST_HOLD_MS = 1500;
// Text that arrived before its response was reported is kept this long, and at most this many.
const PLAYLIST_BODY_TTL_MS = 10000;
const PLAYLIST_BODY_MAX = 32;
const PLAYLIST_BODY_MAX_CHARS = 256 * 1024;
const M3U8_PATH = /\.m3u8(?:$|[/;])/i;

function addWebRequestListener(eventObj, callback, filter, extraInfoSpec) {
    if (!eventObj) {
        return;
    }
    if (extraInfoSpec && extraInfoSpec.length) {
        try {
            eventObj.addListener(callback, filter, extraInfoSpec);
            return;
        } catch (e) {
            // Safari versions that reject extraInfoSpec fall back to the default non-blocking listener.
        }
    }
    eventObj.addListener(callback, filter);
}

class RequestWatcher {
    constructor(callback, downloadCallback) {
        this.logger = new Logger();
        this.blockedHosts = [];
        this.mediaExts = [];
        this.requestMap = new Map();
        this.callback = callback;
        this.downloadCallback = downloadCallback;
        this.mediaTypes = [];
        this.onBeforeSendHeadersEventCallback = this.onSendHeadersEvent.bind(this);
        this.onSendHeadersEventCallback = this.onSendHeadersEvent.bind(this);
        this.onHeadersReceivedEventCallback = this.onHeadersReceivedEvent.bind(this);
        this.onErrorOccurredEventCallback = this.onErrorOccurredEvent.bind(this);
        this.urlPatterns = [];
        this.requestFileExts = [];
        // Held while the background is starting up so requests that woke it
        // are evaluated once XDM's config arrives.
        this.gate = null;
        this.registered = false;
        this.heldPlaylists = new Map();
        this.playlistBodies = new Map();
    }

    updateConfig(config) {
        if (config.blockedHosts) {
            this.blockedHosts = config.blockedHosts;
        }
        if (config.mediaExts) {
            this.mediaExts = config.mediaExts;
        }
        if (config.mediaTypes) {
            this.mediaTypes = config.mediaTypes;
        }
        if (config.requestFileExts) {
            this.requestFileExts = config.requestFileExts;
        }
        if (config.urlPatterns) {
            this.urlPatterns = config.urlPatterns.map(pattern => {
                try {
                    return new RegExp(pattern, "i");
                } catch (e) {
                    return null;
                }
            }).filter(Boolean);
        }
    }

    isMatchingRequest(res) {
        if (res.statusCode < 200 || res.statusCode >= 300) {
            return false;
        }
        let u;
        try {
            u = new URL(res.url);
        } catch (e) {
            return false;
        }

        const hostName = u.host;
        if (this.blockedHosts.find(h => hostName.indexOf(h) >= 0)) {
            return false;
        }

        const path = u.pathname;
        const upath = path.toUpperCase();
        if (this.mediaExts.find(e => upath.endsWith("." + e.toUpperCase()))) {
            return true;
        }

        if (this.requestFileExts.find(e => upath.endsWith(e))) {
            return true;
        }

        try {
            if (this.urlPatterns.find(re => re.test(res.url))) {
                return true;
            }
        } catch (e) {
            // ignore bad pattern
        }

        const headers = res.responseHeaders || [];
        const mediaType = headers.find(h => h && h.name && h.name.toUpperCase() === "CONTENT-TYPE");
        const mimeValue = mediaType ? (mediaType.value || "").toLowerCase() : "";
        if (mimeValue && this.mediaTypes.find(m => mimeValue.indexOf(m.toLowerCase()) >= 0)) {
            return true;
        }
        return false;
    }

    isDownloadCandidate(res) {
        if (res.type && !DOWNLOAD_RESOURCE_TYPES.has(res.type)) {
            return false;
        }
        if (res.statusCode < 200 || res.statusCode >= 300 || res.statusCode === 204 || res.statusCode === 205) {
            return false;
        }
        let u;
        try {
            u = new URL(res.url);
        } catch (e) {
            return false;
        }
        const hostName = u.host;
        if (this.blockedHosts.find(h => hostName.indexOf(h) >= 0)) {
            return false;
        }
        const headers = res.responseHeaders || [];
        const disposition = headers.find(h => h && h.name && h.name.toUpperCase() === "CONTENT-DISPOSITION");
        if (disposition && /^\s*attachment\b/i.test(disposition.value || "")) {
            return true;
        }
        const contentType = headers.find(h => h && h.name && h.name.toUpperCase() === "CONTENT-TYPE");
        if (contentType && (contentType.value || "").trim()) {
            return !INLINE_TYPE.test(contentType.value);
        }
        // When Safari omits responseHeaders, still allow pathname-extension check in downloadCallback.
        return headers.length === 0;
    }

    onSendHeadersEvent(info) {
        const prev = this.requestMap.get(info.requestId);
        info.originUrl = prev ? prev.originUrl : info.url;
        if (prev && prev.requestHeaders && (!info.requestHeaders || info.requestHeaders.length === 0)) {
            info.requestHeaders = prev.requestHeaders;
        }
        this.requestMap.delete(info.requestId);
        this.requestMap.set(info.requestId, info);
        this.sweep();
    }

    onHeadersReceivedEvent(res) {
        const reqId = res.requestId;
        const req = this.requestMap.get(reqId) || {
            requestId: reqId,
            method: res.method || "GET",
            url: res.url,
            originUrl: res.url,
            tabId: res.tabId,
            initiator: res.initiator,
            requestHeaders: []
        };
        if (res.statusCode >= 300 && res.statusCode < 400) {
            if (!this.requestMap.has(reqId)) {
                this.requestMap.set(reqId, req);
            }
            return;
        }
        this.requestMap.delete(reqId);
        if (this.gate) {
            this.gate.then(() => this.onResponse(req, res));
            return;
        }
        this.onResponse(req, res);
    }

    async onResponse(req, res) {
        if (!this.registered) {
            return;
        }
        if (!res.url || res.url.startsWith(APP_BASE_URL + "/")) {
            return;
        }
        const isGet = !req.method || req.method === "GET";
        const candidate = isGet && this.downloadCallback && this.isDownloadCandidate(res);
        const media = this.callback && isGet && this.isMatchingRequest(res);
        if (!candidate && !media) {
            return;
        }
        if (isBlockedUrl(res.url) || isBlockedUrl(req.initiator) || isBlockedUrl(res.originUrl) || isBlockedUrl(res.documentUrl)) {
            return;
        }
        const data = this.createRequestData(req, res, null, null, req.tabId);
        if (req.originUrl && req.originUrl !== data.url) {
            data.sourceUrl = req.originUrl;
        }
        const isDownload = candidate && this.downloadCallback(data, res) === true;
        if (isDownload) {
            data.download = true;
        } else if (!media) {
            return;
        }
        let tab = null;
        if (req.tabId !== undefined && req.tabId !== -1) {
            try {
                tab = await api.tabs.get(req.tabId);
            } catch (e) {
                tab = null;
            }
            if (tab && isBlockedUrl(tab.url)) {
                return;
            }
            if (tab) {
                data.tabTitle = tab.title;
                data.tabUrl = tab.url;
            }
        }
        // Safari strips Cookie headers from webRequest.HTTPHeaders; populate from browser.cookies.
        if (!data.cookie) {
            data.cookie = await this.readCookiesForUrl(res.url, tab && tab.cookieStoreId);
        }
        if (!this.registered) {
            return;
        }
        if (isDownload) {
            this.callback(data);
            return;
        }
        this.reportMedia(data, req.tabId);
    }

    async readCookiesForUrl(url, storeId) {
        if (!api.cookies || typeof api.cookies.getAll !== "function") {
            return undefined;
        }
        try {
            const query = storeId ? { url: url, storeId: storeId } : { url: url };
            const cookies = await api.cookies.getAll(query);
            if (cookies && cookies.length > 0) {
                return cookies.map(c => c.name + "=" + c.value).join("; ");
            }
        } catch (e) {
            if (storeId) {
                try {
                    const cookies = await api.cookies.getAll({ url: url });
                    if (cookies && cookies.length > 0) {
                        return cookies.map(c => c.name + "=" + c.value).join("; ");
                    }
                } catch (e2) {
                    // ignore
                }
            }
        }
        return undefined;
    }

    reportMedia(data, tabId) {
        if (tabId === -1 || tabId === undefined || !this.isPlaylistResponse(data)) {
            this.callback(data);
            return;
        }
        const key = this.playlistKey(tabId, data.url);
        if (!key) {
            this.callback(data);
            return;
        }
        const body = this.playlistBodies.get(key);
        if (body && Date.now() - body.ts <= PLAYLIST_BODY_TTL_MS) {
            this.playlistBodies.delete(key);
            data.manifestBody = body.text;
            this.callback(data);
            return;
        }
        this.releasePlaylist(key);
        const timer = setTimeout(() => this.releasePlaylist(key), PLAYLIST_HOLD_MS);
        this.heldPlaylists.set(key, { data: data, timer: timer });
    }

    releasePlaylist(key) {
        const held = this.heldPlaylists.get(key);
        if (!held) {
            return;
        }
        clearTimeout(held.timer);
        this.heldPlaylists.delete(key);
        this.registered && this.callback(held.data);
    }

    onPlaylistBody(tabId, url, text) {
        if (!this.registered || tabId === undefined || tabId === -1 || typeof text !== "string"
            || text.length > PLAYLIST_BODY_MAX_CHARS) {
            return;
        }
        const key = this.playlistKey(tabId, url);
        if (!key) {
            return;
        }
        const held = this.heldPlaylists.get(key);
        if (held) {
            held.data.manifestBody = text;
            this.releasePlaylist(key);
            return;
        }
        const now = Date.now();
        this.playlistBodies.delete(key);
        this.playlistBodies.set(key, { text: text, ts: now });
        for (const [k, v] of this.playlistBodies) {
            if (now - v.ts <= PLAYLIST_BODY_TTL_MS && this.playlistBodies.size <= PLAYLIST_BODY_MAX) {
                break;
            }
            this.playlistBodies.delete(k);
        }
    }

    isPlaylistResponse(data) {
        for (const name in data.responseHeaders) {
            if (name.toLowerCase() === "content-type"
                && data.responseHeaders[name].some(v => /mpegurl/i.test(v || ""))) {
                return true;
            }
        }
        try {
            return M3U8_PATH.test(new URL(data.url).pathname);
        } catch (e) {
            return false;
        }
    }

    playlistKey(tabId, url) {
        try {
            const u = new URL(url);
            u.hash = "";
            return tabId + " " + u.href;
        } catch (e) {
            return null;
        }
    }

    sweep() {
        const now = Date.now();
        for (const [id, req] of this.requestMap) {
            if (now - req.timeStamp <= REQUEST_TTL_MS) {
                break;
            }
            this.requestMap.delete(id);
        }
    }

    onErrorOccurredEvent(info) {
        this.requestMap.delete(info.requestId);
    }

    register() {
        if (this.registered || !api.webRequest) {
            return;
        }
        this.registered = true;
        const filter = { urls: ["http://*/*", "https://*/*"] };
        addWebRequestListener(api.webRequest.onBeforeSendHeaders, this.onBeforeSendHeadersEventCallback, filter, ["requestHeaders"]);
        addWebRequestListener(api.webRequest.onSendHeaders, this.onSendHeadersEventCallback, filter, ["requestHeaders"]);
        addWebRequestListener(api.webRequest.onHeadersReceived, this.onHeadersReceivedEventCallback, filter, ["responseHeaders"]);
        addWebRequestListener(api.webRequest.onErrorOccurred, this.onErrorOccurredEventCallback, filter);
    }

    unRegister() {
        if (!this.registered || !api.webRequest) {
            return;
        }
        this.registered = false;
        this.requestMap.clear();
        for (const held of this.heldPlaylists.values()) {
            clearTimeout(held.timer);
        }
        this.heldPlaylists.clear();
        this.playlistBodies.clear();
        if (api.webRequest.onBeforeSendHeaders) {
            api.webRequest.onBeforeSendHeaders.removeListener(this.onBeforeSendHeadersEventCallback);
        }
        api.webRequest.onSendHeaders.removeListener(this.onSendHeadersEventCallback);
        api.webRequest.onHeadersReceived.removeListener(this.onHeadersReceivedEventCallback);
        api.webRequest.onErrorOccurred.removeListener(this.onErrorOccurredEventCallback);
    }

    createRequestData(req, res, title, tabUrl, tabId) {
        const data = {
            url: res.url,
            resourceType: res.type,
            tabTitle: title,
            requestHeaders: {},
            responseHeaders: {},
            cookie: undefined,
            method: req.method,
            userAgent: navigator.userAgent,
            tabUrl: tabUrl,
            tabId: tabId + ""
        };

        const cookies = [];

        if (req.requestHeaders) {
            req.requestHeaders.forEach(h => {
                if (h.name === "Cookie" || h.name === "cookie") {
                    cookies.push(h.value);
                }
                this.addToDict(data.requestHeaders, h.name, h.value);
            });
        }
        if (res.responseHeaders) {
            res.responseHeaders.forEach(h => {
                this.addToDict(data.responseHeaders, h.name, h.value);
            });
        }
        if (cookies.length > 0) {
            data.cookie = cookies.join("; ");
        }
        return data;
    }

    addToDict(dict, key, value) {
        let values = dict[key];
        if (values) {
            values.push(value);
        } else {
            dict[key] = [value];
        }
    }
}

return RequestWatcher;
})();

// ==== app.js ====
const App = (() => {
const api = globalThis.browser || globalThis.chrome;

const HOST_ORIGINS = ["*://*/*"];
const MAX_BATCH_ITEMS = 5000;
const OBSERVER_SCRIPT_ID = "xdm-rt-observer";
const INTERCEPTOR_CONFIG_KEY = "xdmInterceptorConfig";
const MUTED_SITES_KEY = "xdmMutedSites";
const TAB_BACK_GUARD_MS = 8000;
const DNR_RULE_ID_START = 10000;
const DNR_RULE_ID_END = 10999;
const DNR_BYPASS_ID_START = 20000;
const DNR_BYPASS_ID_END = 20099;
// Extensions Safari renders or plays inline in a tab/iframe — leave these out of DNR main_frame
// redirects so browsing PDFs/images/inline MP4s isn't disrupted (click/attachment capture still works).
const DNR_INLINE_EXTS = new Set([
    "PDF", "MP4", "WEBM", "MOV", "M4V", "MP3", "M4A", "AAC", "WAV", "OGG", "OPUS", "FLAC",
    "SVG", "PNG", "JPG", "JPEG", "GIF", "WEBP", "HTML", "HTM", "TXT", "JSON", "XML"
]);
const DNR_ALWAYS_EXCLUDED_DOMAINS = [
    "127.0.0.1",
    "localhost",
    "youtube.com",
    "youtu.be",
    "youtube-nocookie.com",
    "youtubekids.com",
    "ytimg.com"
];

/**
 * hls-hook.js runs in the page's MAIN world so it can observe HLS playlists loaded via fetch/XHR.
 * hls-relay.js, track-watcher.js and download-interceptor.js are declared statically in manifest.json.
 */
const HLS_MAIN_SCRIPT = {
    id: "xdm-hls-hook",
    js: ["hls-hook.js"],
    world: "MAIN",
    matches: ["http://*/*", "https://*/*"],
    excludeMatches: BLOCKED_MATCH_PATTERNS,
    allFrames: true,
    runAt: "document_start",
    persistAcrossSessions: true
};

/** Oldest XDM this extension is meant for; older ones get a warning in the popup. */
const MIN_XDM_VERSION = "9.0.9";
const XDM_DOWNLOAD_URL = "https://xtremedownloadmanager.com/download/?utm_source=extension";

function isOutdatedXdm(version) {
    if (!version) {
        return true;
    }
    const parts = v => v.replace(/^v/i, "").split("-")[0].split(".").map(n => parseInt(n, 10) || 0);
    const a = parts(version);
    const b = parts(MIN_XDM_VERSION);
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
        const d = (a[i] || 0) - (b[i] || 0);
        if (d !== 0) {
            return d < 0;
        }
    }
    return false;
}

function sessionStorageArea() {
    return (api.storage && api.storage.session) || api.storage.local;
}

class App {
    constructor() {
        this.logger = new Logger();
        this.videoList = [];
        this.blockedHosts = [];
        this.mutedSites = new Set();
        this.fileExts = [];
        this.requestWatcher = new RequestWatcher(
            this.onRequestDataReceived.bind(this),
            this.onDownloadCandidate.bind(this)
        );
        this.recentlySentDownloads = new Map();
        this.bypassedUrls = new Map();
        this.tabBackGuard = new Map();
        this.nextBypassRuleId = DNR_BYPASS_ID_START;
        this.lastDnrSignature = "";
        this.userDisabled = false;
        this.appEnabled = false;
        this.xdmVersion = "";
        this.hostAccess = false;
        this.onTabUpdateCallback = this.onTabUpdate.bind(this);
        this.activeTabId = -1;
        this.badgedTabs = null;
        this.connector = new Connector(this.onMessage.bind(this), this.onDisconnect.bind(this));
        this.started = false;
        this.ready = null;
    }

    start() {
        this.logger.log("starting...");
        const loaded = Promise.all([
            this.connector.connect(),
            this.restoreUserDisabled(),
            this.restoreMutedSites(),
            this.refreshHostAccess(),
            this.restoreActiveTab()
        ]);
        this.ready = loaded.then(() => {
            this.started = true;
            this.requestWatcher.gate = null;
            this.requestWatcher.updateConfig({
                blockedHosts: this.effectiveBlockedHosts()
            });
            this.syncInterceptorConfig();
            this.updateActionIcon();
            this.injectInterceptorIntoOpenTabs();
            this.logger.log("started.");
        });
        this.requestWatcher.gate = this.ready;
        this.register();
    }

    whenReady(fn) {
        if (this.started) {
            fn();
        } else {
            this.ready.then(fn);
        }
    }

    restoreUserDisabled() {
        return Promise.resolve(sessionStorageArea().get("userDisabled")).then(stored => {
            this.userDisabled = (stored && stored.userDisabled) === true;
        }, () => { });
    }

    normalizeHost(urlOrHost) {
        if (!urlOrHost) {
            return "";
        }
        const raw = String(urlOrHost).trim();
        if (!raw) {
            return "";
        }
        try {
            if (/^https?:\/\//i.test(raw)) {
                return new URL(raw).hostname.toLowerCase().replace(/\.$/, "");
            }
        } catch (e) {
            return "";
        }
        return raw.toLowerCase().replace(/^https?:\/\//, "").split("/")[0].split(":")[0].replace(/^\*\./, "").replace(/\.$/, "");
    }

    restoreMutedSites() {
        return Promise.resolve(api.storage.local.get(MUTED_SITES_KEY)).then(stored => {
            const list = stored && Array.isArray(stored[MUTED_SITES_KEY]) ? stored[MUTED_SITES_KEY] : [];
            this.mutedSites = new Set(list.map(h => this.normalizeHost(h)).filter(Boolean));
        }, () => { });
    }

    saveMutedSites() {
        return Promise.resolve(api.storage.local.set({
            [MUTED_SITES_KEY]: Array.from(this.mutedSites).sort()
        })).catch(() => { });
    }

    isSiteMuted(urlOrHost) {
        if (!this.mutedSites || this.mutedSites.size === 0) {
            return false;
        }
        const host = this.normalizeHost(urlOrHost);
        if (!host) {
            return false;
        }
        for (const site of this.mutedSites) {
            if (host === site || host.endsWith("." + site)) {
                return true;
            }
        }
        return false;
    }

    effectiveBlockedHosts() {
        return Array.from(new Set([...(this.blockedHosts || []), ...this.mutedSites]));
    }

    restoreActiveTab() {
        return Promise.resolve(api.tabs.query({ active: true, lastFocusedWindow: true })).then(tabs => {
            if (this.activeTabId === -1 && tabs && tabs[0]) {
                this.activeTabId = tabs[0].id + "";
            }
        }, () => { });
    }

    syncInterceptorConfig() {
        const mutedList = Array.from(this.mutedSites).sort();
        try {
            api.storage.local.set({
                [INTERCEPTOR_CONFIG_KEY]: {
                    enabled: this.isMonitoringEnabled(),
                    fileExts: this.fileExts || [],
                    blockedHosts: this.blockedHosts || [],
                    mutedSites: mutedList
                }
            });
        } catch (e) {
            // ignore
        }
        return this.syncDnrRules();
    }

    dnrExcludedDomains() {
        const set = new Set(DNR_ALWAYS_EXCLUDED_DOMAINS);
        for (const raw of this.effectiveBlockedHosts()) {
            const host = this.normalizeHost(raw);
            if (host && /^[a-z0-9.-]+$/.test(host)) {
                set.add(host);
            }
        }
        return Array.from(set).sort();
    }

    buildDnrRules(includeInitiatorExclusions) {
        const interceptBase = api.runtime.getURL("intercept.html");
        const excluded = this.dnrExcludedDomains();
        const exts = [];
        const seen = new Set();
        for (const raw of this.fileExts || []) {
            const ext = String(raw || "").trim().replace(/^\./, "").toUpperCase();
            if (!ext || !/^[A-Z0-9]+$/.test(ext) || DNR_INLINE_EXTS.has(ext) || seen.has(ext)) {
                continue;
            }
            seen.add(ext);
            exts.push(ext.toLowerCase());
        }
        const rules = [];
        let id = DNR_RULE_ID_START;
        const makeCondition = (regexFilter) => {
            const cond = {
                regexFilter: regexFilter,
                isUrlFilterCaseSensitive: false,
                resourceTypes: ["main_frame", "sub_frame"],
                excludedRequestDomains: excluded
            };
            if (includeInitiatorExclusions) {
                cond.excludedInitiatorDomains = excluded;
            }
            return cond;
        };
        for (const ext of exts) {
            if (id >= DNR_RULE_ID_END - 1) {
                break;
            }
            rules.push({
                id: id++,
                priority: 1,
                action: {
                    type: "redirect",
                    redirect: { regexSubstitution: interceptBase + "#\\1" }
                },
                condition: makeCondition("^(https?://[^?#]+\\." + ext + "([?#].*)?)$")
            });
        }
        // Catch S3 / GitHub / R2 / GCS signed downloads using response-content-disposition=attachment.
        rules.push({
            id: id++,
            priority: 1,
            action: {
                type: "redirect",
                redirect: { regexSubstitution: interceptBase + "#\\1" }
            },
            condition: makeCondition("^(https?://[^#]*[?&]response-content-disposition=[^&#]*attachment[^#]*)$")
        });
        return rules;
    }

    async syncDnrRules() {
        const dnr = api.declarativeNetRequest;
        if (!dnr || typeof dnr.updateSessionRules !== "function") {
            return;
        }
        const enabled = this.isMonitoringEnabled();
        const sig = enabled
            ? JSON.stringify({ exts: this.fileExts || [], blocked: this.dnrExcludedDomains() })
            : "disabled";
        if (sig === this.lastDnrSignature) {
            return;
        }
        this.lastDnrSignature = sig;
        try {
            const existing = typeof dnr.getSessionRules === "function" ? await dnr.getSessionRules() : [];
            const removeRuleIds = (existing || [])
                .map(r => r.id)
                .filter(id => id >= DNR_RULE_ID_START && id <= DNR_RULE_ID_END);
            if (!enabled) {
                if (removeRuleIds.length > 0) {
                    await dnr.updateSessionRules({ removeRuleIds: removeRuleIds });
                }
                return;
            }
            const addRules = this.buildDnrRules(true);
            try {
                await dnr.updateSessionRules({ removeRuleIds: removeRuleIds, addRules: addRules });
            } catch (e) {
                // Retry without excludedInitiatorDomains in case a Safari version rejects it.
                const fallbackRules = this.buildDnrRules(false);
                await dnr.updateSessionRules({ removeRuleIds: removeRuleIds, addRules: fallbackRules });
            }
        } catch (e) {
            this.lastDnrSignature = "";
            this.logger.log("DNR session rules update failed: " + ((e && e.message) || e));
        }
    }

    async addBypassRule(url) {
        if (!this.isSupportedProtocol(url)) {
            return;
        }
        const now = Date.now();
        this.bypassedUrls.set(url, now);
        for (const [k, ts] of this.bypassedUrls) {
            if (now - ts > 15000) {
                this.bypassedUrls.delete(k);
            }
        }
        const dnr = api.declarativeNetRequest;
        if (!dnr || typeof dnr.updateSessionRules !== "function") {
            return;
        }
        const ruleId = this.nextBypassRuleId++;
        if (this.nextBypassRuleId > DNR_BYPASS_ID_END) {
            this.nextBypassRuleId = DNR_BYPASS_ID_START;
        }
        try {
            await dnr.updateSessionRules({
                removeRuleIds: [ruleId],
                addRules: [{
                    id: ruleId,
                    priority: 100,
                    action: { type: "allow" },
                    condition: {
                        urlFilter: url,
                        resourceTypes: ["main_frame", "sub_frame"]
                    }
                }]
            });
            setTimeout(() => {
                Promise.resolve(dnr.updateSessionRules({ removeRuleIds: [ruleId] })).catch(() => { });
            }, 15000);
        } catch (e) {
            this.logger.log("Failed to add DNR bypass rule: " + ((e && e.message) || e));
        }
    }

    isBypassed(url, sourceUrl) {
        const now = Date.now();
        for (const key of [url, sourceUrl]) {
            if (!key) continue;
            const ts = this.bypassedUrls.get(key);
            if (ts && now - ts <= 15000) {
                return true;
            }
        }
        return false;
    }

    onMessage(msg) {
        this.logger.log("message from XDM");
        this.logger.log(msg);
        this.appEnabled = msg.enabled === true;
        this.xdmVersion = typeof msg.appVersion === "string" ? msg.appVersion : "";
        this.fileExts = msg.fileExts || [];
        this.blockedHosts = msg.blockedHosts || [];
        this.videoList = msg.videoList || [];
        this.requestWatcher.updateConfig({
            mediaExts: msg.requestFileExts,
            blockedHosts: this.effectiveBlockedHosts(),
            mediaTypes: msg.mediaTypes
        });
        this.requestWatcher.register();
        this.syncInterceptorConfig();
        this.updateActionIcon();
    }

    onDisconnect() {
        this.logger.log("Disconnected from XDM");
        this.requestWatcher.unRegister();
        this.syncInterceptorConfig();
        this.updateActionIcon();
    }

    isMonitoringEnabled() {
        // In Safari, per-site permissions work without granting wildcard "*://*/*" globally;
        // once XDM is reachable and enabled, allow monitoring on any site Safari grants access to.
        return this.appEnabled === true && this.userDisabled === false && this.connector.isConnected() === true;
    }

    async refreshHostAccess() {
        if (!api.permissions || typeof api.permissions.contains !== "function") {
            this.hostAccess = true;
            return;
        }
        try {
            let granted = await api.permissions.contains({ origins: HOST_ORIGINS });
            if (!granted) {
                granted = await api.permissions.contains({ origins: ["http://*/*", "https://*/*"] });
            }
            if (!granted) {
                granted = await api.permissions.contains({ origins: ["<all_urls>"] });
            }
            this.hostAccess = granted === true;
            this.logger.log("host access: " + this.hostAccess);
            this.syncInterceptorConfig();
            this.updateActionIcon();
        } catch (e) {
            this.hostAccess = true;
        }
    }

    injectInterceptorIntoOpenTabs() {
        if (!api.scripting || typeof api.scripting.executeScript !== "function") {
            return;
        }
        Promise.resolve(api.tabs.query({})).then(tabs => {
            for (const tab of tabs || []) {
                if (!tab || !(tab.id >= 0) || !this.isSupportedProtocol(tab.url) || isBlockedUrl(tab.url)) {
                    continue;
                }
                Promise.resolve(api.scripting.executeScript({
                    target: { tabId: tab.id, allFrames: true },
                    files: ["download-interceptor.js"]
                })).catch(() => { });
            }
        }, () => { });
    }

    downloadDedupeKeys(url, sourceUrl) {
        const keys = [];
        for (const raw of [url, sourceUrl]) {
            if (!raw) continue;
            keys.push(raw);
            try {
                const u = new URL(raw);
                // Also key by origin + pathname so rotating signed tokens (?sig=..., ?token=...)
                // for the same file within the dedupe window don't re-trigger XDM.
                if (u.pathname && u.pathname !== "/") {
                    keys.push("path:" + u.origin + u.pathname);
                }
            } catch (e) {
                // ignore
            }
        }
        return keys;
    }

    markDownloadSent(url, sourceUrl) {
        const now = Date.now();
        for (const [k, ts] of this.recentlySentDownloads) {
            if (now - ts > 15000) {
                this.recentlySentDownloads.delete(k);
            }
        }
        for (const key of this.downloadDedupeKeys(url, sourceUrl)) {
            this.recentlySentDownloads.set(key, now);
        }
    }

    wasRecentlySent(url, sourceUrl) {
        const now = Date.now();
        for (const key of this.downloadDedupeKeys(url, sourceUrl)) {
            const ts = this.recentlySentDownloads.get(key);
            if (ts && now - ts <= 15000) {
                return true;
            }
        }
        return false;
    }

    headerValue(dict, name) {
        const key = Object.keys(dict || {}).find(k => k.toLowerCase() === name.toLowerCase());
        return key ? dict[key][0] : undefined;
    }

    filenameFromDisposition(headers) {
        const value = this.headerValue(headers, "Content-Disposition");
        if (!value) {
            return undefined;
        }
        const ext = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(value);
        if (ext) {
            try {
                return decodeURIComponent(ext[2].trim().replace(/^"|"$/g, ""));
            } catch (e) {
                // fall through
            }
        }
        const plain = /filename\s*=\s*("([^"]*)"|[^;]+)/i.exec(value);
        if (plain) {
            const name = (plain[2] !== undefined ? plain[2] : plain[1]).trim();
            return name || undefined;
        }
        return undefined;
    }

    shouldTakeOver(url, file, tabUrl, referer) {
        if (!this.isSupportedProtocol(url)) {
            return false;
        }
        if (this.isSiteMuted(url) || this.isSiteMuted(tabUrl) || this.isSiteMuted(referer)) {
            return false;
        }
        let u;
        try {
            u = new URL(url);
        } catch (e) {
            return false;
        }
        const hostName = u.host;
        if (this.blockedHosts.find(item => hostName.indexOf(item) >= 0)) {
            return false;
        }
        let path = file || u.pathname || "";
        try {
            path = decodeURIComponent(path);
        } catch (e) {
            // keep raw
        }
        const upath = path.replace(/\/+$/, "").toUpperCase();
        return !!this.fileExts.find(ext => ext && upath.endsWith("." + ext.toUpperCase()));
    }

    onDownloadCandidate(data, res) {
        if (!this.isMonitoringEnabled()) {
            return false;
        }
        if (this.isBypassed(data.url, data.sourceUrl) || this.wasRecentlySent(data.url, data.sourceUrl)) {
            return false;
        }
        const referer = this.headerValue(data.requestHeaders, "Referer");
        const filename = this.filenameFromDisposition(data.responseHeaders);
        if (!this.shouldTakeOver(data.url, filename, data.tabUrl, referer)) {
            return false;
        }
        data.filename = filename;
        const size = +this.headerValue(data.responseHeaders, "Content-Length");
        data.fileSize = size > 0 ? size : undefined;
        const mime = this.headerValue(data.responseHeaders, "Content-Type");
        data.mimeType = mime ? mime.split(";")[0].trim() : undefined;
        data.referer = referer;
        return true;
    }

    async sendObservedDownload(observed) {
        if (this.wasRecentlySent(observed.url, observed.sourceUrl)) {
            return;
        }
        this.markDownloadSent(observed.url, observed.sourceUrl);
        const data = {
            url: observed.url,
            cookie: observed.cookie,
            requestHeaders: observed.requestHeaders,
            responseHeaders: observed.responseHeaders,
            filename: observed.filename,
            fileSize: observed.fileSize,
            mimeType: observed.mimeType,
            referer: observed.referer,
            tabUrl: observed.tabUrl,
            tabId: observed.tabId
        };
        if (observed.sourceUrl) {
            data.sourceUrl = observed.sourceUrl;
            try {
                const cookies = await api.cookies.getAll({ url: observed.sourceUrl });
                if (cookies && cookies.length > 0) {
                    data.sourceCookie = cookies.map(c => c.name + "=" + c.value).join("; ");
                }
            } catch (e) {
                // ignore
            }
        }
        this.logger.log(data);
        this.connector.postMessage("/download", data);
    }

    onRequestDataReceived(data) {
        this.logger.log("onRequestDataReceived");
        this.logger.log(data);
        if (this.isSiteMuted(data.url) || this.isSiteMuted(data.tabUrl)) {
            return;
        }
        if (data.download) {
            this.sendObservedDownload(data);
            return;
        }
        if (this.isMonitoringEnabled() && this.connector.isConnected()) {
            this.connector.postMessage("/media", data);
        }
    }

    onTabUpdate(tabId, changeInfo, tab) {
        this.whenReady(() => this.handleTabUpdate(tabId, changeInfo, tab));
    }

    handleTabUpdate(tabId, changeInfo, tab) {
        this.connector.tryConnect("tab update");
        if (changeInfo.status === "loading") {
            this.clearTabVideos(tabId, changeInfo.url || (tab && tab.url));
        }
        if (changeInfo.status === "complete" && this.videosForTab(tabId + "").length > 0) {
            this.updateActionIcon();
        }
        if (!this.isMonitoringEnabled()) {
            return;
        }
        if (changeInfo.title && this.videosForTab(tabId + "").length > 0) {
            this.logger.log("Tab changed: " + changeInfo.title + " => " + tab.url);
            try {
                this.connector.postMessage("/tab-update", {
                    tabUrl: tab.url,
                    tabTitle: changeInfo.title
                });
            } catch (ex) {
                // ignore
            }
        }
    }

    clearTabVideos(tabId, tabUrl) {
        if (!this.connector.isConnected()) {
            return;
        }
        this.logger.log("Tab navigated, clearing detected videos for tab " + tabId);
        this.videoList = (this.videoList || []).filter(vid => vid.tabId != (tabId + ""));
        this.connector.postMessage("/clear-tab", {
            tabId: tabId + "",
            tabUrl: tabUrl
        });
        this.updateActionIcon();
    }

    register() {
        api.tabs.onUpdated.addListener(this.onTabUpdateCallback);
        api.runtime.onMessage.addListener(this.onPopupMessage.bind(this));
        if (api.runtime.onStartup) {
            api.runtime.onStartup.addListener(() => this.connector.tryConnect("browser startup"));
        }
        if (api.runtime.onInstalled) {
            api.runtime.onInstalled.addListener(() => {
                this.connector.resetAlarms();
                this.connector.tryConnect("extension installed");
            });
        }
        this.requestWatcher.register();
        if (api.permissions && api.permissions.onAdded) {
            api.permissions.onAdded.addListener(() => this.refreshHostAccess());
        }
        if (api.permissions && api.permissions.onRemoved) {
            api.permissions.onRemoved.addListener(() => this.refreshHostAccess());
        }
        this.attachContextMenu();
        api.tabs.onActivated.addListener(this.onTabActivated.bind(this));
        if (api.tabs && api.tabs.onRemoved) {
            api.tabs.onRemoved.addListener(tabId => {
                this.tabBackGuard.delete(tabId);
            });
        }
        if (api.commands && api.commands.onCommand) {
            api.commands.onCommand.addListener(this.onCommand.bind(this));
        }
        if (api.scripting && typeof api.scripting.unregisterContentScripts === "function") {
            Promise.resolve(api.scripting.unregisterContentScripts({ ids: [OBSERVER_SCRIPT_ID] })).catch(() => { });
        }
        this.registerPlaylistScripts();
    }

    registerPlaylistScripts() {
        if (!api.scripting || typeof api.scripting.registerContentScripts !== "function") {
            return;
        }
        Promise.resolve(api.scripting.getRegisteredContentScripts({ ids: [HLS_MAIN_SCRIPT.id] }))
            .then(found => {
                const exists = Array.isArray(found) && found.some(s => s.id === HLS_MAIN_SCRIPT.id);
                return exists
                    ? api.scripting.updateContentScripts([HLS_MAIN_SCRIPT])
                    : api.scripting.registerContentScripts([HLS_MAIN_SCRIPT]);
            })
            .catch(e => this.logger.log("MAIN-world HLS hook not registered: " + ((e && e.message) || e)));
    }

    isSupportedProtocol(url) {
        if (!url) return false;
        try {
            const u = new URL(url);
            return u.protocol === "http:" || u.protocol === "https:";
        } catch (e) {
            return false;
        }
    }

    isVideoForTab(vid, tabId) {
        return this.isUntabbed(vid) || vid.tabId == tabId;
    }

    isUntabbed(vid) {
        return !vid.tabId || vid.tabId == "-1" || vid.tabId == "0";
    }

    videosForTab(tabId) {
        if (!this.videoList) {
            return [];
        }
        return this.videoList.filter(vid => this.isVideoForTab(vid, tabId));
    }

    updateActionIcon() {
        if (!this.started) {
            return;
        }
        const actionApi = api.action || api.browserAction;
        if (!actionApi) {
            return;
        }
        actionApi.setIcon({ path: this.getActionIcon() });
        this.updateBadges();
        if (!this.hostAccess && !this.connector.isConnected()) {
            actionApi.setPopup({ popup: "./site-access.html" });
            return;
        }
        if (!this.connector.isConnected()) {
            this.logger.log("Not connected...");
            actionApi.setPopup({ popup: "./error.html" });
            return;
        }
        if (!this.appEnabled) {
            actionApi.setPopup({ popup: "./disabled.html" });
            return;
        }
        actionApi.setPopup({ popup: "./popup.html" });
    }

    updateBadges() {
        const actionApi = api.action || api.browserAction;
        if (!actionApi) {
            return;
        }
        const counts = new Map();
        let untabbed = 0;
        for (const vid of this.videoList || []) {
            if (this.isUntabbed(vid)) {
                untabbed++;
            } else {
                counts.set(vid.tabId + "", (counts.get(vid.tabId + "") || 0) + 1);
            }
        }
        const outdated = this.connector.isConnected() === true && isOutdatedXdm(this.xdmVersion);
        actionApi.setBadgeText({ text: untabbed > 0 ? untabbed + "" : (outdated ? "!" : "") });
        const previous = this.badgedTabs;
        this.badgedTabs = new Set(counts.keys());
        counts.forEach((count, tabId) => this.setTabBadge(tabId, (count + untabbed) + ""));
        if (previous) {
            previous.forEach(tabId => {
                if (!counts.has(tabId)) {
                    this.setTabBadge(tabId, "");
                }
            });
        } else {
            Promise.resolve(api.tabs.query({})).then(tabs => (tabs || []).forEach(tab => {
                if (!this.badgedTabs.has(tab.id + "")) {
                    this.setTabBadge(tab.id + "", "");
                }
            }), () => { });
        }
    }

    setTabBadge(tabId, text) {
        const actionApi = api.action || api.browserAction;
        const id = parseInt(tabId, 10);
        if (!actionApi || !(id >= 0)) {
            return;
        }
        try {
            const p = actionApi.setBadgeText({ tabId: id, text: text || "" });
            if (p && typeof p.catch === "function") {
                p.catch(() => { });
            }
        } catch (e) {
            // Tab closed.
        }
    }

    getActionIconName(icon) {
        return this.isMonitoringEnabled() ? icon + ".png" : icon + "-mono.png";
    }

    getActionIcon() {
        return {
            "16": this.getActionIconName("icon16"),
            "48": this.getActionIconName("icon48"),
            "128": this.getActionIconName("icon128")
        };
    }

    async triggerDownload(url, file, referer, size, mime, tab) {
        if (!this.isSupportedProtocol(url)) {
            return;
        }
        if (isBlockedUrl(url) || isBlockedUrl(referer) || (tab && isBlockedUrl(tab.url))) {
            this.logger.log("Not sending a link from a blocked site: " + url);
            return;
        }
        this.markDownloadSent(url);
        let cookieStr = undefined;
        try {
            const storeId = tab && tab.cookieStoreId ? tab.cookieStoreId : (tab ? await this.cookieStoreOf(tab.id) : undefined);
            const query = storeId ? { url: url, storeId: storeId } : { url: url };
            let cookies = await api.cookies.getAll(query);
            if ((!cookies || cookies.length === 0) && storeId) {
                cookies = await api.cookies.getAll({ url: url });
            }
            if (cookies && cookies.length > 0) {
                cookieStr = cookies.map(cookie => cookie.name + "=" + cookie.value).join("; ");
            }
        } catch (e) {
            // proceed without cookies
        }
        const requestHeaders = { "User-Agent": [navigator.userAgent] };
        if (referer) {
            requestHeaders["Referer"] = [referer];
        }
        const responseHeaders = {};
        if (size) {
            const fz = +size;
            if (fz > 0) {
                responseHeaders["Content-Length"] = [fz];
            }
        }
        if (mime) {
            responseHeaders["Content-Type"] = [mime];
        }
        const data = {
            url: url,
            cookie: cookieStr,
            requestHeaders: requestHeaders,
            responseHeaders: responseHeaders,
            filename: file || undefined,
            fileSize: size || undefined,
            mimeType: mime || undefined,
            referer: referer || undefined,
            tabUrl: tab ? tab.url : undefined,
            tabId: tab && tab.id !== undefined ? tab.id + "" : undefined
        };
        this.logger.log(data);
        await this.connector.postMessage("/download", data);
    }

    async openMagnetInXDM(url, tab) {
        if (!url || !/^magnet:\?/i.test(String(url).trim())) {
            return false;
        }
        const clean = String(url).trim();
        if (this.wasRecentlySent(clean)) {
            return true;
        }
        this.markDownloadSent(clean);
        await this.connector.postMessage("/show", { args: [clean] });
        return true;
    }

    decideDnrAction(tabId, isSubFrame, hasHistory) {
        if (isSubFrame) {
            return { action: "none", loopPrevented: false };
        }
        if (!hasHistory) {
            return { action: "close", loopPrevented: false };
        }
        if (typeof tabId !== "number" || tabId < 0) {
            return { action: "stay", loopPrevented: false };
        }
        const now = Date.now();
        for (const [id, ts] of this.tabBackGuard) {
            if (now - ts > TAB_BACK_GUARD_MS) {
                this.tabBackGuard.delete(id);
            }
        }
        const prev = this.tabBackGuard.get(tabId);
        this.tabBackGuard.set(tabId, now);
        if (prev && (now - prev) <= TAB_BACK_GUARD_MS) {
            return { action: "stay", loopPrevented: true };
        }
        return { action: "back", loopPrevented: false };
    }

    onPopupMessage(request, sender, sendResponse) {
        if (!request || !request.type) {
            return;
        }
        this.logger.log(request.type);
        if (request.type === "stat") {
            this.ready
                .then(() => Promise.all([this.refreshHostAccess(), this.connector.tryConnect("popup opened")]))
                .then(() => api.tabs.query({ active: true, currentWindow: true }))
                .then(tabs => {
                    const tab = tabs && tabs[0];
                    const tabId = tab ? tab.id + "" : this.activeTabId;
                    this.activeTabId = tabId;
                    const blocked = !!(tab && isBlockedUrl(tab.url));
                    const siteHost = !blocked && tab && this.isSupportedProtocol(tab.url)
                        ? this.normalizeHost(tab.url)
                        : "";
                    const siteMuted = !!(siteHost && this.isSiteMuted(siteHost));
                    sendResponse({
                        enabled: this.isMonitoringEnabled(),
                        connected: this.connector.isConnected() === true,
                        hostAccess: this.hostAccess === true,
                        outdated: this.connector.isConnected() === true && isOutdatedXdm(this.xdmVersion),
                        xdmVersion: this.xdmVersion,
                        updateUrl: XDM_DOWNLOAD_URL,
                        blockedSite: blocked,
                        siteHost: siteHost,
                        siteMuted: siteMuted,
                        list: blocked ? [] : this.videosForTab(tabId)
                    });
                })
                .catch(() => sendResponse({ enabled: false, connected: false, list: [] }));
            return true;
        }
        if (request.type === "toggle-site") {
            this.ready.then(async () => {
                const host = this.normalizeHost(request.host);
                if (!host) {
                    sendResponse({ ok: false, siteMuted: false });
                    return;
                }
                if (request.muted) {
                    this.mutedSites.add(host);
                } else {
                    // Remove exact host and any parent domain that was muting it so unmuting works predictably.
                    for (const entry of Array.from(this.mutedSites)) {
                        if (host === entry || host.endsWith("." + entry)) {
                            this.mutedSites.delete(entry);
                        }
                    }
                }
                await this.saveMutedSites();
                this.requestWatcher.updateConfig({
                    blockedHosts: this.effectiveBlockedHosts()
                });
                await this.syncInterceptorConfig();
                sendResponse({ ok: true, siteMuted: this.isSiteMuted(host) });
            }).catch(() => sendResponse({ ok: false }));
            return true;
        }
        if (request.type === "cmd") {
            this.userDisabled = request.enabled === false;
            Promise.resolve(sessionStorageArea().set({ userDisabled: this.userDisabled })).catch(() => { });
            this.syncInterceptorConfig();
            if (request.enabled && !this.connector.isConnected()) {
                this.connector.launchApp();
                return;
            }
            this.updateActionIcon();
        } else if (request.type === "launch-xdm") {
            this.connector.launchApp().then(ok => sendResponse({ ok: ok }), () => sendResponse({ ok: false }));
            return true;
        } else if (request.type === "get-interceptor-config") {
            this.ready
                .then(() => this.connector.tryConnect("content script"))
                .then(() => {
                    sendResponse({
                        enabled: this.isMonitoringEnabled(),
                        fileExts: this.fileExts || [],
                        blockedHosts: this.blockedHosts || [],
                        mutedSites: Array.from(this.mutedSites).sort()
                    });
                })
                .catch(() => sendResponse({ enabled: false, fileExts: [], blockedHosts: [], mutedSites: [] }));
            return true;
        } else if (request.type === "dnr-intercepted") {
            this.ready.then(async () => {
                if (!this.isMonitoringEnabled()) {
                    sendResponse({ ok: false, action: "stay" });
                    return;
                }
                const tab = sender && sender.tab;
                const tabId = tab && typeof tab.id === "number" ? tab.id : -1;
                const referer = request.referer || undefined;
                if (this.isSiteMuted(request.url) || this.isSiteMuted(referer)) {
                    sendResponse({ ok: false, action: "stay" });
                    return;
                }
                if (!this.wasRecentlySent(request.url)) {
                    await this.triggerDownload(request.url, undefined, referer, null, null, tab);
                }
                const decision = this.decideDnrAction(tabId, request.isSubFrame === true, request.hasHistory === true);
                sendResponse({ ok: true, action: decision.action, loopPrevented: decision.loopPrevented });
            }).catch(() => sendResponse({ ok: false, action: "stay" }));
            return true;
        } else if (request.type === "bypass-url") {
            this.addBypassRule(request.url).then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
            return true;
        } else if (request.type === "close-sender-tab") {
            const tabId = sender && sender.tab && sender.tab.id;
            if (typeof tabId === "number" && tabId >= 0) {
                Promise.resolve(api.tabs.remove(tabId)).catch(() => { });
            }
            sendResponse({ ok: true });
        } else if (request.type === "download-link") {
            this.whenReady(() => {
                if (!this.isMonitoringEnabled()) {
                    return;
                }
                const tab = sender && sender.tab;
                const referer = request.referer || (sender && sender.url) || (tab && tab.url);
                if (this.isSiteMuted(request.url) || this.isSiteMuted(referer) || (tab && this.isSiteMuted(tab.url))) {
                    return;
                }
                this.triggerDownload(request.url, request.filename, referer, null, null, tab);
            });
        } else if (request.type === "magnet-link") {
            this.whenReady(() => {
                if (!this.isMonitoringEnabled()) {
                    return;
                }
                const tab = sender && sender.tab;
                const referer = request.referer || (sender && sender.url) || (tab && tab.url);
                if (this.isSiteMuted(referer) || (tab && this.isSiteMuted(tab.url))) {
                    return;
                }
                this.openMagnetInXDM(request.url, tab);
            });
        } else if (request.type === "vid") {
            this.connector.postMessage("/vid", { vid: request.itemId + "" });
        } else if (request.type === "clear") {
            this.connector.postMessage("/clear", {});
        } else if (request.type === "bulk") {
            this.openBulkPicker(request.tabId, "all");
        } else if (request.type === "bulk-status") {
            this.connector.tryConnect("bulk picker opened").then(() => {
                sendResponse({ connected: this.connector.isConnected() === true });
            });
            return true;
        } else if (request.type === "hls-body") {
            const tabId = sender && sender.tab ? sender.tab.id : undefined;
            this.whenReady(() => this.requestWatcher.onPlaylistBody(tabId, request.url, request.body));
        } else if (request.type === "subtitle-tracks") {
            this.whenReady(() => this.sendPageTracks(sender, request.tracks));
        } else if (request.type === "batch") {
            this.sendBatch(request).then(sendResponse, err => sendResponse({ ok: false, error: err.message }));
            return true;
        }
    }

    sendPageTracks(sender, tracks) {
        const tab = sender && sender.tab;
        const frameUrl = sender && sender.url;
        if (!tab || !Array.isArray(tracks) || !this.isMonitoringEnabled() || !this.connector.isConnected()) {
            return;
        }
        if (isBlockedUrl(tab.url) || isBlockedUrl(frameUrl) || this.isSiteMuted(tab.url) || this.isSiteMuted(frameUrl)) {
            return;
        }
        const str = (v, max) => typeof v === "string" ? v.slice(0, max) : undefined;
        const list = [];
        for (const t of tracks.slice(0, 128)) {
            if (!t || typeof t.url !== "string" || t.url.length > 8192 || !/^(https?|blob|data):/i.test(t.url)) {
                continue;
            }
            const track = { url: t.url, label: str(t.label, 200), language: str(t.language, 80), kind: str(t.kind, 20) };
            if (typeof t.body === "string" && t.body.length <= 4 * 1024 * 1024) {
                track.body = t.body;
            }
            list.push(track);
        }
        if (list.length) {
            this.connector.postMessage("/track", {
                tabId: tab.id + "",
                tabUrl: tab.url,
                tabTitle: tab.title,
                frameUrl: frameUrl,
                tracks: list
            });
        }
    }

    sendLinkToXDM(info, tab) {
        if (info && typeof info.linkUrl === "string" && /^magnet:\?/i.test(info.linkUrl.trim())) {
            this.openMagnetInXDM(info.linkUrl, tab);
            return;
        }
        let url = info.linkUrl;
        if (!this.isSupportedProtocol(url)) {
            url = info.srcUrl;
        }
        if (!this.isSupportedProtocol(url)) {
            url = info.pageUrl;
        }
        if (!this.isSupportedProtocol(url)) {
            return;
        }
        this.triggerDownload(url, null, info.pageUrl, null, null, tab);
    }

    sendImageToXDM(info, tab) {
        let url = info.srcUrl;
        if (!this.isSupportedProtocol(url)) {
            url = info.linkUrl;
        }
        if (!this.isSupportedProtocol(url)) {
            url = info.pageUrl;
        }
        if (!this.isSupportedProtocol(url)) {
            return;
        }
        this.triggerDownload(url, null, info.pageUrl, null, null, tab);
    }

    onMenuClicked(info, tab) {
        if (info.menuItemId === "download-any-link") {
            this.sendLinkToXDM(info, tab);
        } else if (info.menuItemId === "download-image-link") {
            this.sendImageToXDM(info, tab);
        } else if (info.menuItemId === "bulk-page" && tab) {
            this.openBulkPicker(tab.id, "all");
        } else if (info.menuItemId === "bulk-selection" && tab) {
            this.openBulkPicker(tab.id, "selection");
        }
    }

    attachContextMenu() {
        const menus = api.contextMenus || api.menus;
        if (!menus) {
            return;
        }
        const createAll = () => {
            menus.create({
                id: "download-any-link",
                title: "Download with XDM",
                contexts: ["link", "video", "audio", "all"]
            });
            menus.create({
                id: "download-image-link",
                title: "Download Image with XDM",
                contexts: ["image"]
            });
            menus.create({
                id: "bulk-page",
                title: "Download all with XDM\u2026",
                contexts: ["page"]
            });
            menus.create({
                id: "bulk-selection",
                title: "Download selected links with XDM\u2026",
                contexts: ["selection"]
            });
        };
        try {
            const p = menus.removeAll();
            if (p && typeof p.then === "function") {
                p.then(createAll, createAll);
            } else {
                menus.removeAll(createAll);
            }
        } catch (e) {
            createAll();
        }
        menus.onClicked.addListener(this.onMenuClicked.bind(this));
    }

    onCommand(command, tab) {
        if (command === "toggle-monitoring") {
            this.whenReady(() => {
                this.userDisabled = !this.userDisabled;
                Promise.resolve(sessionStorageArea().set({ userDisabled: this.userDisabled })).catch(() => { });
                this.syncInterceptorConfig();
                this.updateActionIcon();
            });
            return;
        }
        if (command !== "open-bulk") {
            return;
        }
        if (tab) {
            this.openBulkPicker(tab.id, "all");
            return;
        }
        Promise.resolve(api.tabs.query({ active: true, currentWindow: true })).then(tabs => {
            if (tabs && tabs[0]) {
                this.openBulkPicker(tabs[0].id, "all");
            }
        }, () => { });
    }

    openBulkPicker(tabId, mode) {
        if (typeof tabId !== "number" || tabId < 0) {
            return;
        }
        const url = api.runtime.getURL("bulk.html?tab=" + tabId + "&mode=" + encodeURIComponent(mode));
        if (api.windows && typeof api.windows.create === "function") {
            Promise.resolve(api.windows.create({
                url: url,
                type: "popup",
                width: 700,
                height: 600
            })).catch(() => api.tabs.create({ url: url }));
        } else {
            api.tabs.create({ url: url });
        }
    }

    async sendBatch(request) {
        if (!this.connector.isConnected()) {
            return { ok: false, notRunning: true, error: "XDM isn't running" };
        }
        let items = Array.isArray(request.items) ? request.items : [];
        items = items.filter(item => item && this.isSupportedProtocol(item.url)).slice(0, MAX_BATCH_ITEMS);
        if (items.length === 0) {
            return { ok: false, error: "nothing to send" };
        }
        const storeId = await this.cookieStoreOf(request.tabId);
        const jar = await this.loadCookies(items.map(item => new URL(item.url)), storeId);
        const groups = new Map();
        for (const item of items) {
            const u = new URL(item.url);
            const cookie = this.cookieHeader(jar, u);
            const entry = { url: item.url };
            if (item.filename && item.filename !== this.lastSegment(u)) {
                entry.filename = item.filename;
            }
            if (item.mimeType) {
                entry.mimeType = item.mimeType;
            }
            if (item.fileSize > 0) {
                entry.fileSize = item.fileSize;
            }
            if (!groups.has(cookie)) {
                groups.set(cookie, []);
            }
            groups.get(cookie).push(entry);
        }
        await this.connector.postMessage("/batch", {
            tabUrl: request.pageUrl,
            tabTitle: request.pageTitle,
            userAgent: navigator.userAgent,
            referer: request.pageUrl || undefined,
            groups: Array.from(groups, ([cookie, list]) => cookie ? { cookie: cookie, items: list } : { items: list })
        });
        if (!this.connector.isConnected()) {
            return { ok: false, notRunning: true, error: "XDM isn't running" };
        }
        return { ok: true, count: items.length };
    }

    async cookieStoreOf(tabId) {
        try {
            const tab = await api.tabs.get(tabId);
            if (tab && tab.cookieStoreId) {
                return tab.cookieStoreId;
            }
        } catch (err) {
            // ignore
        }
        try {
            if (api.cookies && typeof api.cookies.getAllCookieStores === "function") {
                const stores = await api.cookies.getAllCookieStores();
                const store = (stores || []).find(s => Array.isArray(s.tabIds) && s.tabIds.indexOf(tabId) >= 0);
                return store ? store.id : undefined;
            }
        } catch (err) {
            // ignore
        }
        return undefined;
    }

    async loadCookies(urls, storeId) {
        const bases = new Set(urls.map(u => this.baseDomainOf(u.hostname)));
        const lists = await Promise.all(Array.from(bases, async base => {
            try {
                const query = { domain: base };
                if (storeId) {
                    query.storeId = storeId;
                }
                return await api.cookies.getAll(query);
            } catch (err) {
                return [];
            }
        }));
        const jar = new Map();
        for (const cookie of lists.flat()) {
            jar.set(cookie.domain + "\n" + cookie.path + "\n" + cookie.name, cookie);
        }
        return Array.from(jar.values());
    }

    baseDomainOf(host) {
        if (/^[\d.]+$/.test(host) || host.indexOf(":") >= 0 || host.indexOf(".") < 0) {
            return host;
        }
        return host.split(".").slice(-2).join(".");
    }

    cookieHeader(jar, u) {
        const host = u.hostname;
        const path = u.pathname || "/";
        const secure = u.protocol === "https:" || host === "localhost" || host === "127.0.0.1";
        const matched = jar.filter(cookie => {
            const domain = cookie.domain.replace(/^\./, "");
            if (cookie.hostOnly ? host !== domain : host !== domain && !host.endsWith("." + domain)) {
                return false;
            }
            if (cookie.secure && !secure) {
                return false;
            }
            const cp = cookie.path || "/";
            return path === cp || (path.startsWith(cp) && (cp.endsWith("/") || path.charAt(cp.length) === "/"));
        });
        matched.sort((a, b) => (b.path || "").length - (a.path || "").length);
        return matched.map(cookie => cookie.name + "=" + cookie.value).join("; ");
    }

    lastSegment(u) {
        const last = u.pathname.slice(u.pathname.lastIndexOf("/") + 1);
        try {
            return decodeURIComponent(last);
        } catch (err) {
            return last;
        }
    }

    onTabActivated(activeInfo) {
        this.connector.tryConnect("tab activated");
        this.activeTabId = activeInfo.tabId + "";
        this.logger.log("Active tab: " + this.activeTabId);
        this.updateActionIcon();
    }
}

return App;
})();

// ==== main.js ====
(() => {
    const app = new App();
    app.start();
})();

})();
