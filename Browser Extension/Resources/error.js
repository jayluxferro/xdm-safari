"use strict";

const api = globalThis.browser || globalThis.chrome;

window.onload = function () {
    document.getElementById("OpenLink").addEventListener("click", function () {
        Promise.resolve(api.runtime.sendMessage({ type: "launch-xdm" }))
            .then(res => {
                if (!res || !res.ok) {
                    window.open("xdm-app://launch");
                }
                window.close();
            }, () => {
                window.open("xdm-app://launch");
                window.close();
            });
    });

    Promise.resolve(api.runtime.sendMessage({ type: "stat" })).then(response => {
        if (!response || !response.connected) {
            return;
        }
        document.getElementById("notice").className = "notice ok";
        document.getElementById("status").textContent = "Connected to XDM";
        document.getElementById("detail").textContent =
            "Click the XDM icon again to see what has been detected on this page.";
        document.getElementById("versionHint").hidden = true;
        document.getElementById("actions").hidden = true;
    }, () => { });
};
