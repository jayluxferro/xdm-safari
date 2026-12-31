"use strict";

/**
 * Safari download-link click interceptor.
 *
 * Safari does not provide the WebExtension `downloads` API or blocking `webRequest`, so direct
 * file clicks are intercepted here before Safari starts downloading them. Redirected or
 * script-triggered downloads are caught as a fallback by `webRequest.onHeadersReceived` in
 * `background.js`. Hold Option (or Cmd/Ctrl/Shift) while clicking to bypass XDM.
 */
(() => {
    if (globalThis.__xdmDownloadInterceptor) {
        return;
    }
    globalThis.__xdmDownloadInterceptor = true;

    const api = globalThis.browser || globalThis.chrome;
    const CONFIG_KEY = "xdmInterceptorConfig";
    const BLOCKED_DOMAINS = [
        "youtube.com",
        "youtu.be",
        "youtube-nocookie.com",
        "youtubekids.com",
        "ytimg.com"
    ];
    const QUERY_FILENAME_PARAMS = [
        "filename",
        "file",
        "name",
        "dl",
        "download",
        "response-content-disposition"
    ];

    let config = {
        enabled: false,
        fileExts: [],
        blockedHosts: [],
        mutedSites: []
    };

    function applyConfig(next) {
        if (!next || typeof next !== "object") {
            return;
        }
        config = {
            enabled: next.enabled === true,
            fileExts: Array.isArray(next.fileExts) ? next.fileExts.map(e => String(e).toUpperCase()) : [],
            blockedHosts: Array.isArray(next.blockedHosts) ? next.blockedHosts : [],
            mutedSites: Array.isArray(next.mutedSites) ? next.mutedSites.map(h => String(h).toLowerCase()) : []
        };
    }

    function isBlockedDomain(hostname) {
        if (!hostname) {
            return false;
        }
        const host = hostname.toLowerCase().replace(/\.$/, "");
        return BLOCKED_DOMAINS.some(d => host === d || host.endsWith("." + d));
    }

    function isMutedHostname(hostname) {
        if (!hostname || !config.mutedSites.length) {
            return false;
        }
        const host = hostname.toLowerCase().replace(/\.$/, "");
        return config.mutedSites.some(site => site && (host === site || host.endsWith("." + site)));
    }

    function isBlockedHost(url) {
        if (isBlockedDomain(url.hostname) || isBlockedDomain(location.hostname)) {
            return true;
        }
        if (isMutedHostname(url.hostname) || isMutedHostname(location.hostname)) {
            return true;
        }
        const hostName = url.host;
        return config.blockedHosts.some(item => item && hostName.indexOf(item) >= 0);
    }

    function isCurrentPageBlocked() {
        return isBlockedDomain(location.hostname) || isMutedHostname(location.hostname);
    }

    let toastTimer = null;
    function showToast(label) {
        try {
            if (window.top !== window || !document.documentElement) {
                return;
            }
            const hostId = "__xdm_safari_toast_host__";
            let host = document.getElementById(hostId);
            if (!host) {
                host = document.createElement("div");
                host.id = hostId;
                host.style.cssText = "all:initial;position:fixed;bottom:20px;right:20px;z-index:2147483647;pointer-events:none;";
                const root = host.attachShadow({ mode: "open" });
                const style = document.createElement("style");
                style.textContent = [
                    ".pill{display:flex;align-items:center;gap:8px;max-width:340px;padding:10px 14px;",
                    "border-radius:10px;font:500 12.5px/1.3 -apple-system,BlinkMacSystemFont,'SF Pro Text',sans-serif;",
                    "color:#1d1d1f;background:rgba(255,255,255,0.92);border:1px solid rgba(0,0,0,0.1);",
                    "box-shadow:0 8px 24px rgba(0,0,0,0.16);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);",
                    "opacity:0;transform:translateY(8px);transition:opacity .18s ease,transform .18s ease;}",
                    ".pill.show{opacity:1;transform:translateY(0);}",
                    ".dot{flex:none;width:8px;height:8px;border-radius:50%;background:#30a14e;}",
                    ".msg{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
                    "@media (prefers-color-scheme:dark){.pill{color:#f5f5f7;background:rgba(36,36,38,0.92);border-color:rgba(255,255,255,0.14);box-shadow:0 8px 28px rgba(0,0,0,0.45);}}"
                ].join("");
                const pill = document.createElement("div");
                pill.className = "pill";
                const dot = document.createElement("span");
                dot.className = "dot";
                const msg = document.createElement("span");
                msg.className = "msg";
                pill.appendChild(dot);
                pill.appendChild(msg);
                root.appendChild(style);
                root.appendChild(pill);
                document.documentElement.appendChild(host);
            }
            const pill = host.shadowRoot && host.shadowRoot.querySelector(".pill");
            const msg = host.shadowRoot && host.shadowRoot.querySelector(".msg");
            if (!pill || !msg) {
                return;
            }
            msg.textContent = label;
            pill.classList.remove("show");
            void pill.offsetWidth;
            pill.classList.add("show");
            if (toastTimer) {
                clearTimeout(toastTimer);
            }
            toastTimer = setTimeout(() => {
                pill.classList.remove("show");
                toastTimer = setTimeout(() => {
                    if (host.parentNode) {
                        host.parentNode.removeChild(host);
                    }
                }, 220);
            }, 2400);
        } catch (e) {
            // ignore toast errors on restricted pages
        }
    }

    function displayNameFor(url, inferredName) {
        if (inferredName) {
            return inferredName;
        }
        try {
            const seg = url.pathname.split("/").filter(Boolean).pop() || "";
            if (seg) {
                return decodeURIComponent(seg);
            }
        } catch (e) {
            // ignore
        }
        return "download";
    }

    function magnetDisplayName(rawHref) {
        try {
            const qIndex = rawHref.indexOf("?");
            if (qIndex >= 0) {
                const dn = new URLSearchParams(rawHref.slice(qIndex + 1)).get("dn");
                if (dn && dn.trim()) {
                    return dn.trim();
                }
            }
        } catch (e) {
            // ignore
        }
        return "torrent magnet";
    }

    function findAnchor(event) {
        if (typeof event.composedPath === "function") {
            for (const node of event.composedPath()) {
                if (node && node.localName === "a" && typeof node.getAttribute === "function" && node.hasAttribute("href")) {
                    return node;
                }
            }
        }
        const target = event.target;
        return target && typeof target.closest === "function" ? target.closest("a[href]") : null;
    }

    function matchesExt(candidate) {
        if (!candidate || !config.fileExts.length) {
            return false;
        }
        let cleaned = String(candidate).trim().replace(/\/+$/, "");
        try {
            cleaned = decodeURIComponent(cleaned);
        } catch (e) {
            // keep raw string
        }
        const upper = cleaned.toUpperCase();
        return config.fileExts.some(ext => ext && upper.endsWith("." + ext));
    }

    function extractDispositionFilename(value) {
        if (!value) {
            return "";
        }
        const ext = /filename\*\s*=\s*[^']*'[^']*'([^;]+)/i.exec(value);
        if (ext) {
            try {
                return decodeURIComponent(ext[1].trim().replace(/^"|"$/g, ""));
            } catch (e) {
                return ext[1].trim().replace(/^"|"$/g, "");
            }
        }
        const plain = /filename\s*=\s*("([^"]*)"|[^;]+)/i.exec(value);
        if (plain) {
            return (plain[2] !== undefined ? plain[2] : plain[1]).trim();
        }
        return "";
    }

    function queryFilename(url) {
        try {
            for (const key of QUERY_FILENAME_PARAMS) {
                const value = url.searchParams.get(key);
                if (!value) {
                    continue;
                }
                if (key === "response-content-disposition") {
                    const name = extractDispositionFilename(value);
                    if (name) {
                        return name;
                    }
                    if (/^\s*attachment\b/i.test(value)) {
                        return "__attachment__";
                    }
                    continue;
                }
                if (matchesExt(value)) {
                    return value;
                }
            }
        } catch (e) {
            // ignore
        }
        return "";
    }

    function shouldIntercept(anchor, url) {
        if (anchor.hasAttribute("download")) {
            return true;
        }
        if (matchesExt(url.pathname)) {
            return true;
        }
        const qName = queryFilename(url);
        if (qName === "__attachment__" || matchesExt(qName)) {
            return true;
        }
        return false;
    }

    function loadInitialConfig() {
        try {
            const res = api.storage.local.get(CONFIG_KEY);
            if (res && typeof res.then === "function") {
                res.then(stored => stored && applyConfig(stored[CONFIG_KEY]), () => { });
            } else {
                api.storage.local.get(CONFIG_KEY, stored => stored && applyConfig(stored[CONFIG_KEY]));
            }
        } catch (e) {
            // ignore
        }
        // Ask the background directly as well, waking it if suspended and ensuring live config.
        try {
            const p = api.runtime.sendMessage({ type: "get-interceptor-config" });
            if (p && typeof p.then === "function") {
                p.then(reply => reply && applyConfig(reply), () => { });
            }
        } catch (e) {
            // ignore
        }
    }

    loadInitialConfig();
    window.addEventListener("pageshow", () => loadInitialConfig());

    if (api.storage && api.storage.onChanged) {
        api.storage.onChanged.addListener((changes, areaName) => {
            if (areaName === "local" && changes && changes[CONFIG_KEY]) {
                applyConfig(changes[CONFIG_KEY].newValue);
            }
        });
    }

    window.addEventListener("click", event => {
        if (!config.enabled || event.defaultPrevented || event.button !== 0) {
            return;
        }
        const anchor = findAnchor(event);
        if (!anchor) {
            return;
        }
        const rawHref = (anchor.getAttribute("href") || "").trim();
        if (!rawHref || rawHref.startsWith("#") || /^(javascript|mailto|tel|blob|data):/i.test(rawHref)) {
            return;
        }

        // Catch magnet:? torrent links directly into XDM's Add Torrent dialog.
        if (/^magnet:\?/i.test(rawHref)) {
            if (isCurrentPageBlocked()) {
                return;
            }
            // Hold Option (or Cmd/Ctrl/Shift) to let macOS / Safari handle the magnet link natively.
            if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) {
                return;
            }
            event.preventDefault();
            event.stopImmediatePropagation();
            try {
                const p = api.runtime.sendMessage({
                    type: "magnet-link",
                    url: rawHref,
                    referer: location.href
                });
                if (p && typeof p.catch === "function") {
                    p.catch(() => { });
                }
            } catch (e) {
                // ignore
            }
            showToast("Sent " + magnetDisplayName(rawHref) + " to XDM");
            return;
        }

        let url;
        try {
            url = new URL(rawHref, document.baseURI);
        } catch (e) {
            return;
        }
        if (url.protocol !== "http:" && url.protocol !== "https:") {
            return;
        }
        if (url.origin === location.origin && url.pathname === location.pathname && url.search === location.search && url.hash) {
            return;
        }
        if (isBlockedHost(url) || !shouldIntercept(anchor, url)) {
            return;
        }

        // Option-click bypasses XDM (including DNR redirect rules) so Safari downloads natively.
        if (event.altKey) {
            event.preventDefault();
            event.stopImmediatePropagation();
            Promise.resolve(api.runtime.sendMessage({ type: "bypass-url", url: url.href }))
                .catch(() => { })
                .finally(() => {
                    window.location.assign(url.href);
                });
            return;
        }
        // Cmd/Ctrl/Shift clicks keep default browser behavior.
        if (event.metaKey || event.ctrlKey || event.shiftKey) {
            return;
        }

        event.preventDefault();
        event.stopImmediatePropagation();

        const downloadAttr = (anchor.getAttribute("download") || "").trim();
        const qName = queryFilename(url);
        const inferredName = downloadAttr || (qName && qName !== "__attachment__" ? qName : undefined);
        try {
            const p = api.runtime.sendMessage({
                type: "download-link",
                url: url.href,
                filename: inferredName,
                referer: location.href
            });
            if (p && typeof p.catch === "function") {
                p.catch(() => { });
            }
        } catch (e) {
            // Extension context invalidated; nothing to do.
        }
        showToast("Sent " + displayNameFor(url, inferredName) + " to XDM");
    }, true);
})();
