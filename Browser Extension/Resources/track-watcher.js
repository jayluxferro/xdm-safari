"use strict";

/**
 * Runs in the content-script world of every frame, from document_start. Reports the subtitle tracks
 * of the page's own player (<track> elements) to the background, which passes them to XDM as "/track".
 */
(() => {
    if (globalThis.__xdmTrackWatcher) {
        return;
    }
    globalThis.__xdmTrackWatcher = true;

    const api = globalThis.browser || globalThis.chrome;
    const MAX_CHARS = 4 * 1024 * 1024;
    const TEXT_KINDS = new Set(["subtitles", "captions"]);
    const DELAY_MS = 1000;
    const LOADED = 2;
    const MAX_SENT = 500;

    const pending = new Set();
    const sent = new Set();
    let timer = null;

    function queue(el) {
        pending.add(el);
        if (!timer) {
            timer = setTimeout(flush, DELAY_MS);
        }
    }

    function isMedia(el) {
        return el && (el.tagName === "VIDEO" || el.tagName === "AUDIO");
    }

    document.addEventListener("load", e => {
        if (e.target && e.target.tagName === "TRACK") {
            queue(e.target);
        }
    }, true);
    for (const type of ["loadedmetadata", "play"]) {
        document.addEventListener(type, e => {
            if (isMedia(e.target)) {
                e.target.querySelectorAll("track").forEach(queue);
            }
        }, true);
    }

    async function flush() {
        timer = null;
        const elements = [...pending];
        pending.clear();
        const plain = [];
        for (const el of elements) {
            let track;
            try {
                track = await describe(el);
            } catch (e) {
                track = null;
            }
            if (!track) {
                continue;
            }
            const key = track.url + "\n" + track.label + "\n" + track.language + (track.body !== undefined ? "\ntext" : "");
            if (sent.has(key)) {
                continue;
            }
            if (sent.size >= MAX_SENT) {
                sent.clear();
            }
            sent.add(key);
            if (track.body !== undefined) {
                send([track]);
            } else {
                plain.push(track);
            }
        }
        if (plain.length) {
            send(plain);
        }
    }

    async function describe(el) {
        if (!el.isConnected || !isMedia(el.parentElement)) {
            return null;
        }
        const kind = (el.kind || "subtitles").toLowerCase();
        if (!TEXT_KINDS.has(kind)) {
            return null;
        }
        const src = el.src || "";
        const scheme = src.slice(0, Math.max(0, src.indexOf(":"))).toLowerCase();
        const track = { url: src, label: el.label || "", language: el.srclang || "", kind: kind };
        const http = scheme === "http" || scheme === "https";
        if (!http && scheme !== "blob" && scheme !== "data") {
            return null;
        }
        if (el.readyState !== LOADED) {
            return http ? track : null;
        }
        if (http) {
            const cues = cuesAsVtt(el.track);
            if (cues && cues.length <= MAX_CHARS) {
                track.body = cues;
            }
            return track;
        }
        if (scheme === "data") {
            track.url = "data:text/plain;xdm-hash=" + hash(src);
        }
        const body = (await readText(src)) || cuesAsVtt(el.track);
        if (!body || body.length > MAX_CHARS) {
            return null;
        }
        track.body = body;
        return track;
    }

    async function readText(src) {
        try {
            const res = await fetch(src);
            if (!res.ok) {
                return null;
            }
            const text = await res.text();
            return text.length <= MAX_CHARS ? text : null;
        } catch (e) {
            return null;
        }
    }

    function cuesAsVtt(textTrack) {
        const cues = textTrack && textTrack.cues;
        if (!cues || !cues.length) {
            return null;
        }
        const out = ["WEBVTT", ""];
        for (let i = 0; i < cues.length; i++) {
            const c = cues[i];
            if (typeof c.text !== "string") {
                continue;
            }
            const settings = cueSettings(c);
            out.push(time(c.startTime) + " --> " + time(c.endTime) + (settings ? " " + settings : ""),
                c.text.replace(/\n\s*\n/g, "\n"), "");
        }
        return out.length > 2 ? out.join("\n") : null;
    }

    function cueSettings(c) {
        const out = [];
        const pct = n => (Math.round(n * 1000) / 1000) + "%";
        try {
            if (c.vertical === "rl" || c.vertical === "lr") {
                out.push("vertical:" + c.vertical);
            }
            if (typeof c.line === "number") {
                const line = c.snapToLines ? String(c.line) : pct(c.line);
                out.push("line:" + line + (c.lineAlign && c.lineAlign !== "start" ? "," + c.lineAlign : ""));
            }
            if (typeof c.position === "number") {
                out.push("position:" + pct(c.position)
                    + (c.positionAlign && c.positionAlign !== "auto" ? "," + c.positionAlign : ""));
            }
            if (typeof c.size === "number" && c.size !== 100) {
                out.push("size:" + pct(c.size));
            }
            if (c.align && c.align !== "center") {
                out.push("align:" + c.align);
            }
        } catch (e) {
            // Not a VTTCue.
        }
        return out.join(" ");
    }

    function time(seconds) {
        const ms = Math.max(0, Math.round(seconds * 1000));
        const pad = (n, w) => String(n).padStart(w, "0");
        return pad(Math.floor(ms / 3600000), 2) + ":" + pad(Math.floor(ms / 60000) % 60, 2) + ":"
            + pad(Math.floor(ms / 1000) % 60, 2) + "." + pad(ms % 1000, 3);
    }

    function hash(s) {
        let h = 0x811c9dc5;
        for (let i = 0; i < s.length; i++) {
            h ^= s.charCodeAt(i);
            h = Math.imul(h, 0x01000193);
        }
        return (h >>> 0).toString(16);
    }

    function send(tracks) {
        try {
            const p = api.runtime.sendMessage({ type: "subtitle-tracks", tracks: tracks });
            p && p.catch && p.catch(() => { });
        } catch (e) {
            // Orphaned content script.
        }
    }
})();
