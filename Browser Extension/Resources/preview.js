"use strict";

/**
 * Keyframe previews for captured MP4 files via XDM's /preview endpoint, decoded with WebCodecs.
 */
const PREVIEW_API = globalThis.browser || globalThis.chrome;
const PREVIEW_URL = "http://127.0.0.1:8597/preview";
const PREVIEW_TIMEOUT_MS = 20000;
const PREVIEW_WIDTH = 160;

function previewCacheArea() {
    return (PREVIEW_API.storage && PREVIEW_API.storage.session) || PREVIEW_API.storage.local;
}

function previewFetch(body) {
    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
        return fetch(PREVIEW_URL, {
            method: "POST",
            body: body,
            signal: AbortSignal.timeout(PREVIEW_TIMEOUT_MS)
        });
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PREVIEW_TIMEOUT_MS);
    return fetch(PREVIEW_URL, {
        method: "POST",
        body: body,
        signal: controller.signal
    }).finally(() => clearTimeout(timer));
}

var FramePreviews = class FramePreviews {
    static key(id) {
        return "preview:" + id;
    }

    static async cached(id) {
        try {
            const key = FramePreviews.key(id);
            const stored = await previewCacheArea().get(key);
            return (stored && stored[key]) || null;
        } catch (e) {
            return null;
        }
    }

    static async load(id) {
        const res = await previewFetch(JSON.stringify({ vid: id + "" }));
        if (!res.ok) {
            throw new Error("XDM answered " + res.status);
        }
        const reply = await res.json();
        if (reply.error) {
            throw new Error(reply.error);
        }
        const images = await FramePreviews.decode(reply);
        try {
            await previewCacheArea().set({ [FramePreviews.key(id)]: images });
        } catch (e) {
            // Cache is best-effort.
        }
        return images;
    }

    static async decode(reply) {
        if (typeof VideoDecoder === "undefined") {
            throw new Error("This browser cannot decode video frames");
        }
        const config = { codec: reply.codec, codedWidth: reply.width, codedHeight: reply.height };
        if (reply.description) {
            config.description = FramePreviews.bytes(reply.description);
        }
        const support = await VideoDecoder.isConfigSupported(config);
        if (!support.supported) {
            throw new Error("This browser cannot decode " + reply.codec);
        }

        const frames = [];
        const decoder = new VideoDecoder({ output: frame => frames.push(frame), error: () => { } });
        try {
            decoder.configure(config);
            for (const f of reply.frames) {
                decoder.decode(new EncodedVideoChunk({ type: "key", timestamp: f.timeUs, data: FramePreviews.bytes(f.data) }));
            }
            await decoder.flush();
        } catch (e) {
            if (frames.length === 0) {
                throw new Error("Could not decode the video frames");
            }
        } finally {
            if (decoder.state !== "closed") {
                decoder.close();
            }
        }

        const images = [];
        for (const frame of frames) {
            try {
                images.push(await FramePreviews.toJpeg(frame));
            } finally {
                frame.close();
            }
        }
        return images;
    }

    static async toJpeg(frame) {
        const width = PREVIEW_WIDTH;
        const height = Math.max(1, Math.round(width * frame.displayHeight / frame.displayWidth));
        if (typeof OffscreenCanvas !== "undefined") {
            const canvas = new OffscreenCanvas(width, height);
            if (typeof canvas.convertToBlob === "function") {
                canvas.getContext("2d").drawImage(frame, 0, 0, width, height);
                const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.75 });
                return new Promise((resolve, reject) => {
                    const reader = new FileReader();
                    reader.onload = () => resolve(reader.result);
                    reader.onerror = () => reject(reader.error);
                    reader.readAsDataURL(blob);
                });
            }
        }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        canvas.getContext("2d").drawImage(frame, 0, 0, width, height);
        return canvas.toDataURL("image/jpeg", 0.75);
    }

    static bytes(base64) {
        return Uint8Array.from(atob(base64), c => c.charCodeAt(0));
    }
};
globalThis.FramePreviews = FramePreviews;
