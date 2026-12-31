"use strict";

/**
 * Extension-world half of hls-hook.js: forwards captured HLS playlist text to the background.
 */
(() => {
    if (globalThis.__xdmHlsRelay) {
        return;
    }
    globalThis.__xdmHlsRelay = true;
    const api = globalThis.browser || globalThis.chrome;
    const MAX_CHARS = 256 * 1024;

    document.addEventListener("xdm-hls-body", e => {
        let msg;
        try {
            msg = JSON.parse(e.detail);
        } catch (err) {
            return;
        }
        if (!msg || typeof msg.url !== "string" || typeof msg.body !== "string" || msg.body.length > MAX_CHARS) {
            return;
        }
        try {
            const p = api.runtime.sendMessage({ type: "hls-body", url: msg.url, body: msg.body });
            if (p && typeof p.catch === "function") {
                p.catch(() => { });
            }
        } catch (err) {
            // Extension was reloaded or updated.
        }
    });
})();
