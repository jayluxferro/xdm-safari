"use strict";

/**
 * Sites the extension never takes anything from, matching XDM's BlockedSites.kt.
 * Unlike XDM's blockedHosts, this list is not configurable.
 */
var { BLOCKED_MATCH_PATTERNS, isBlockedHost, isBlockedUrl } = (() => {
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
globalThis.BLOCKED_MATCH_PATTERNS = BLOCKED_MATCH_PATTERNS;
globalThis.isBlockedHost = isBlockedHost;
globalThis.isBlockedUrl = isBlockedUrl;
