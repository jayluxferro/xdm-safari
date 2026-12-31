"use strict";

const api = globalThis.browser || globalThis.chrome;

window.onload = function () {
    document.getElementById("allow").addEventListener("click", function () {
        Promise.resolve(api.permissions.request({ origins: ["*://*/*"] })).then(granted => {
            if (!granted) {
                document.getElementById("detail").textContent =
                    "Access was not granted. Open Safari \u2192 Settings \u2192 Extensions \u2192 " +
                    "XDM and choose \u201cAlways Allow on Every Website\u201d.";
                return;
            }
            window.close();
        }, () => {
            document.getElementById("detail").textContent =
                "Open Safari \u2192 Settings \u2192 Extensions \u2192 XDM " +
                "and choose \u201cAlways Allow on Every Website\u201d.";
        });
    });
};
