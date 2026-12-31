"use strict";

const api = globalThis.browser || globalThis.chrome;
const PREVIEW_CONCURRENCY = 5;
const PREVIEWS_KEY = "showPreviews";

/**
 * The toolbar popup: the videos XDM has detected in the active tab, and the monitoring and preview
 * toggles. All page-supplied text is written with textContent, never innerHTML.
 */
class VideoPopup {
    constructor() {
        this.items = [];
        this.showPreviews = true;
        this.siteHost = "";
        this.loads = new Map();
        this.queue = [];
        this.running = 0;
    }

    run() {
        document.addEventListener("DOMContentLoaded", this.onLoad.bind(this), false);
    }

    onLoad() {
        Promise.resolve(api.storage.local.get(PREVIEWS_KEY)).then(stored => {
            this.showPreviews = !stored || stored[PREVIEWS_KEY] !== false;
            document.getElementById("previews").checked = this.showPreviews;
            return api.runtime.sendMessage({ type: "stat" });
        }, () => {
            this.showPreviews = true;
            document.getElementById("previews").checked = true;
            return api.runtime.sendMessage({ type: "stat" });
        }).then(response => this.onMsg(response), () => { });

        document.getElementById("previews").addEventListener("change", e => {
            this.showPreviews = e.target.checked;
            api.storage.local.set({ [PREVIEWS_KEY]: this.showPreviews });
            this.renderList(this.items);
        });

        document.getElementById("chk").addEventListener("change", e => {
            api.runtime.sendMessage({ type: "cmd", enabled: e.target.checked });
            window.close();
        });

        const siteToggle = document.getElementById("siteToggle");
        if (siteToggle) {
            siteToggle.addEventListener("change", e => {
                if (!this.siteHost) {
                    return;
                }
                const muted = !e.target.checked;
                Promise.resolve(api.runtime.sendMessage({
                    type: "toggle-site",
                    host: this.siteHost,
                    muted: muted
                })).then(() => {
                    this.applySiteMutedUI(muted);
                }, () => { });
            });
        }

        document.getElementById("bulk").addEventListener("click", () => {
            Promise.resolve(api.tabs.query({ active: true, currentWindow: true })).then(tabs => {
                if (tabs && tabs[0]) {
                    api.runtime.sendMessage({ type: "bulk", tabId: tabs[0].id });
                }
                window.close();
            }, () => window.close());
        });

        document.getElementById("clear").addEventListener("click", () => {
            api.runtime.sendMessage({ type: "clear" });
            window.close();
        });

        const format = document.getElementById("format");
        const hint = document.getElementById("formatHint");
        format.addEventListener("click", () => {
            const show = hint.hidden;
            hint.hidden = !show;
            format.setAttribute("aria-expanded", show ? "true" : "false");
        });
    }

    onMsg(response) {
        if (!response) {
            return;
        }
        document.getElementById("chk").checked = response.enabled === true;

        if (response.outdated) {
            if (response.xdmVersion) {
                document.getElementById("outdatedVersion").textContent = "XDM " + response.xdmVersion;
            }
            if (response.updateUrl) {
                document.getElementById("outdatedLink").href = response.updateUrl;
            }
            document.getElementById("outdated").hidden = false;
            document.getElementById("previewsToggle").hidden = true;
        }

        if (response.blockedSite) {
            document.getElementById("blockedSite").hidden = false;
            document.getElementById("bulk").disabled = true;
            return;
        }

        const list = response.list || [];
        this.items = list;
        this.siteHost = response.siteHost || "";
        const siteToggleRow = document.getElementById("siteToggleRow");
        const siteHostLabel = document.getElementById("siteHostLabel");
        const siteToggle = document.getElementById("siteToggle");
        if (this.siteHost && siteToggleRow && siteHostLabel && siteToggle) {
            siteHostLabel.textContent = this.siteHost;
            siteToggle.checked = response.siteMuted !== true;
            siteToggleRow.hidden = false;
        }

        this.renderList(list);
        this.applySiteMutedUI(response.siteMuted === true);
    }

    applySiteMutedUI(muted) {
        const mutedEl = document.getElementById("mutedSite");
        const mutedHost = document.getElementById("mutedHost");
        if (mutedEl) {
            if (mutedHost) {
                mutedHost.textContent = this.siteHost || "this site";
            }
            mutedEl.hidden = !muted;
        }
        const hasItems = (this.items || []).length > 0;
        document.getElementById("list").hidden = muted;
        document.getElementById("empty").hidden = muted || hasItems;
        document.getElementById("actions").hidden = muted || !hasItems;
    }

    renderList(items) {
        const list = document.getElementById("list");
        const template = document.getElementById("rowTemplate");
        list.replaceChildren();
        items.slice().reverse().forEach(item => {
            const row = template.content.cloneNode(true);
            const button = row.querySelector(".video-item");
            const badge = row.querySelector(".format-badge:not(.kind-badge)");
            const meta = this.splitInfo(item.info);

            row.querySelector(".video-title").textContent = this.titleOf(item.text, meta.format);
            if (meta.format) {
                badge.textContent = meta.format;
                badge.hidden = false;
            }
            row.querySelector(".video-size").textContent = meta.rest;
            button.title = item.text;
            button.addEventListener("click", () => {
                api.runtime.sendMessage({ type: "vid", itemId: item.id });
                window.close();
            });
            if (item.subtitle) {
                row.querySelector(".thumb").classList.add("subtitle");
            }
            if (item.playlistCaptured) {
                const thumb = row.querySelector(".thumb");
                thumb.classList.add("captured");
                thumb.title = item.playlistHint || "";
            }
            if (item.badge) {
                const kind = row.querySelector(".kind-badge");
                kind.textContent = item.badge;
                kind.hidden = false;
            }
            if (item.previewable && this.showPreviews) {
                this.preview(item.id, row.querySelector(".thumb"));
            }
            list.appendChild(row);
        });
    }

    preview(id, thumb) {
        thumb.classList.add("loading");
        this.loadPreview(id).then(images => {
            thumb.classList.remove("loading");
            this.showPreview(thumb, images && images[0]);
        }).catch(err => {
            thumb.classList.remove("loading");
            thumb.title = "Preview unavailable: " + (err && err.message ? err.message : err);
        });
    }

    loadPreview(id) {
        let load = this.loads.get(id);
        if (!load) {
            load = FramePreviews.cached(id).then(images =>
                images && images.length ? images : this.enqueue(() => FramePreviews.load(id)));
            this.loads.set(id, load);
        }
        return load;
    }

    enqueue(task) {
        return new Promise((resolve, reject) => {
            this.queue.push({ task, resolve, reject });
            this.pump();
        });
    }

    pump() {
        while (this.running < PREVIEW_CONCURRENCY && this.queue.length) {
            const { task, resolve, reject } = this.queue.shift();
            this.running++;
            task().then(resolve, reject).finally(() => {
                this.running--;
                this.pump();
            });
        }
    }

    showPreview(thumb, image) {
        if (!image) {
            return;
        }
        const img = document.createElement("img");
        img.alt = "";
        img.src = image;
        thumb.replaceChildren(img);
        thumb.classList.add("has-preview");
    }

    splitInfo(info) {
        const text = (info || "").trim();
        const match = /^\[([^\]]{1,12})\]\s*(.*)$/.exec(text);
        return match ? { format: match[1].trim(), rest: match[2].trim() } : { format: "", rest: text };
    }

    titleOf(name, format) {
        const text = name || "";
        if (!format) {
            return text;
        }
        const suffix = "." + format.toLowerCase();
        return text.toLowerCase().endsWith(suffix) ? text.slice(0, -suffix.length) : text;
    }
}

const popup = new VideoPopup();
popup.run();
