"use strict";

/**
 * Target of declarativeNetRequest redirect rules.
 *
 * Safari redirects matching downloadable navigations (including 302 redirect hops and JS-triggered
 * downloads) here before starting its own download. We hand the URL to background.js -> XDM once:
 * - In a hidden download iframe (sub_frame): do nothing to navigation.
 * - In a freshly opened tab (history.length <= 1, e.g. target="_blank"): close the tab.
 * - In an existing tab (history.length > 1): stay on this confirmation screen rather than calling
 *   history.back() automatically, which would re-trigger redirectors or auto-download countdown
 *   pages in an infinite loop.
 */
(() => {
    const api = globalThis.browser || globalThis.chrome;
    const rawHash = location.hash ? location.hash.slice(1) : "";
    let targetUrl = rawHash;
    try {
        if (!/^https?:/i.test(targetUrl) && rawHash) {
            targetUrl = decodeURIComponent(rawHash);
        }
    } catch (e) {
        // keep rawHash
    }
    const isSubFrame = (() => {
        try {
            return window.top !== window;
        } catch (e) {
            return true;
        }
    })();

    function guessFileName(urlStr) {
        try {
            const u = new URL(urlStr);
            const disp = u.searchParams.get("response-content-disposition") || "";
            const m = /filename\*?=(?:[^']*'[^']*')?"?([^";]+)/i.exec(disp);
            if (m && m[1]) {
                return decodeURIComponent(m[1].trim());
            }
            const seg = u.pathname.split("/").filter(Boolean).pop() || "";
            return decodeURIComponent(seg);
        } catch (e) {
            return "";
        }
    }

    async function closeThisTab() {
        try {
            await api.runtime.sendMessage({ type: "close-sender-tab" });
        } catch (e) {
            // ignore
        }
        window.close();
    }

    function showCard(detailText) {
        if (isSubFrame) {
            return;
        }
        if (detailText) {
            const detailEl = document.getElementById("detail");
            if (detailEl) {
                detailEl.textContent = detailText;
            }
        }
        const card = document.getElementById("card");
        if (card) {
            card.hidden = false;
        }
    }

    async function handOff() {
        if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) {
            return;
        }
        const urlEl = document.getElementById("url");
        if (urlEl) {
            urlEl.textContent = targetUrl;
        }
        const name = guessFileName(targetUrl);
        const nameEl = document.getElementById("fileName");
        if (nameEl && name) {
            nameEl.textContent = name;
            nameEl.hidden = false;
        }

        // Guard against re-sending if the user reloads intercept.html or navigates back/forward to it.
        const sentKey = "xdmSent:" + targetUrl;
        let alreadySent = false;
        try {
            alreadySent = sessionStorage.getItem(sentKey) === "1";
            if (!alreadySent) {
                sessionStorage.setItem(sentKey, "1");
            }
        } catch (e) {
            // sessionStorage unavailable
        }

        if (alreadySent) {
            showCard();
            return;
        }

        const hasHistory = window.history.length > 1;
        let reply = null;
        try {
            reply = await api.runtime.sendMessage({
                type: "dnr-intercepted",
                url: targetUrl,
                referer: document.referrer || undefined,
                isSubFrame: isSubFrame,
                hasHistory: hasHistory
            });
        } catch (e) {
            // ignore
        }

        if (isSubFrame) {
            return;
        }

        const action = reply && reply.action ? reply.action : (hasHistory ? "stay" : "close");
        if (action === "close") {
            await closeThisTab();
            setTimeout(() => showCard(), 600);
            return;
        }
        if (action === "back" && hasHistory) {
            window.history.back();
            // Fallback in case Safari cannot navigate back (e.g., synthetic history entry).
            setTimeout(() => showCard(), 900);
            return;
        }

        if (reply && reply.loopPrevented) {
            showCard("Safari's download was blocked and handed off to XDM. Stayed on this page to avoid a redirect loop.");
        } else {
            showCard();
        }
    }

    document.addEventListener("DOMContentLoaded", () => {
        const backBtn = document.getElementById("goBack");
        if (backBtn && window.history.length > 1) {
            backBtn.hidden = false;
            backBtn.addEventListener("click", () => window.history.back());
        }

        const closeBtn = document.getElementById("closeTab");
        if (closeBtn) {
            closeBtn.addEventListener("click", () => closeThisTab());
        }

        const safariBtn = document.getElementById("safariDownload");
        if (safariBtn && targetUrl && /^https?:\/\//i.test(targetUrl)) {
            safariBtn.addEventListener("click", async () => {
                safariBtn.disabled = true;
                try {
                    await api.runtime.sendMessage({ type: "bypass-url", url: targetUrl });
                } catch (e) {
                    // ignore
                }
                location.replace(targetUrl);
            });
        }

        handOff();
    });
})();
