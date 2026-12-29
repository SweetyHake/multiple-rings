/* ------------------------------------------------------------------ */
/* Lossless per-variant frame strip cache (IndexedDB + hover LRU)     */
/* Avoids re-decoding 90-356 MB full spritesheets on ring switches.   */
/* ------------------------------------------------------------------ */

const FRAME_DB_NAME = "mrings-ring-frames";
const FRAME_STORE = "frames";
const FRAME_CACHE_VER = "f1";
const MAX_CACHED_FRAME_SIDE = 1024;
const MAX_IDB_ENTRIES = 120;
const PRUNE_THRESHOLD = 140;
const MAX_SAVE_QUEUE = 10;
const HOVER_CACHE_MAX = 4;
const IDB_OP_TIMEOUT_MS = 1500;
const LRU_TOUCH_INTERVAL_MS = 60_000;

const knownCachedKeys = new Set();
const pendingSaves = new Set();
const saveQueue = [];
let savingNow = false;

// Small RAM LRU of pre-decoded ImageBitmaps populated on gallery card hover
// so clicking a hovered card needs 0ms to obtain pixels.
const hoverCache = new Map(); // cacheKey -> { bitmap, slots }
const hoverInFlight = new Map(); // cacheKey -> { gen, promise }
let hoverGeneration = 0;

export function safeCloseBitmap(bmp) {
  try {
    if (bmp && typeof bmp.close === "function") bmp.close();
  } catch { /* already closed */ }
}

function isUsableSource(src) {
  if (!src) return false;
  const w = src.naturalWidth ?? src.width ?? 0;
  const h = src.naturalHeight ?? src.height ?? 0;
  return w > 0 && h > 0;
}

function sortVariantRects(rects) {
  return [...rects].sort((a, b) => {
    const topDiff = (a.isTop ? 1 : 0) - (b.isTop ? 1 : 0);
    if (topDiff !== 0) return topDiff;
    return String(a.key).localeCompare(String(b.key));
  });
}

/* ------------------------------------------------------------------ */
/* Shared IndexedDB helper (used by both frame cache and thumbnails)  */
/* ------------------------------------------------------------------ */

export function createIdbStore(dbName, storeName, version = 1) {
  let dbPromise = null;
  const open = () => {
    if (dbPromise) return dbPromise;
    const idb = globalThis.indexedDB;
    if (!idb) return Promise.resolve(null);
    let p = null;
    let failedSync = false;
    p = new Promise((resolve) => {
      let settled = false;
      const finish = (db) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!db) {
          if (p) {
            if (dbPromise === p) dbPromise = null;
          } else {
            failedSync = true;
          }
        }
        resolve(db);
      };
      const timer = setTimeout(() => finish(null), IDB_OP_TIMEOUT_MS);
      try {
        const req = idb.open(dbName, version);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(storeName)) db.createObjectStore(storeName);
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => {
            try { db.close(); } catch { /* noop */ }
            if (dbPromise === p) dbPromise = null;
          };
          db.onclose = () => {
            if (dbPromise === p) dbPromise = null;
          };
          if (settled) {
            try { db.close(); } catch { /* noop */ }
            return;
          }
          finish(db);
        };
        req.onerror = () => finish(null);
        req.onblocked = () => finish(null);
      } catch {
        finish(null);
      }
    });
    if (!failedSync) dbPromise = p;
    return p;
  };

  const get = async (key) => {
    const db = await open();
    if (!db) return null;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      };
      const timer = setTimeout(() => finish(null), IDB_OP_TIMEOUT_MS);
      try {
        const tx = db.transaction(storeName, "readonly");
        const req = tx.objectStore(storeName).get(key);
        req.onsuccess = () => finish(req.result ?? null);
        req.onerror = () => finish(null);
        tx.onabort = () => finish(null);
        tx.onerror = () => finish(null);
      } catch {
        finish(null);
      }
    });
  };

  const has = async (key) => {
    const db = await open();
    if (!db) return false;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      };
      const timer = setTimeout(() => finish(false), IDB_OP_TIMEOUT_MS);
      try {
        const tx = db.transaction(storeName, "readonly");
        const req = tx.objectStore(storeName).getKey(key);
        req.onsuccess = () => finish(req.result !== undefined);
        req.onerror = () => finish(false);
        tx.onabort = () => finish(false);
        tx.onerror = () => finish(false);
      } catch {
        finish(false);
      }
    });
  };

  const put = async (key, value) => {
    const db = await open();
    if (!db) return { ok: false, db: null };
    const ok = await new Promise((resolve) => {
      let settled = false;
      const finish = (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(res);
      };
      const timer = setTimeout(() => finish(false), IDB_OP_TIMEOUT_MS);
      try {
        const tx = db.transaction(storeName, "readwrite");
        tx.objectStore(storeName).put(value, key);
        tx.oncomplete = () => finish(true);
        tx.onerror = () => finish(false);
        tx.onabort = () => finish(false);
      } catch {
        finish(false);
      }
    });
    return { ok, db: ok ? db : null };
  };

  const del = async (key) => {
    const db = await open();
    if (!db) return false;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(res);
      };
      const timer = setTimeout(() => finish(false), IDB_OP_TIMEOUT_MS);
      try {
        const tx = db.transaction(storeName, "readwrite");
        tx.objectStore(storeName).delete(key);
        tx.oncomplete = () => finish(true);
        tx.onerror = () => finish(false);
        tx.onabort = () => finish(false);
      } catch {
        finish(false);
      }
    });
  };

  return { open, get, has, put, del };
}

const frameStore = createIdbStore(FRAME_DB_NAME, FRAME_STORE);

/* ------------------------------------------------------------------ */
/* Deterministic cache key (exported for unit tests)                  */
/* ------------------------------------------------------------------ */

/**
 * Build a stable cache key for a single size variant's frames. Returns null
 * when the variant is missing frames or exceeds the compact cache size limit
 * (e.g. 2048px / 4096px gargantuan frames).
 */
export function buildVariantCacheKey(cfgId, variantKey, imgUrl, rects) {
  if (!cfgId || !variantKey || !imgUrl || !Array.isArray(rects) || !rects.length) return null;
  const vRects = rects.filter(r => r && r.variant === variantKey);
  if (!vRects.length) return null;

  const parts = [FRAME_CACHE_VER, cfgId, variantKey, imgUrl];
  for (const r of sortVariantRects(vRects)) {
    const fr = r.data?.frame;
    if (!fr || !(fr.w > 0 && fr.h > 0)) return null;
    if (fr.w > MAX_CACHED_FRAME_SIDE || fr.h > MAX_CACHED_FRAME_SIDE) return null;
    const prefix = r.isTop ? `top:${r.imageOverride || ""}:` : "";
    parts.push(`${prefix}${r.key}=${fr.x},${fr.y},${fr.w},${fr.h}`);
  }
  return parts.join("|");
}

/* ------------------------------------------------------------------ */
/* IndexedDB persistence                                              */
/* ------------------------------------------------------------------ */

function isValidSlotsMap(slots) {
  if (!slots || typeof slots !== "object" || Array.isArray(slots)) return false;
  const entries = Object.values(slots);
  if (!entries.length) return false;
  return entries.every(s =>
    s && typeof s === "object"
    && Number.isFinite(s.x) && Number.isFinite(s.y)
    && Number.isFinite(s.w) && s.w > 0
    && Number.isFinite(s.h) && s.h > 0
  );
}

function touchFrameLru(key, record) {
  const now = Date.now();
  if (now - (record.ts ?? 0) > LRU_TOUCH_INTERVAL_MS) {
    frameStore.put(key, { ...record, ts: now }).catch(() => {});
  }
}

async function idbGetFrame(key) {
  const val = await frameStore.get(key);
  if (val === null) return null;
  if (!(val && val.blob instanceof Blob && val.blob.size > 0 && isValidSlotsMap(val.slots))) {
    // Delete corrupt/malformed IDB record so future saves are not skipped by frameStore.has(key).
    await frameStore.del(key).catch(() => {});
    return null;
  }
  return val;
}

async function idbPutFrame(key, record) {
  const { ok, db } = await frameStore.put(key, record);
  if (ok && db) await pruneFrameStoreIfNeeded(db);
  return ok;
}

function runIdbTxWithTimeout(fallback, executor) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => finish(fallback), IDB_OP_TIMEOUT_MS);
    try {
      executor(finish);
    } catch {
      finish(fallback);
    }
  });
}

async function pruneFrameStoreIfNeeded(db) {
  try {
    const count = await runIdbTxWithTimeout(0, (finish) => {
      const tx = db.transaction(FRAME_STORE, "readonly");
      const req = tx.objectStore(FRAME_STORE).count();
      req.onsuccess = () => finish(req.result || 0);
      req.onerror = () => finish(0);
      tx.onabort = () => finish(0);
      tx.onerror = () => finish(0);
    });
    if (count <= PRUNE_THRESHOLD) return;

    const entries = await runIdbTxWithTimeout([], (finish) => {
      const list = [];
      const tx = db.transaction(FRAME_STORE, "readonly");
      const req = tx.objectStore(FRAME_STORE).openCursor();
      req.onsuccess = () => {
        const cur = req.result;
        if (!cur) return finish(list);
        list.push({ key: cur.key, ts: cur.value?.ts ?? 0 });
        cur.continue();
      };
      req.onerror = () => finish(list);
      tx.onabort = () => finish(list);
      tx.onerror = () => finish(list);
    });

    entries.sort((a, b) => a.ts - b.ts);
    const excess = entries.length - MAX_IDB_ENTRIES;
    if (excess <= 0) return;

    const toDelete = entries.slice(0, excess).map(e => e.key);
    await runIdbTxWithTimeout(undefined, (finish) => {
      const tx = db.transaction(FRAME_STORE, "readwrite");
      const store = tx.objectStore(FRAME_STORE);
      for (const k of toDelete) store.delete(k);
      tx.oncomplete = () => {
        for (const k of toDelete) knownCachedKeys.delete(k);
        finish();
      };
      tx.onerror = () => finish();
      tx.onabort = () => finish();
    });
  } catch { /* best effort */ }
}

/* ------------------------------------------------------------------ */
/* Background PNG strip encoder (lossless, non-blocking)              */
/* ------------------------------------------------------------------ */

function pumpSaveQueue() {
  if (savingNow || !saveQueue.length) return;
  savingNow = true;
  const item = saveQueue.shift();
  (async () => {
    try {
      if (knownCachedKeys.has(item.key)) return;
      if (await frameStore.has(item.key)) {
        knownCachedKeys.add(item.key);
        return;
      }
      const blob = await new Promise((resolve) => {
        try {
          item.canvas.toBlob((b) => resolve(b ?? null), "image/png");
        } catch {
          resolve(null);
        }
      });
      if (!blob) return;
      const saved = await idbPutFrame(item.key, { blob, slots: item.slots, ts: Date.now() });
      if (saved) knownCachedKeys.add(item.key);
    } catch { /* best effort */ } finally {
      // Release backing store of the temporary strip canvas immediately
      item.canvas.width = 0;
      item.canvas.height = 0;
      pendingSaves.delete(item.key);
      savingNow = false;
      if (saveQueue.length) setTimeout(pumpSaveQueue, 0);
    }
  })();
}

/**
 * Synchronously blit a variant's frames into a tiny horizontal strip canvas
 * (<0.5ms), then encode as lossless PNG and persist to IndexedDB in the
 * background. Callers may close/release `mainSource` immediately afterwards.
 */
export function cacheVariantStripFromSources(cacheKey, variantRects, mainSource, topSourceLookup = null) {
  if (!cacheKey || knownCachedKeys.has(cacheKey) || pendingSaves.has(cacheKey)) return false;
  if (saveQueue.length >= MAX_SAVE_QUEUE) return false;
  if (!isUsableSource(mainSource) || !Array.isArray(variantRects) || !variantRects.length) return false;
  if (typeof document === "undefined") return false;

  // Verify every required source is present before creating the strip so we
  // never cache a partial pack missing its overlay.
  const drawOps = [];
  let stripW = 0;
  let stripH = 0;
  const slots = {};
  for (const r of sortVariantRects(variantRects)) {
    const fr = r.data?.frame;
    if (!fr || !(fr.w > 0 && fr.h > 0)) return false;
    if (fr.w > MAX_CACHED_FRAME_SIDE || fr.h > MAX_CACHED_FRAME_SIDE) return false;
    let src = mainSource;
    if (r.isTop && r.imageOverride) {
      src = typeof topSourceLookup === "function" ? topSourceLookup(r) : null;
      if (!isUsableSource(src)) return false;
    }
    const slotKey = r.isTop ? `top:${r.variant}` : r.key;
    slots[slotKey] = { x: stripW, y: 0, w: fr.w, h: fr.h };
    drawOps.push({ src, fr, dx: stripW });
    stripW += fr.w;
    if (fr.h > stripH) stripH = fr.h;
  }

  if (!(stripW > 0 && stripH > 0)) return false;
  const canvas = document.createElement("canvas");
  canvas.width = stripW;
  canvas.height = stripH;
  const ctx = canvas.getContext("2d");
  if (!ctx) return false;

  try {
    for (const op of drawOps) {
      ctx.drawImage(op.src, op.fr.x, op.fr.y, op.fr.w, op.fr.h, op.dx, 0, op.fr.w, op.fr.h);
    }
  } catch {
    canvas.width = 0;
    canvas.height = 0;
    return false;
  }

  pendingSaves.add(cacheKey);
  saveQueue.push({ key: cacheKey, canvas, slots });
  // Yield once so the current paint/click finishes before PNG compression runs
  setTimeout(pumpSaveQueue, 0);
  return true;
}

/* ------------------------------------------------------------------ */
/* Decoding & hover LRU                                               */
/* ------------------------------------------------------------------ */

export async function decodeBlobToBitmap(blob) {
  if (!(blob instanceof Blob)) return null;
  if (typeof globalThis.createImageBitmap === "function") {
    return await createImageBitmap(blob);
  }
  const objUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = reject;
      el.src = objUrl;
    });
    return img;
  } finally {
    URL.revokeObjectURL(objUrl);
  }
}

function storeHoverEntry(cacheKey, bitmap, slots) {
  if (hoverCache.has(cacheKey)) {
    const old = hoverCache.get(cacheKey);
    hoverCache.delete(cacheKey);
    if (old?.bitmap && old.bitmap !== bitmap) safeCloseBitmap(old.bitmap);
  }
  hoverCache.set(cacheKey, { bitmap, slots });
  while (hoverCache.size > HOVER_CACHE_MAX) {
    const oldestKey = hoverCache.keys().next().value;
    const evicted = hoverCache.get(oldestKey);
    hoverCache.delete(oldestKey);
    safeCloseBitmap(evicted?.bitmap);
  }
}

/**
 * Pre-decode a cached variant strip into the tiny hover LRU (IDB-only, never
 * touches the network). Safe to fire-and-forget on gallery card hover.
 */
export function prefetchVariantStrip(cacheKey) {
  if (!cacheKey || hoverCache.has(cacheKey)) return;
  const gen = hoverGeneration;
  const existing = hoverInFlight.get(cacheKey);
  if (existing && existing.gen === gen) return;
  const entry = { gen, promise: null };
  entry.promise = Promise.resolve().then(async () => {
    try {
      const record = await idbGetFrame(cacheKey);
      if (!record) {
        if (!pendingSaves.has(cacheKey)) knownCachedKeys.delete(cacheKey);
        return;
      }
      if (gen !== hoverGeneration) return;
      let bitmap;
      try {
        bitmap = await decodeBlobToBitmap(record.blob);
      } catch {
        bitmap = null;
      }
      if (!isUsableSource(bitmap)) {
        safeCloseBitmap(bitmap);
        if (!pendingSaves.has(cacheKey)) knownCachedKeys.delete(cacheKey);
        await frameStore.del(cacheKey).catch(() => {});
        return;
      }
      knownCachedKeys.add(cacheKey);
      touchFrameLru(cacheKey, record);
      if (gen !== hoverGeneration || hoverCache.has(cacheKey)) {
        safeCloseBitmap(bitmap);
        return;
      }
      storeHoverEntry(cacheKey, bitmap, record.slots);
    } catch { /* best effort */ } finally {
      if (hoverInFlight.get(cacheKey) === entry) hoverInFlight.delete(cacheKey);
    }
  });
  hoverInFlight.set(cacheKey, entry);
}

/** Release every pre-decoded hover ImageBitmap (called when the gallery closes). */
export function clearPrefetchCache() {
  hoverGeneration++;
  for (const entry of hoverCache.values()) {
    safeCloseBitmap(entry?.bitmap);
  }
  hoverCache.clear();
}

function takeHoverEntry(cacheKey) {
  const entry = hoverCache.get(cacheKey);
  if (!entry) return null;
  hoverCache.delete(cacheKey);
  if (isUsableSource(entry.bitmap)) {
    return {
      source: entry.bitmap,
      slots: entry.slots,
      close: () => safeCloseBitmap(entry.bitmap)
    };
  }
  safeCloseBitmap(entry.bitmap);
  return null;
}

/**
 * Obtain a ready-to-blit decoded strip for a cached variant. Checks the 0ms
 * hover LRU first, then IndexedDB (~4-12ms). Ownership of the returned
 * bitmap transfers to the caller, who must call `close()` once blitted.
 */
export async function takeCachedVariantStrip(cacheKey) {
  if (!cacheKey) return null;

  // 0ms fast path from hover LRU
  const hovered = takeHoverEntry(cacheKey);
  if (hovered) return hovered;

  // Wait if hover prefetch for this exact key is already decoding
  const inflight = hoverInFlight.get(cacheKey);
  if (inflight?.promise) {
    try { await inflight.promise; } catch { /* noop */ }
    const ready = takeHoverEntry(cacheKey);
    if (ready) return ready;
  }

  // IndexedDB lossless strip (~4-12ms)
  const record = await idbGetFrame(cacheKey);
  if (!record) {
    if (!pendingSaves.has(cacheKey)) knownCachedKeys.delete(cacheKey);
    return null;
  }
  let bitmap;
  try {
    bitmap = await decodeBlobToBitmap(record.blob);
  } catch {
    bitmap = null;
  }
  if (!isUsableSource(bitmap)) {
    safeCloseBitmap(bitmap);
    if (!pendingSaves.has(cacheKey)) knownCachedKeys.delete(cacheKey);
    await frameStore.del(cacheKey).catch(() => {});
    return null;
  }
  knownCachedKeys.add(cacheKey);
  touchFrameLru(cacheKey, record);
  return {
    source: bitmap,
    slots: record.slots,
    close: () => safeCloseBitmap(bitmap)
  };
}

/** Expose hover cache internals for unit tests. */
export const _testHoverCache = {
  store: storeHoverEntry,
  size: () => hoverCache.size,
  has: (k) => hoverCache.has(k),
  clear: clearPrefetchCache
};
