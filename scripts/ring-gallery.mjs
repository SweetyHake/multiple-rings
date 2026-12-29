/* ------------------------------------------------------------------ */
/* Visual Ring Gallery (ApplicationV2) + IndexedDB 128px thumb cache  */
/* ------------------------------------------------------------------ */

import {
  createIdbStore,
  decodeBlobToBitmap,
  safeCloseBitmap,
  prefetchVariantStrip,
  clearPrefetchCache
} from "./ring-cache.mjs";

const THUMB_SIZE = 128;
const THUMB_CACHE_VER = "v3";
const MAX_CONCURRENT_THUMBS = 2;

const thumbStore = createIdbStore("mrings-ring-thumbs", "thumbs");

async function idbGetThumb(key) {
  const val = await thumbStore.get(key);
  if (val === null) return null;
  if (!(val instanceof Blob && val.size > 0)) {
    await thumbStore.del(key).catch(() => {});
    return null;
  }
  return val;
}

async function idbPutThumb(key, blob) {
  if (blob instanceof Blob && blob.size > 0) await thumbStore.put(key, blob);
}

export function buildThumbCacheKey(entry) {
  const t = entry?.thumb;
  if (!t?.imgUrl || !t?.ringRect) return null;
  const r = t.ringRect;
  const b = t.bkgRect;
  const top = t.topRect;
  const scale = (Number.isFinite(entry?.scale) && entry.scale > 0) ? entry.scale : 1;
  return [
    THUMB_CACHE_VER,
    entry.id,
    THUMB_SIZE,
    scale.toFixed(4),
    t.imgUrl,
    `${r.x},${r.y},${r.w},${r.h}`,
    b ? `${b.x},${b.y},${b.w},${b.h}` : "-",
    top ? `${t.topImgUrl || ""}:${top.x},${top.y},${top.w},${top.h}` : "-"
  ].join("|");
}

/* ------------------------------------------------------------------ */
/* Bounded thumbnail rendering queue (no VRAM retention)              */
/* ------------------------------------------------------------------ */

async function loadBitmapTransient(url, signal) {
  if (signal?.aborted) return null;
  const resp = await fetch(url, { signal, credentials: "same-origin" });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const blob = await resp.blob();
  if (signal?.aborted) return null;
  return decodeBlobToBitmap(blob);
}

function canvasToWebpBlob(canvas) {
  return new Promise((resolve) => {
    canvas.toBlob(
      (blob) => {
        if (blob) return resolve(blob);
        canvas.toBlob((pngBlob) => resolve(pngBlob ?? null), "image/png");
      },
      "image/webp",
      0.85
    );
  });
}

/**
 * Compute centered draw box for a ring thumbnail, applying pack scale so
 * oversized sheets (e.g. 2x rings with config.scale ~2.2) render at the same
 * real ring diameter as standard 1x rings.
 */
export function computeThumbDrawBox(size, rawScale) {
  const scale = (Number.isFinite(rawScale) && rawScale > 0) ? rawScale : 1;
  const drawSize = size * 0.88 * scale;
  const offset = (size - drawSize) * 0.5;
  return { offset, drawSize };
}

async function generateThumbBlob(entry, drawBakedThumb, signal) {
  const canvas = document.createElement("canvas");
  canvas.width = THUMB_SIZE;
  canvas.height = THUMB_SIZE;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";

  // Fast path: already baked in live atlas -> 0 network, 0 source decoding
  if (typeof drawBakedThumb === "function" && drawBakedThumb(entry.id, ctx, THUMB_SIZE)) {
    return canvasToWebpBlob(canvas);
  }

  const t = entry?.thumb;
  if (!t?.imgUrl || !t?.ringRect) return null;

  let mainImg = null;
  let topImg = null;
  try {
    mainImg = await loadBitmapTransient(t.imgUrl, signal);
    if (!mainImg || signal?.aborted) return null;
    const needsSeparateTop = Boolean(t.topRect && t.topImgUrl && t.topImgUrl !== t.imgUrl);
    if (needsSeparateTop) {
      topImg = await loadBitmapTransient(t.topImgUrl, signal);
      // Refuse incomplete overlay thumbnails so IDB never caches wrong coordinates from mainImg
      if (!topImg || signal?.aborted) return null;
    }
    if (signal?.aborted) return null;

    const { offset, drawSize } = computeThumbDrawBox(THUMB_SIZE, entry?.scale);
    const drawFrame = (img, rect) => {
      if (!img || !rect) return;
      ctx.drawImage(img, rect.x, rect.y, rect.w, rect.h, offset, offset, drawSize, drawSize);
    };

    drawFrame(mainImg, t.bkgRect);
    drawFrame(mainImg, t.ringRect);
    if (t.topRect) {
      drawFrame(needsSeparateTop ? topImg : mainImg, t.topRect);
    }
    // Piggyback on the already-decoded bitmaps to warm the lossless med-frame
    // cache (~0.3ms sync blit, background PNG save) before releasing them.
    try {
      entry.onSourceDecoded?.(mainImg, topImg);
    } catch { /* best effort */ }
    return await canvasToWebpBlob(canvas);
  } catch {
    return null;
  } finally {
    safeCloseBitmap(mainImg);
    safeCloseBitmap(topImg);
  }
}

class ThumbQueue {
  constructor(concurrency = MAX_CONCURRENT_THUMBS) {
    this.concurrency = concurrency;
    this.running = 0;
    this.queue = [];
    this.pendingTasks = new Map();
  }

  enqueue(key, task) {
    if (this.pendingTasks.has(key)) return;
    const item = { key, task };
    this.pendingTasks.set(key, item);
    this.queue.push(item);
    this._pump();
  }

  clear() {
    this.queue.length = 0;
    // Clear all keys (including aborted in-flight tasks) so rebind() can
    // re-enqueue them immediately; running tasks use identity checks in finally.
    this.pendingTasks.clear();
  }

  _pump() {
    while (this.running < this.concurrency && this.queue.length) {
      const next = this.queue.shift();
      this.running++;
      Promise.resolve()
        .then(() => next.task())
        .catch(() => {})
        .finally(() => {
          this.running--;
          if (this.pendingTasks.get(next.key) === next) this.pendingTasks.delete(next.key);
          this._pump();
        });
    }
  }
}

/* ------------------------------------------------------------------ */
/* Pure filter helper (exported for unit tests)                       */
/* ------------------------------------------------------------------ */

export function sortPackSources(sources, lang = globalThis.game?.i18n?.lang) {
  return [...sources].sort((a, b) => {
    if (a === "Foundry VTT") return -1;
    if (b === "Foundry VTT") return 1;
    return a.localeCompare(b, lang || undefined);
  });
}

export function matchesGalleryFilter(entry, { query = "", source = "" } = {}) {
  if (source && entry.source !== source) return false;
  if (query) {
    const q = query.trim().toLowerCase();
    if (q) {
      const hay = `${entry.label} ${entry.source} ${entry.id}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
  }
  return true;
}

/* ------------------------------------------------------------------ */
/* ApplicationV2 Ring Gallery Window                                  */
/* ------------------------------------------------------------------ */

let activeGallery = null;
let GalleryAppClass = null;
let galleryIdSeq = 0;
const pendingGalleryIds = new Set();

function getGalleryAppClass() {
  if (GalleryAppClass) return GalleryAppClass;
  const BaseApp = globalThis.foundry?.applications?.api?.ApplicationV2;
  if (!BaseApp) return null;

  class RingGalleryApp extends BaseApp {
    static DEFAULT_OPTIONS = {
      id: "mrings-ring-gallery",
      classes: ["mrings-window", "mrings-gallery"],
      window: {
        title: "MRINGS.Gallery.Title",
        icon: "fa-solid fa-table-cells-large",
        resizable: true
      },
      position: {
        width: 580,
        height: 540
      }
    };

    constructor(context, options = {}) {
      super(options);
      this._ctx = { ...(context ?? {}), selectedId: context?.selectedId ?? "" };
      this._sourceFilter = "";
      this._query = "";
      this._entries = [];
      this._entryById = new Map();
      this._cardMap = new Map();
      this._objectUrls = new Set();
      this._loadedThumbIds = new Set();
      this._thumbQueue = new ThumbQueue(MAX_CONCURRENT_THUMBS);
      this._observer = null;
      this._abort = null;
      this._hoverTimer = null;
      this._hoverCardId = null;
      this._closing = false;
      this._pendingMove = false;
      this._pendingWindowId = undefined;
      this._rebindGen = 0;
    }

    rebind(context) {
      this._ctx = { ...(context ?? {}), selectedId: context?.selectedId ?? "" };
      this._sourceFilter = "";
      this._query = "";
      this._entries = this._ctx.getEntries?.() ?? [];
      const { windowId } = ownerWindowContext(context?.ownerApp);
      const currentWindowId = this._pendingMove
        ? this._pendingWindowId
        : (this.window?.windowId || undefined);
      if (windowId !== currentWindowId) {
        this._pendingMove = true;
        this._pendingWindowId = windowId;
        const moveOpts = {
          force: true,
          window: windowId ? { windowId } : { detached: false, windowId: undefined }
        };
        const pos = computeInitialPosition(context?.ownerApp);
        if (pos) moveOpts.position = pos;
        // Foundry v14 ApplicationV2.#move() relocates the existing DOM without
        // invoking _renderHTML/_replaceHTML, so follow the move with a content re-render.
        const moveGen = ++this._rebindGen;
        Promise.resolve(this.render(moveOpts)).then(() => {
          if (this._rebindGen === moveGen) {
            this._pendingMove = false;
            if (!this._closing) this.render({ force: true });
          }
        }).catch(() => {
          if (this._rebindGen === moveGen) this._pendingMove = false;
        });
        return;
      }
      this.render({ force: true });
    }

    setSelectedId(id) {
      this._ctx.selectedId = id ?? "";
      for (const [cardId, el] of this._cardMap) {
        el.classList.toggle("selected", cardId === this._ctx.selectedId);
        el.setAttribute("aria-pressed", String(cardId === this._ctx.selectedId));
      }
    }

    async _renderHTML() {
      this._entries = this._ctx.getEntries?.() ?? [];
      this._entryById = new Map(this._entries.map(e => [e.id, e]));
      const loc = (k) => game.i18n.localize(k);

      const body = document.createElement("div");
      body.className = "mrings-gallery__body";

      /* ---- Toolbar ---- */
      const toolbar = document.createElement("div");
      toolbar.className = "mrings-gallery__toolbar";

      const searchRow = document.createElement("div");
      searchRow.className = "mrings-gallery__search-row";

      const searchBox = document.createElement("div");
      searchBox.className = "mrings-gallery__search-box";

      const searchIcon = document.createElement("i");
      searchIcon.className = "fa-solid fa-magnifying-glass mrings-gallery__search-icon";

      const searchInput = document.createElement("input");
      searchInput.type = "search";
      searchInput.className = "mrings-gallery__search-input";
      searchInput.placeholder = loc("MRINGS.Gallery.SearchPlaceholder");
      searchInput.value = this._query;
      searchInput.setAttribute("aria-label", loc("MRINGS.Gallery.SearchPlaceholder"));

      const clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = `mrings-gallery__search-clear${this._query ? "" : " is-hidden"}`;
      clearBtn.setAttribute("aria-label", loc("MRINGS.Gallery.ClearSearch"));
      clearBtn.innerHTML = '<i class="fa-solid fa-xmark"></i>';

      searchBox.append(searchIcon, searchInput, clearBtn);
      searchRow.appendChild(searchBox);

      const sources = sortPackSources(new Set(this._entries.map(e => e.source)));
      if (this._sourceFilter && (sources.length <= 1 || !sources.includes(this._sourceFilter))) {
        this._sourceFilter = "";
      }

      let sourceSelect = null;
      if (sources.length > 1) {
        sourceSelect = document.createElement("select");
        sourceSelect.className = "mrings-gallery__source-select";
        sourceSelect.setAttribute("aria-label", loc("MRINGS.Gallery.AllSources"));
        const allOpt = document.createElement("option");
        allOpt.value = "";
        allOpt.textContent = loc("MRINGS.Gallery.AllSources");
        sourceSelect.appendChild(allOpt);
        for (const src of sources) {
          const opt = document.createElement("option");
          opt.value = src;
          opt.textContent = src;
          if (src === this._sourceFilter) opt.selected = true;
          sourceSelect.appendChild(opt);
        }
        searchRow.appendChild(sourceSelect);
      }

      toolbar.append(searchRow);

      /* ---- Scrollable Grid ---- */
      const scroll = document.createElement("div");
      scroll.className = "mrings-gallery__scroll";

      const grid = document.createElement("div");
      grid.className = "mrings-gallery__grid";

      const empty = document.createElement("div");
      empty.className = "mrings-gallery__empty is-hidden";
      const emptyIcon = document.createElement("i");
      emptyIcon.className = "fa-solid fa-ring";
      const emptySpan = document.createElement("span");
      emptySpan.textContent = loc("MRINGS.Gallery.Empty");
      empty.append(emptyIcon, emptySpan);

      this._cardMap.clear();
      this._loadedThumbIds.clear();

      /* Default option card (hidden for world setting picker where a concrete ring is required) */
      if (this._ctx.showDefault !== false) {
        const defaultEntry = this._ctx.defaultPackId ? (this._entryById.get(this._ctx.defaultPackId) ?? null) : null;
        const defaultCard = this._buildDefaultCard(loc("MRINGS.WorldDefault"), defaultEntry, loc);
        grid.appendChild(defaultCard);
        this._cardMap.set("", defaultCard);
      }

      /* Ring pack cards */
      for (const entry of this._entries) {
        const card = this._buildRingCard(entry, loc);
        grid.appendChild(card);
        this._cardMap.set(entry.id, card);
      }

      scroll.append(grid, empty);
      body.append(toolbar, scroll);

      this._ui = { body, searchInput, clearBtn, sourceSelect, scroll, grid, empty };
      return body;
    }

    _replaceHTML(result, content) {
      this._teardownAsync();
      if (this._closing) return;
      content.replaceChildren(result);
      this._bindInteractions();
      this._applyFilters();
      this._setupLazyObserver();
      const selectedCard = this._cardMap.get(this._ctx.selectedId);
      if (selectedCard && !selectedCard.classList.contains("is-hidden")) {
        const scrollSelected = () => {
          if (!this._closing && selectedCard.isConnected) {
            selectedCard.scrollIntoView?.({ block: "nearest", inline: "nearest" });
          }
        };
        if (typeof globalThis.requestAnimationFrame === "function") requestAnimationFrame(scrollSelected);
        else scrollSelected();
      }
    }

    _buildDefaultCard(label, defaultEntry = null, loc = (k) => game.i18n.localize(k)) {
      const card = document.createElement("div");
      card.className = `mrings-card${this._ctx.selectedId === "" ? " selected" : ""}`;
      card.dataset.ringId = "";
      card.setAttribute("role", "button");
      card.setAttribute("tabindex", "0");
      card.setAttribute("aria-pressed", String(this._ctx.selectedId === ""));

      const wrap = document.createElement("div");
      wrap.className = "mrings-card__thumb-wrap";
      if (defaultEntry) {
        const skel = document.createElement("div");
        skel.className = "mrings-card__skeleton";
        const img = document.createElement("img");
        img.className = "mrings-card__thumb";
        img.alt = defaultEntry.label || label;
        img.decoding = "async";
        wrap.append(skel, img);
      } else {
        wrap.classList.add("is-loaded");
        wrap.innerHTML = '<i class="fa-solid fa-rotate-left mrings-card__default-icon"></i>';
      }

      const name = document.createElement("div");
      name.className = "mrings-card__name";
      name.textContent = label;
      if (defaultEntry?.label) name.dataset.tooltipText = defaultEntry.label;

      card.append(wrap);
      if (defaultEntry?.hasOverlay) {
        const flag = document.createElement("span");
        flag.className = "mrings-card__flag";
        flag.dataset.tooltipText = loc("MRINGS.Gallery.OverlayBadge");
        flag.innerHTML = '<i class="fa-solid fa-layer-group"></i>';
        card.appendChild(flag);
      }
      card.appendChild(name);
      return card;
    }

    _buildRingCard(entry, loc) {
      const isSelected = this._ctx.selectedId === entry.id;

      const card = document.createElement("div");
      card.className = `mrings-card${isSelected ? " selected" : ""}`;
      card.dataset.ringId = entry.id;
      card.setAttribute("role", "button");
      card.setAttribute("tabindex", "0");
      card.setAttribute("aria-pressed", String(isSelected));

      const wrap = document.createElement("div");
      wrap.className = "mrings-card__thumb-wrap";

      const skel = document.createElement("div");
      skel.className = "mrings-card__skeleton";

      const img = document.createElement("img");
      img.className = "mrings-card__thumb";
      img.alt = entry.label;
      img.decoding = "async";
      wrap.append(skel, img);

      const name = document.createElement("div");
      name.className = "mrings-card__name";
      name.textContent = entry.label;
      name.dataset.tooltipText = entry.label;

      card.append(wrap);
      if (entry.hasOverlay) {
        const flag = document.createElement("span");
        flag.className = "mrings-card__flag";
        flag.dataset.tooltipText = loc("MRINGS.Gallery.OverlayBadge");
        flag.innerHTML = '<i class="fa-solid fa-layer-group"></i>';
        card.appendChild(flag);
      }
      card.appendChild(name);
      return card;
    }

    _pickRing(ringId, { closeAfter = false } = {}) {
      this.setSelectedId(ringId);
      this._ctx.onSelect?.(ringId);
      if (closeAfter) this.close();
    }

    _bindInteractions() {
      const { searchInput, clearBtn, sourceSelect, grid } = this._ui;

      searchInput.addEventListener("input", () => {
        this._query = searchInput.value;
        clearBtn.classList.toggle("is-hidden", !this._query);
        this._applyFilters();
      });

      clearBtn.addEventListener("click", () => {
        this._query = "";
        searchInput.value = "";
        clearBtn.classList.add("is-hidden");
        searchInput.focus();
        this._applyFilters();
      });

      sourceSelect?.addEventListener("change", () => {
        this._sourceFilter = sourceSelect.value;
        this._applyFilters();
      });

      grid.addEventListener("click", (ev) => {
        const card = ev.target.closest?.(".mrings-card");
        if (!card) return;
        this._pickRing(card.dataset.ringId ?? "");
      });

      grid.addEventListener("dblclick", (ev) => {
        const card = ev.target.closest?.(".mrings-card");
        if (!card) return;
        this._pickRing(card.dataset.ringId ?? "", { closeAfter: true });
      });

      grid.addEventListener("keydown", (ev) => {
        if (ev.key !== "Enter" && ev.key !== " ") return;
        const card = ev.target.closest?.(".mrings-card");
        if (!card || ev.target !== card) return;
        ev.preventDefault();
        this._pickRing(card.dataset.ringId ?? "");
      });

      // Pre-decode cached lossless med strips on card hover (IDB-only) so
      // clicking a hovered card has 0ms decode latency.
      grid.addEventListener("pointerover", (ev) => {
        const card = ev.target.closest?.(".mrings-card");
        const rawId = card?.dataset?.ringId;
        const id = rawId === "" ? (this._ctx.defaultPackId || "") : (rawId || "");
        if (!id) {
          if (this._hoverCardId !== null) {
            this._hoverCardId = null;
            clearTimeout(this._hoverTimer);
            this._hoverTimer = null;
          }
          return;
        }
        if (id === this._hoverCardId) return;
        this._hoverCardId = id;
        clearTimeout(this._hoverTimer);
        const key = this._entryById.get(id)?.medCacheKey;
        if (!key) return;
        this._hoverTimer = setTimeout(() => prefetchVariantStrip(key), 50);
      });

      grid.addEventListener("pointerleave", () => {
        this._hoverCardId = null;
        clearTimeout(this._hoverTimer);
      });
    }

    _applyFilters() {
      const filterOpts = {
        query: this._query,
        source: this._sourceFilter
      };
      const defaultCard = this._cardMap.get("");
      const showDefault = Boolean(defaultCard) && !this._sourceFilter && !this._query.trim();
      defaultCard?.classList.toggle("is-hidden", !showDefault);

      let visibleCount = showDefault ? 1 : 0;
      for (const entry of this._entries) {
        const card = this._cardMap.get(entry.id);
        if (!card) continue;
        const visible = matchesGalleryFilter(entry, filterOpts);
        card.classList.toggle("is-hidden", !visible);
        if (visible) visibleCount++;
      }

      this._ui.empty.classList.toggle("is-hidden", visibleCount > 0);
      this._ui.grid.classList.toggle("is-hidden", visibleCount === 0);
    }

    _setupLazyObserver() {
      this._abort = new AbortController();
      const resolveCardEntry = (card) => {
        const id = card.dataset.ringId ?? "";
        if (id) return { cardKey: id, entry: this._entryById.get(id) ?? null };
        const defId = this._ctx.defaultPackId;
        return { cardKey: "", entry: defId ? (this._entryById.get(defId) ?? null) : null };
      };
      const schedule = (card) => {
        const { cardKey, entry } = resolveCardEntry(card);
        if (!entry || this._loadedThumbIds.has(cardKey)) return;
        this._loadedThumbIds.add(cardKey);
        this._loadCardThumb(entry, card, cardKey || "__default__");
      };

      if (typeof globalThis.IntersectionObserver === "function") {
        this._observer = new IntersectionObserver((obsEntries) => {
          for (const oe of obsEntries) {
            if (!oe.isIntersecting) continue;
            this._observer?.unobserve(oe.target);
            schedule(oe.target);
          }
        }, { root: this._ui.scroll, rootMargin: "160px 0px" });

        for (const [, card] of this._cardMap) {
          if (resolveCardEntry(card).entry) this._observer.observe(card);
        }
      } else {
        for (const [, card] of this._cardMap) {
          if (resolveCardEntry(card).entry) schedule(card);
        }
      }
    }

    _loadCardThumb(entry, card, queueKey = entry.id) {
      const wrap = card.querySelector(".mrings-card__thumb-wrap");
      const img = card.querySelector(".mrings-card__thumb");
      if (!wrap || !img) return;
      const cacheKey = buildThumbCacheKey(entry);
      const signal = this._abort?.signal;

      const applyBlob = (blob, { fromCache = false } = {}) => {
        if (signal?.aborted) return;
        if (!(blob instanceof Blob && blob.size > 0)) {
          wrap.classList.add("is-loaded");
          return;
        }
        const url = URL.createObjectURL(blob);
        this._objectUrls.add(url);
        const releaseUrl = () => {
          if (this._objectUrls.delete(url)) {
            try { URL.revokeObjectURL(url); } catch { /* noop */ }
          }
        };
        img.onload = () => {
          img.classList.add("is-ready");
          wrap.classList.add("is-loaded");
          releaseUrl();
        };
        img.onerror = () => {
          releaseUrl();
          if (fromCache && cacheKey && !signal?.aborted) {
            thumbStore.del(cacheKey).catch(() => {});
            generateAndApply().catch(() => wrap.classList.add("is-loaded"));
            return;
          }
          wrap.classList.add("is-loaded");
        };
        img.src = url;
      };

      const generateAndApply = async () => {
        // Fast path for already-baked packs: extract straight from live atlasCanvas
        if (typeof this._ctx.drawBakedThumb === "function" && this._ctx.drawBakedThumb(entry.id, null, THUMB_SIZE)) {
          const blob = await generateThumbBlob(entry, this._ctx.drawBakedThumb, signal);
          if (signal?.aborted) return;
          if (blob && blob.size > 0) {
            if (cacheKey) idbPutThumb(cacheKey, blob);
            applyBlob(blob);
            return;
          }
        }
        // Unbaked packs go through bounded queue (max 2 simultaneous decodes)
        this._thumbQueue.enqueue(queueKey, async () => {
          if (signal?.aborted) return;
          const blob = await generateThumbBlob(entry, null, signal);
          if (signal?.aborted) return;
          if (blob && blob.size > 0 && cacheKey) idbPutThumb(cacheKey, blob);
          applyBlob(blob);
        });
      };

      // Check IndexedDB first without consuming a heavy decode slot
      (async () => {
        if (cacheKey) {
          const cached = await idbGetThumb(cacheKey);
          if (signal?.aborted) return;
          if (cached) {
            applyBlob(cached, { fromCache: true });
            return;
          }
        }
        await generateAndApply();
      })().catch(() => wrap.classList.add("is-loaded"));
    }

    _teardownAsync() {
      clearTimeout(this._hoverTimer);
      this._hoverTimer = null;
      this._hoverCardId = null;
      clearPrefetchCache();
      this._observer?.disconnect();
      this._observer = null;
      this._abort?.abort();
      this._abort = null;
      this._thumbQueue.clear();
      for (const url of this._objectUrls) {
        try { URL.revokeObjectURL(url); } catch { /* noop */ }
      }
      this._objectUrls.clear();
    }

    _tearDown(options) {
      this._teardownAsync();
      pendingGalleryIds.delete(this.id);
      if (activeGallery === this) activeGallery = null;
      super._tearDown?.(options);
    }

    async close(options = {}) {
      this._closing = true;
      return super.close(options);
    }
  }

  GalleryAppClass = RingGalleryApp;
  return GalleryAppClass;
}

function ownerWindowContext(ownerApp) {
  const ownerWin = ownerApp?.element?.ownerDocument?.defaultView ?? null;
  const isMain = !ownerWin || ownerWin === globalThis.window;
  const windowId = ownerApp?.window?.windowId || (!isMain ? ownerWin?.id : undefined) || undefined;
  return { ownerWin: ownerWin ?? globalThis.window, windowId };
}

export function openRingGallery(context) {
  const App = getGalleryAppClass();
  if (!App) return null;
  const { windowId } = ownerWindowContext(context?.ownerApp);
  if (activeGallery && !activeGallery._closing) {
    const wasPending = activeGallery._pendingMove;
    const prevWinId = wasPending ? activeGallery._pendingWindowId : (activeGallery.window?.windowId || undefined);
    activeGallery.rebind(context);
    if (activeGallery.rendered && !wasPending && prevWinId === windowId) activeGallery.bringToFront?.();
    return activeGallery;
  }
  // If a prior instance is mid close-animation or hasn't finished its first
  // render yet, allocate a distinct id so an old window's deferred
  // `instances.delete(this.#id)` cannot evict the new live gallery.
  const baseId = App.DEFAULT_OPTIONS?.id ?? "mrings-ring-gallery";
  const instances = globalThis.foundry?.applications?.instances;
  let id = baseId;
  while (instances?.has?.(id) || pendingGalleryIds.has(id)) {
    id = `${baseId}-${++galleryIdSeq}`;
  }
  pendingGalleryIds.add(id);
  const pos = computeInitialPosition(context?.ownerApp);
  const gallery = new App(context, { id, ...(pos ? { position: pos } : {}) });
  if (windowId) {
    gallery._pendingMove = true;
    gallery._pendingWindowId = windowId;
  }
  activeGallery = gallery;
  const renderOpts = { force: true, ...(windowId ? { window: { windowId } } : {}) };
  Promise.resolve(gallery.render(renderOpts)).then(() => {
    if (gallery._rebindGen === 0) gallery._pendingMove = false;
  }, () => {
    if (gallery._rebindGen === 0) gallery._pendingMove = false;
    pendingGalleryIds.delete(id);
    if (activeGallery === gallery) activeGallery = null;
  });
  return gallery;
}

export function syncRingGallerySelection(ownerApp, selectedId) {
  if (!activeGallery || activeGallery._closing) return;
  if (ownerApp && activeGallery._ctx?.ownerApp !== ownerApp) return;
  if (activeGallery.rendered) activeGallery.setSelectedId(selectedId);
  else if (activeGallery._ctx) activeGallery._ctx.selectedId = selectedId ?? "";
}

export function closeRingGalleryForApp(ownerApp) {
  if (!activeGallery) return;
  if (!ownerApp || activeGallery._ctx?.ownerApp === ownerApp) {
    activeGallery.close().catch(() => {});
  }
}

function computeInitialPosition(ownerApp) {
  try {
    const ownerPos = ownerApp?.position;
    if (!ownerPos || !Number.isFinite(ownerPos.left) || !Number.isFinite(ownerPos.top)) return null;
    const gap = 12;
    const margin = 16;
    const { ownerWin } = ownerWindowContext(ownerApp);
    const vw = ownerWin?.innerWidth ?? 1280;
    const vh = ownerWin?.innerHeight ?? 800;
    const maxW = Math.min(540, Math.max(280, vw - 2 * margin));
    const minW = Math.min(390, maxW);
    const h = Math.min(540, Math.max(260, vh - 2 * margin));
    const ownerW = Number.isFinite(ownerPos.width) ? ownerPos.width : 500;
    const spaceRight = vw - (ownerPos.left + ownerW + gap) - margin;
    const spaceLeft = ownerPos.left - gap - margin;

    let width = maxW;
    let left;
    if (spaceRight >= minW && spaceRight >= spaceLeft) {
      width = Math.min(maxW, Math.floor(spaceRight));
      left = ownerPos.left + ownerW + gap;
    } else if (spaceLeft >= minW) {
      width = Math.min(maxW, Math.floor(spaceLeft));
      left = Math.max(margin, ownerPos.left - width - gap);
    } else {
      left = Math.max(margin, Math.min(ownerPos.left + 40, vw - width - margin));
    }
    const top = Math.max(margin, Math.min(ownerPos.top, vh - h - margin));
    return { left: Math.round(left), top: Math.round(top), width: Math.round(width), height: Math.round(h) };
  } catch {
    return null;
  }
}
