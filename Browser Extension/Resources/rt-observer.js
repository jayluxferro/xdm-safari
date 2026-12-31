"use strict";

/**
 * Registered only for "Reload & capture" in the bulk picker: runs at document_start in the top
 * frame of the reloaded page, then is unregistered again.
 */
(() => {
    if (globalThis.__xdmResourceLog instanceof Map) {
        return;
    }
    const MAX_ENTRIES = 5000;
    const SKIP_EXT = /\.(m?js|cjs|css|map)(?:$|[?#])/i;
    const log = new Map();
    globalThis.__xdmResourceLog = log;

    function record(list) {
        for (const e of list.getEntries()) {
            if (log.size >= MAX_ENTRIES) {
                return;
            }
            if (e.initiatorType === "script" || SKIP_EXT.test(e.name) || log.has(e.name)) {
                continue;
            }
            log.set(e.name, {
                i: e.initiatorType,
                m: e.contentType || "",
                s: e.decodedBodySize || e.encodedBodySize || 0,
                st: e.responseStatus || 0
            });
        }
    }

    try {
        new PerformanceObserver(record).observe({ type: "resource", buffered: true });
    } catch (e) {
        // Fallback to regular PerformanceResourceTiming buffer.
    }
})();
