import {buildTopLayerClasses, TOP_LAYER_EFFECT} from "./top-ring.mjs";

const MODULE_ID = "multiple-rings";
const RING_SELECT_ID = "multiple-rings-appearance-select";
const FLAG_PATH = `flags.${MODULE_ID}.ringAppearance`;
const SUBJECT_VIDEO_FLAG_PATH = `flags.${MODULE_ID}.subjectVideo`;
const TOKEN_FLAG_PATH = `token.${FLAG_PATH}`;
const MEGA_ID = "mringsCombinedRings";
const MEGA_SHEET_KEY = "multiple-rings-combined.json";

// Eviction: unload packs the moment no placed token wears them. The debounce
// collapses token bursts (paste, bulk delete, scene load) into one rebuild.
const EVICT_DEBOUNCE_MS = 500;

// Quality ladder for the per-pack bake budget (descending). When packs don't
// fit the atlas, the least important ones step down rung by rung.
const SCALE_STEPS = [1, 0.9, 0.8, 0.7, 0.6, 0.5, 0.4, 0.3, 0.2, 0.1];
// The world default ring is on every un-flagged token — it degrades like any
// other pack but never drops below this rung.
const WORLD_MIN_SCALE = 0.5;
// Reference density of well-authored ring sheets: ~512px of frame per grid
// cell (med 512 @ gridTarget 1, lrg 1024 @ 2, gnt 2048 @ 4). Frames denser
// than this are capped at bake time — the ring shader samples the frame at
// the token's on-screen size, so extra texels never reach the screen.
const RING_PX_PER_CELL = 512;
// Transparent gutter between atlas slots: keeps linear filtering (and
// mipmaps) from bleeding neighbouring frames into a ring's edge.
const SLOT_PAD = 4;
// Browsers cap 2D canvases below what some GPUs report as MAX_TEXTURE_SIZE
// (Chrome: 32767px per side, ~268M px area); past the cap a canvas silently
// fails. 16384² is the largest square every major browser accepts.
const CANVAS_MAX_SIDE = 16384;
// Spare rows reserved on every (re)plan so the next worn pack or size
// variant can usually be appended instead of forcing a full rebuild.
const ATLAS_HEADROOM_MIN = 128;
const ATLAS_HEADROOM_MAX = 1024;
const ATLAS_HEADROOM_RATIO = 0.25;
// A pack that failed (load error, no room) is retried on demand after this.
const FAILED_RETRY_MS = 60_000;
// Default AE priority of an "override" change (CONST mode 5 × 10).
const DEFAULT_OVERRIDE_PRIORITY = 50;

/* ------------------------------------------------------------------ */
/* State                                                              */
/* ------------------------------------------------------------------ */

let worldConfigId = null;
let booted = false;
let activationStarted = false;
let featureOK = true;
let capacityWarned = false;
let earlyVideoPatchesInstalled = false;
let wrappersInstalled = false;
let rebuildInProgress = false;
let rebuildPromise = Promise.resolve();   // never rejects
let evictDebounce = null;
// {TopRingSamplerShader, setTopAtlas} when the top layer ("two-layer
// token") is supported by this core build, null otherwise
let topLayerClasses = null;
const warnedUnknownPacks = new Set();
const warnedNoWearers = new Set();  // cfgId -> "no wearers yet" logged once

// Metadata registry built from JSONs only (no images needed)
// key = "<cfgId>:<frameName>"
const ringRegistry = [];
const ringRegistryByPack = new Map(); // cfgId -> ringRegistry entries sorted by gridTarget
const sheetFrameIds = new Map();   // cfgId -> Set<prefixed keys>
const sheetScale = new Map();      // cfgId -> visual ring scale (sheet config.scale)
const sheetSources = new Map();    // cfgId -> { imgPath, rects, frameByVariant, config, ... }
const materialized = new Map();    // cfgId -> PIXI.Texture (source image, kept while baked)
const stagedTextures = new Map();  // cfgId -> PIXI.Texture (loaded by pendingSheets, ready for rebuildAtlas)
const failedSheets = new Map();    // cfgId -> failure timestamp
const pendingSheets = new Map();   // cfgId -> Promise<boolean|"deferred">
const variantJobs = new Map();     // cfgId -> Promise (variant top-up bakes)
const sheetSlots = new Map();      // cfgId -> [{key,x,y,w,h}]
const bakedVariantsCache = new Map(); // cfgId -> Set<baseKey> (invalidated on sheetSlots writes)
const lastUsed = new Map();        // cfgId -> Date.now()
const topImageCache = new Map();   // overlay file url -> Promise<PIXI.Texture|null>
const resolvedTopImages = new Map(); // overlay file url -> PIXI.Texture (after load)
const lastPackOf = new WeakMap();  // Token -> pack id it asked for at its last draw
const subjectVideoState = new WeakMap(); // Token -> { src, loadingSrc, texture, owned, generation }
const activeSubjectVideoTokens = new Set(); // live Tokens holding an owned subject video texture
const autoplayBlockedVideos = new WeakSet(); // <video> elements whose direct muted play() was rejected while locked

// Atlas packing state
let atlasCanvas = null;
let atlasCtx = null;
let atlasBaseTexture = null;
let atlasSheet = null;
// Shadow atlas: same dimensions as the main one, overlay frames blitted at
// the same rects as their ring frames, so the top-layer shader can address
// it with the ring's own UVs (core's attribute budget is already full).
// Only created while some planned pack actually has overlays.
let topAtlasCanvas = null;
let topAtlasCtx = null;
let topAtlasBaseTexture = null;
let currentPlanNeedTop = false;        // whether the current plan wanted a shadow atlas
let atlasW = 2048;
let atlasH = 1024;
const pack = { x: 0, y: 0, rowH: 0 };  // shelf cursor of the live atlas
let plannedOrder = [];                 // bake order the current atlas was planned with
let plannedRects = new Map();          // cfgId -> rects planned for the current atlas generation
const scaleAssignments = new Map(); // cfgId -> baked scale, planned at createAtlas
const reportedScales = new Map();   // cfgId -> last logged scale (dedupes budget logs)
const appliedScaleCaps = new Map(); // cfgId -> density cap baked into the current atlas
// Double-buffering: a rebuild bakes into the new atlas without touching live
// renderer state; commitAtlas() installs everything in one synchronous tick
const deferredFrameTextures = new Map(); // frame key -> Texture (new atlas)
const pendingSlots = new Map();          // cfgId -> slots (new atlas)
let retiredAtlas = null;                 // previous { baseTexture, top }, destroyed after commit
let pendingGenerationSwap = false;       // new sheet / shadow atlas wait for commitAtlas
let pendingScaleReport = null;           // { assign, startById } flushed only on commit

/** True only when this module is active and still owns CONFIG.Token.ring. */
function isMegaConfigActive() {
  return booted && CONFIG.Token?.ring?.spritesheet === MEGA_SHEET_KEY;
}

// Active context used by the wrapped getRingDataBySize / configureSize
const moduleContext = { allowed: null, renderPack: null };
function currentAllowed() { return moduleContext.allowed; }
function setAllowed(v) { moduleContext.allowed = v; }

/* ------------------------------------------------------------------ */
/* Settings & registration                                            */
/* ------------------------------------------------------------------ */
/* No module settings: when the per-token ring choices are not wanted,
 * disable the module itself in Manage Modules. */

Hooks.on("initializeDynamicTokenRingConfig", (ringConfig) => {
  try {
    const DynamicRingData = foundry.canvas.placeables.tokens.DynamicRingData;
    topLayerClasses = buildTopLayerClasses();
    ringConfig.addConfig(MEGA_ID, new DynamicRingData({
      id: MEGA_ID,
      label: game.i18n.localize("MRINGS.CombinedConfigLabel"),
      spritesheet: MEGA_SHEET_KEY,
      // Only the shader is swapped: the ringClass stays native because core
      // recreates ring instances only when none exists yet, so a custom
      // class would never reach tokens drawn before activation. The top
      // layer rides TokenRing.prototype patches instead (see installPatches).
      ...(topLayerClasses ? {
        framework: {
          shaderClass: topLayerClasses.TopRingSamplerShader
        }
      } : {})
    }));
    hideInternalConfig();
  } catch (e) {
    topLayerClasses = null;
    console.warn(`${MODULE_ID} | failed to register combined ring config`, e);
  }
});

let labelsWrapperInstalled = false;
function hideInternalConfig() {
  if (labelsWrapperInstalled) return;
  try {
    if (typeof globalThis.libWrapper?.register !== "function") return;
    const proto = foundry.canvas?.placeables?.tokens?.TokenRingConfig?.prototype;
    const desc = proto && Object.getOwnPropertyDescriptor(proto, "configLabels");
    if (!desc?.get) return;
    globalThis.libWrapper.register(
      MODULE_ID,
      "foundry.canvas.placeables.tokens.TokenRingConfig.prototype.configLabels",
      function (wrapped) {
        const labels = wrapped();
        if (!labels || typeof labels !== "object") return labels;
        const { [MEGA_ID]: _hidden, ...rest } = labels;
        return rest;
      },
      "WRAPPER"
    );
    labelsWrapperInstalled = true;
  } catch (e) {
    console.warn(`${MODULE_ID} | failed to hide internal ring config`, e);
  }
}

/** Next ladder step strictly below s, or null when already at the bottom. */
function nextStepBelow(s) {
  for (const v of SCALE_STEPS) if (v < s - 1e-9) return v;
  return null;
}

/** Scale a given pack bakes at. */
function packScale(cfgId) {
  return scaleAssignments.get(cfgId) ?? packStartScale(cfgId);
}

/** Scale a pack starts at before the budget degrades it: purely the density
 * cap, applied exactly (no ladder step — caps like 25%/75% would only lose
 * quality to quantization). There is no quality to preserve in texels the
 * renderer can never sample. */
function packStartScale(cfgId, rects) {
  return packScaleCap(cfgId, rects);
}

/** Slot size for a source frame after applying a bake scale. */
function scaledFrameSize(fr, scale) {
  return {
    w: Math.max(1, Math.round(fr.w * scale)),
    h: Math.max(1, Math.round(fr.h * scale))
  };
}

/* ------------------------------------------------------------------ */
/* Helpers                                                            */
/* ------------------------------------------------------------------ */

/** Changes array of an ActiveEffect (v14: system.changes; v13: changes). */
function effectChanges(effect) {
  const changes = effect?.system?.changes ?? effect?.changes;
  return Array.isArray(changes) ? changes : [];
}

/** Whether an ActiveEffect currently applies (not disabled nor suppressed). */
function effectIsActive(effect) {
  if (!effect) return false;
  if (typeof effect.active === "boolean") return effect.active;
  return !effect.disabled && !effect.isSuppressed && !effect.suppressed;
}

/** Whether an ActiveEffect change key targets the ring flag (directly or via v14's `token.` prefix). */
function isRingEffectKey(key) {
  return key === FLAG_PATH || key === TOKEN_FLAG_PATH;
}

function effectTouchesRing(effect) {
  return effectChanges(effect).some(c => isRingEffectKey(c?.key));
}

/** Ring values are pack ids; anything else (null, migrated non-strings) is coerced. */
function normalizeRingValue(v) {
  if (v === null || v === undefined) return "";
  return String(v).trim();
}

/**
 * Ring override carried by ActiveEffect changes, resolved the way core
 * applies changes: by ascending priority, later effects winning ties.
 * Covers item-transferred effects (Actor#appliedEffects) and both
 * `flags.multiple-rings.ringAppearance` and `token.flags.multiple-rings.ringAppearance`.
 * @returns {string|undefined} pack id, "" for an explicit world default,
 *   undefined when no effect overrides the ring
 */
function effectRingOverride(actor) {
  try {
    if (!actor) return undefined;
    const fx = actor.appliedEffects ?? actor.effects;
    if (!fx) return undefined;
    let out;
    let bestPriority = -Infinity;
    for (const effect of fx) {
      if (!effectIsActive(effect)) continue;
      for (const change of effectChanges(effect)) {
        if (!isRingEffectKey(change?.key)) continue;
        const raw = change.priority;
        let priority = (raw === null || raw === undefined || raw === "") ? DEFAULT_OVERRIDE_PRIORITY : Number(raw);
        if (!Number.isFinite(priority)) priority = DEFAULT_OVERRIDE_PRIORITY;
        if (priority >= bestPriority) {
          bestPriority = priority;
          out = normalizeRingValue(change.value);
        }
      }
    }
    return out;
  } catch {
    return undefined;
  }
}

/** Actor behind a token/prototype document (or the actor itself), avoiding lazy ActorDelta materialization on unlinked tokens. */
function actorOf(doc) {
  if (!doc) return null;
  if (doc.documentName === "Actor") return doc;
  if (doc.documentName === "Token" && !doc.actorLink && doc.isLazyDelta) {
    const deltaSrc = doc._source?.delta;
    const hasDeltaFx = (deltaSrc?.effects?.length > 0) || (deltaSrc?.items?.length > 0);
    if (!hasDeltaFx) return doc.baseActor ?? (doc.actorId ? game.actors?.get(doc.actorId) : null) ?? null;
  }
  return doc.actor
    ?? (doc.parent?.documentName === "Actor" ? doc.parent : null)
    ?? (doc.actorId ? game.actors?.get(doc.actorId) : null)
    ?? null;
}

/**
 * Own ring flag stored directly on `doc` (token or prototype token), ignoring
 * both ActiveEffects (including v14's `token.flags.*` in-memory mutations on
 * `doc.flags`) and the actor's prototype fallback. Used by the config form
 * selector so saving a token never copies the prototype's or effect's ring
 * into the token's own persistent flag.
 * @returns {string|null}
 */
function getOwnRingId(doc) {
  if (!doc) return null;
  const src = doc._source ?? doc;
  const own = foundry.utils.getProperty(src, FLAG_PATH);
  if (own === undefined || own === null) return null;
  return normalizeRingValue(own) || null;
}

/**
 * Own video subject path stored directly on `doc._source` (`.webm` / `.mp4` / etc.).
 * Reads `_source` first (matching `getOwnRingId`) so config forms never persist
 * an ActiveEffect-injected flag into the document's own stored flags.
 */
function getOwnSubjectVideo(doc) {
  if (!doc) return "";
  const src = doc._source ?? doc;
  const raw = foundry.utils.getProperty(src, SUBJECT_VIDEO_FLAG_PATH);
  return typeof raw === "string" ? raw.trim() : "";
}

/** Effective video subject path for rendering / derived data (includes AE overrides). */
function getEffectiveSubjectVideo(doc) {
  if (!doc) return "";
  const raw = foundry.utils.getProperty(doc, SUBJECT_VIDEO_FLAG_PATH)
    ?? foundry.utils.getProperty(doc._source, SUBJECT_VIDEO_FLAG_PATH);
  return typeof raw === "string" ? raw.trim() : "";
}

function hasStoredSubjectVideoFlag(doc) {
  if (!doc) return false;
  const src = doc._source ?? doc;
  const mod = src?.flags?.[MODULE_ID];
  return !!mod && typeof mod === "object" && Object.prototype.hasOwnProperty.call(mod, "subjectVideo");
}

function hasVideoExtension(path) {
  if (!path || typeof path !== "string") return false;
  const clean = path.split(/[?#]/)[0].toLowerCase();
  const ext = clean.includes(".") ? clean.slice(clean.lastIndexOf(".") + 1) : "";
  const exts = globalThis.CONST?.VIDEO_FILE_EXTENSIONS;
  if (exts && typeof exts === "object") return ext in exts;
  return ext === "webm" || ext === "mp4" || ext === "m4v" || ext === "ogv";
}

function isPlainPayloadObj(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/**
 * Locate a property path in a create/update payload across flat, nested, and
 * semi-flat shapes (e.g. `{ prototypeToken: { "ring.subject.texture": ... } }`
 * or `{ ring: { "subject.texture": ... } }`).
 */
function findPayloadPath(obj, segments) {
  if (!isPlainPayloadObj(obj) || !segments.length) return null;
  for (const key of Object.keys(obj)) {
    const parts = key.split(".");
    if (parts.length > segments.length) continue;
    let match = true;
    for (let i = 0; i < parts.length; i++) {
      if (parts[i] !== segments[i]) { match = false; break; }
    }
    if (!match) continue;
    if (parts.length === segments.length) {
      return { container: obj, key, value: obj[key] };
    }
    const found = findPayloadPath(obj[key], segments.slice(parts.length));
    if (found) return found;
  }
  return null;
}

function hasPayloadSubjectVideoControl(obj, prefixSegs) {
  return Boolean(
    findPayloadPath(obj, [...prefixSegs, "flags", MODULE_ID, "subjectVideo"])
    || findPayloadPath(obj, [...prefixSegs, "flags", MODULE_ID, "-=subjectVideo"])
    || findPayloadPath(obj, [...prefixSegs, "flags", `-=${MODULE_ID}`])
    || findPayloadPath(obj, [...prefixSegs, "flags", `==${MODULE_ID}`])
    || findPayloadPath(obj, [...prefixSegs, "-=flags"])
    || findPayloadPath(obj, [...prefixSegs, "==flags"])
  );
}

function writePayloadSubjectVideoFlag(obj, prefixSegs, flagKey, value, preferFlat) {
  // Remove opposite key (`-=subjectVideo` vs `subjectVideo`) if present so mergeObject
  // never sees both a set and a delete for the same flag in a single payload.
  const oppKey = flagKey.startsWith("-=") ? flagKey.slice(2) : `-=${flagKey}`;
  const oppFound = findPayloadPath(obj, [...prefixSegs, "flags", MODULE_ID, oppKey]);
  if (oppFound) delete oppFound.container[oppFound.key];

  // Update in-place if the target key already exists anywhere in the payload.
  const existing = findPayloadPath(obj, [...prefixSegs, "flags", MODULE_ID, flagKey]);
  if (existing) {
    existing.container[existing.key] = value;
    return;
  }

  let target = obj;
  let relPrefix = prefixSegs;
  if (prefixSegs.length === 1) {
    const topFlatFlagsPrefix = `${prefixSegs[0]}.flags.`;
    const hasTopFlatFlags = Object.keys(obj).some(k => k.startsWith(topFlatFlagsPrefix));
    if (!hasTopFlatFlags && isPlainPayloadObj(obj[prefixSegs[0]])) {
      target = obj[prefixSegs[0]];
      relPrefix = [];
    }
  }

  const relPath = [...relPrefix, "flags", MODULE_ID, flagKey].join(".");
  const flatFlagsPrefix = [...relPrefix, "flags"].join(".") + ".";
  const hasFlatFlags = Object.keys(target).some(k => k.startsWith(flatFlagsPrefix));
  const hasNestedFlags = !relPrefix.length && isPlainPayloadObj(target.flags);

  if (hasFlatFlags && !hasNestedFlags) {
    // Never create a nested `flags` object alongside flat `flags.*` keys, because
    // foundry.utils.expandObject overwrites earlier flat keys with the nested object.
    target[relPath] = value;
  } else if (hasNestedFlags) {
    const modFlatPrefix = `${MODULE_ID}.`;
    const hasFlatMod = Object.keys(target.flags).some(k => k.startsWith(modFlatPrefix));
    if (hasFlatMod && !isPlainPayloadObj(target.flags[MODULE_ID])) {
      target.flags[`${MODULE_ID}.${flagKey}`] = value;
    } else {
      foundry.utils.setProperty(target, relPath, value);
    }
  } else if (preferFlat) {
    target[relPath] = value;
  } else {
    foundry.utils.setProperty(target, relPath, value);
  }
}

/**
 * Intercept `ring.subject.texture` in Token/Actor/Scene create & update payloads
 * BEFORE core's DataModel validation runs:
 *  - Video path (.webm/.mp4/...) -> routed to `flags.multiple-rings.subjectVideo`
 *    and `ring.subject.texture` nulled so server IMAGE-only validation passes.
 *  - Static image or empty/null -> removes `flags.multiple-rings.subjectVideo`
 *    (`-=subjectVideo: null`) ONLY when the target document actually had it stored,
 *    avoiding DB pollution on ordinary tokens and avoiding conflicts with `-=multiple-rings`.
 */
function rewriteSubjectVideoInPayload(obj, { prefix = "", doc = null, isCreate = false } = {}) {
  if (!isPlainPayloadObj(obj)) return;
  const prefixSegs = prefix ? prefix.replace(/\.$/, "").split(".") : [];
  const found = findPayloadPath(obj, [...prefixSegs, "ring", "subject", "texture"]);
  if (!found) return;

  const rawVal = found.value;
  const preferFlat = found.key.includes(".");

  if (typeof rawVal === "string" && hasVideoExtension(rawVal)) {
    found.container[found.key] = null;
    if (!findPayloadPath(obj, [...prefixSegs, "flags", `-=${MODULE_ID}`])
      && !findPayloadPath(obj, [...prefixSegs, "flags", `==${MODULE_ID}`])
      && !findPayloadPath(obj, [...prefixSegs, "-=flags"])
      && !findPayloadPath(obj, [...prefixSegs, "==flags"])) {
      writePayloadSubjectVideoFlag(obj, prefixSegs, "subjectVideo", rawVal.trim(), preferFlat);
    }
  } else if (!isCreate && !hasPayloadSubjectVideoControl(obj, prefixSegs)) {
    if (hasStoredSubjectVideoFlag(doc)) {
      writePayloadSubjectVideoFlag(obj, prefixSegs, "-=subjectVideo", null, preferFlat);
    }
  }
}

function rewriteSubjectVideoOperation(documentClass, operation, key) {
  const docName = documentClass?.documentName;
  const list = operation?.[key];
  if (!Array.isArray(list)) return;
  const isCreate = key === "data";
  if (docName === "Token") {
    for (const entry of list) {
      const doc = (!isCreate && entry?._id) ? (operation?.parent?.tokens?.get?.(entry._id) ?? null) : null;
      rewriteSubjectVideoInPayload(entry, { doc, isCreate });
    }
  } else if (docName === "Actor") {
    for (const entry of list) {
      const actor = (!isCreate && entry?._id)
        ? (operation?.parent?.actors?.get?.(entry._id) ?? game.actors?.get?.(entry._id) ?? null)
        : null;
      rewriteSubjectVideoInPayload(entry, { prefix: "prototypeToken", doc: actor?.prototypeToken ?? null, isCreate });
    }
  } else if (docName === "Scene") {
    for (const sceneEntry of list) {
      if (!Array.isArray(sceneEntry?.tokens)) continue;
      const existingScene = (!isCreate && sceneEntry?._id) ? (game.scenes?.get?.(sceneEntry._id) ?? null) : null;
      for (const tok of sceneEntry.tokens) {
        const doc = (!isCreate && tok?._id) ? (existingScene?.tokens?.get?.(tok._id) ?? null) : null;
        rewriteSubjectVideoInPayload(tok, { doc, isCreate: isCreate || !doc });
      }
    }
  }
}

function prunePendingVideo(vid) {
  if (!vid || !game.video?.pending) return;
  try {
    for (const entry of [...game.video.pending]) {
      if (Array.isArray(entry) ? entry[0] === vid : entry === vid) {
        game.video.pending.delete(entry);
      }
    }
  } catch { /* noop */ }
}

function releaseVideoTexture(texture) {
  if (!texture) return;
  let vid = null;
  try {
    const rawSource = texture.baseTexture?.resource?.source;
    vid = game.video?.getVideoSource?.(texture)
      ?? (rawSource?.tagName === "VIDEO" ? rawSource : null);
  } catch { /* noop */ }
  if (vid) {
    prunePendingVideo(vid);
    autoplayBlockedVideos.delete(vid);
  }
  try {
    texture.baseTexture?.destroy?.();
  } catch { /* noop */ }
  if (vid) {
    try { game.video?.stop?.(vid); } catch { /* noop */ }
    try {
      vid.pause();
      vid.removeAttribute("src");
      for (const s of [...(vid.querySelectorAll?.("source") ?? [])]) s.remove();
      vid.load();
    } catch { /* noop */ }
  }
}

/** Find any live preview clone currently borrowing `texture` (owned: false). */
function findPreviewBorrower(texture, excludeToken) {
  if (!texture) return null;
  const lists = [
    canvas.tokens?._configPreview?.children,
    canvas.tokens?.preview?.children
  ];
  for (const list of lists) {
    if (!list) continue;
    for (const c of list) {
      if (!c || c === excludeToken || c.destroyed) continue;
      const cst = subjectVideoState.get(c);
      if (cst && cst.texture === texture) return c;
    }
  }
  return null;
}

function destroySubjectVideo(token) {
  if (!token) return;
  activeSubjectVideoTokens.delete(token);
  const st = subjectVideoState.get(token);
  if (!st) return;
  st.generation = (st.generation ?? 0) + 1;
  st.loadingSrc = null;
  if (st.owned && st.texture) {
    // If an open preview clone is borrowing this texture, transfer ownership to
    // the clone so closing/updating the original token never leaves the preview
    // pointing at a destroyed BaseTexture.
    const borrower = findPreviewBorrower(st.texture, token);
    if (borrower) {
      const bst = subjectVideoState.get(borrower);
      if (bst) {
        bst.owned = true;
        activeSubjectVideoTokens.add(borrower);
      }
    } else {
      releaseVideoTexture(st.texture);
    }
  }
  st.src = null;
  st.texture = null;
  st.owned = false;
}

function destroyAllSubjectVideos() {
  for (const token of [...activeSubjectVideoTokens]) {
    destroySubjectVideo(token);
  }
  activeSubjectVideoTokens.clear();
}

function preloadSceneSubjectVideos() {
  const loadFn = foundry.canvas?.loadTexture ?? globalThis.loadTexture;
  if (typeof loadFn !== "function") return;
  const isGM = Boolean(game.user?.isGM);
  const level = canvas.level;
  const seen = new Set();
  for (const doc of canvas.scene?.tokens ?? []) {
    if (!doc?.ring?.enabled) continue;
    if (level && doc.includedInLevel?.(level) === false) continue;
    if (doc.hidden && !isGM) continue;
    const p = getEffectiveSubjectVideo(doc);
    if (p && hasVideoExtension(p) && !seen.has(p)) {
      seen.add(p);
      Promise.resolve(loadFn(p)).catch(() => { /* handled on token draw */ });
    }
  }
}

function syncRingAfterVideoTexture(ring, token, mesh) {
  if (!ring || !token || token.destroyed || !mesh || mesh.destroyed) return;
  try {
    if (typeof token._refreshMeshSizeAndScale === "function") {
      token._refreshMeshSizeAndScale();
    } else {
      ring.configureSize({ fit: token.document?.texture?.fit ?? "contain" });
    }
    ring.configureVisuals();
  } catch { /* noop */ }
}

function hasPendingVideo(vid) {
  if (!vid || !game.video?.pending) return false;
  for (const entry of game.video.pending) {
    if ((Array.isArray(entry) ? entry[0] : entry) === vid) return true;
  }
  return false;
}

function waitForVideoFrameReady(texture, timeoutMs = 500) {
  const vid = game.video?.getVideoSource?.(texture);
  if (!vid) return Promise.resolve();
  if (vid.readyState >= 2 && !vid.seeking) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    let rvfcId = null;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (rvfcId !== null && typeof vid.cancelVideoFrameCallback === "function") {
        try { vid.cancelVideoFrameCallback(rvfcId); } catch { /* noop */ }
      }
      vid.removeEventListener("seeked", onReady);
      vid.removeEventListener("loadeddata", onReady);
      vid.removeEventListener("canplay", onReady);
      vid.removeEventListener("error", done);
      resolve();
    };
    const onReady = () => {
      if (vid.readyState >= 2 && !vid.seeking) done();
    };
    const timer = setTimeout(done, timeoutMs);
    vid.addEventListener("seeked", onReady);
    vid.addEventListener("loadeddata", onReady);
    vid.addEventListener("canplay", onReady);
    vid.addEventListener("error", done, { once: true });
    if (typeof vid.requestVideoFrameCallback === "function") {
      rvfcId = vid.requestVideoFrameCallback(() => {
        rvfcId = null;
        if (!settled && vid.readyState >= 2 && !vid.seeking) done();
      });
    }
  });
}

function ensureVideoPlaying(token, texture, { randomize = true } = {}) {
  try {
    const vid = game.video?.getVideoSource?.(texture);
    if (!vid) return;
    vid.muted = true;
    vid.loop = true;
    if (!game.video?.locked) autoplayBlockedVideos.delete(vid);
    if (vid.paused) {
      if (game.video?.locked && autoplayBlockedVideos.has(vid) && hasPendingVideo(vid)) return;
      const shouldRandomize = randomize && token?.document?.getFlag?.("core", "randomizeVideo") !== false;
      const didRandomize = shouldRandomize && Number.isFinite(vid.duration) && vid.duration > 0 && vid.currentTime === 0;
      const offset = didRandomize ? Math.random() * vid.duration : vid.currentTime;
      if (didRandomize) {
        vid.currentTime = Math.min(Math.max(offset, 0), vid.duration);
      }
      // Chrome/Electron allow muted autoplay before the first user gesture
      // (`game.video.locked === true`), so try direct `vid.play()` first and
      // fall back to `game.video.play()` (pending queue) only if rejected.
      const p = vid.play?.();
      if (p && typeof p.then === "function") {
        p.then(() => {
          autoplayBlockedVideos.delete(vid);
          prunePendingVideo(vid);
        }, () => {
          if (token?.destroyed || texture?.destroyed || texture?.baseTexture?.destroyed) return;
          if (!vid.currentSrc && !vid.getAttribute("src") && !vid.querySelector?.("source[src]")) return;
          if (game.video?.locked) autoplayBlockedVideos.add(vid);
          if (!hasPendingVideo(vid) && typeof game.video?.play === "function") {
            Promise.resolve(game.video.play(vid, { volume: 0, offset })).catch(() => { /* noop */ });
          }
        });
      } else if (vid.paused && game.video?.locked && !hasPendingVideo(vid) && typeof game.video?.play === "function") {
        autoplayBlockedVideos.add(vid);
        Promise.resolve(game.video.play(vid, { volume: 0, offset })).catch(() => { /* noop */ });
      }
    }
  } catch { /* noop */ }
}

/** True for the ephemeral targetToken created by core's Token##handleTransitionChanges. */
function isTransientTransitionToken(token) {
  if (!token || token.isPreview || token._original) return false;
  if (token.parent) return false;
  const id = token.document?.id;
  if (id && canvas.tokens?.get?.(id) === token) return false;
  return true;
}

/**
 * Safely release an owned subject video when switching back to a static image:
 * if `mesh.texture` is still pointing at the video (because the new static image
 * is not in PIXI cache yet), load the static image first and only destroy the
 * old video texture once `mesh.texture` has been swapped onto the static image.
 */
function releaseSubjectVideoForStatic(ring, token, mesh, { skipSync = false } = {}) {
  const st = subjectVideoState.get(token);
  if (!st || !st.owned || !st.texture || mesh.texture !== st.texture) {
    destroySubjectVideo(token);
    return;
  }
  const doc = token.document;
  const targetSrc = doc?.ring?.subject?.texture || doc?.texture?.src || null;
  const getTexFn = foundry.canvas?.getTexture ?? globalThis.getTexture;
  const cachedStatic = (targetSrc && !hasVideoExtension(targetSrc) && typeof getTexFn === "function")
    ? getTexFn(targetSrc)
    : null;
  if (textureUsable(cachedStatic)) {
    mesh.texture = cachedStatic;
    destroySubjectVideo(token);
    if (!skipSync) syncRingAfterVideoTexture(ring, token, mesh);
    return;
  }
  const loadFn = foundry.canvas?.loadTexture ?? globalThis.loadTexture;
  if (!targetSrc || hasVideoExtension(targetSrc) || typeof loadFn !== "function") {
    if (textureUsable(token.texture) && token.texture !== st.texture) {
      mesh.texture = token.texture;
    }
    destroySubjectVideo(token);
    if (!skipSync) syncRingAfterVideoTexture(ring, token, mesh);
    return;
  }
  if (st.loadingSrc === targetSrc) return;
  const gen = ++st.generation;
  st.loadingSrc = targetSrc;
  Promise.resolve(loadFn(targetSrc)).then((staticTex) => {
    if (st.generation !== gen) return;
    st.loadingSrc = null;
    if (token.destroyed || !token.mesh || token.mesh.destroyed) return;
    if (textureUsable(staticTex)) token.mesh.texture = staticTex;
    destroySubjectVideo(token);
    syncRingAfterVideoTexture(ring, token, token.mesh);
  }).catch(() => {
    if (st.generation !== gen) return;
    st.loadingSrc = null;
    if (token.destroyed) return;
    if (token.mesh && !token.mesh.destroyed && textureUsable(token.texture) && token.texture !== st.texture) {
      token.mesh.texture = token.texture;
    }
    destroySubjectVideo(token);
  });
}

function applySubjectVideo(ring, mesh, { skipSync = false } = {}) {
  const token = ring?.token;
  mesh ??= token?.mesh;
  if (!token || token.destroyed || !mesh || mesh.destroyed || !token.document?.ring?.enabled) {
    destroySubjectVideo(token);
    return;
  }

  const doc = token.document;
  // Do not spin up a hardware video decoder for tokens hidden from non-GM players.
  if (doc.hidden && !game.user?.isGM) {
    releaseSubjectVideoForStatic(ring, token, mesh, { skipSync });
    return;
  }

  const videoPath = getEffectiveSubjectVideo(doc);

  // Case 1: explicit subject video flag (`flags.multiple-rings.subjectVideo`)
  if (videoPath && hasVideoExtension(videoPath)) {
    // Ephemeral transition targetToken: core already loaded targetTexture for a
    // single snapshot frame — never clone a dedicated video decoder for it.
    if (isTransientTransitionToken(token)) {
      const getTexFn = foundry.canvas?.getTexture ?? globalThis.getTexture;
      const cachedVideo = typeof getTexFn === "function" ? getTexFn(videoPath) : null;
      const baseTex = textureUsable(cachedVideo) ? cachedVideo
        : (textureUsable(token.texture) ? token.texture : null);
      if (textureUsable(baseTex) && mesh.texture !== baseTex) {
        mesh.texture = baseTex;
      }
      return;
    }

    let st = subjectVideoState.get(token);
    if (!st) {
      st = { src: null, loadingSrc: null, texture: null, owned: false, generation: 0 };
      subjectVideoState.set(token, st);
    }
    // Fast-path: already bound and playing — avoid redundant mesh/shader reconfiguration
    if (st.src === videoPath && textureUsable(st.texture)) {
      ensureVideoPlaying(token, st.texture);
      if (mesh.texture !== st.texture) {
        mesh.texture = st.texture;
        if (!skipSync) syncRingAfterVideoTexture(ring, token, mesh);
      }
      return;
    }
    // Same video already loading in-flight — don't abort and duplicate cloneTexture
    if (st.loadingSrc === videoPath) return;

    // Preview clone (TokenConfig / drag preview): synchronously reuse the original
    // token's already-playing video texture (owned: false) so opening TokenConfig
    // never flashes the static fallback portrait for even a single frame.
    const origSt = token._original ? subjectVideoState.get(token._original) : null;
    if (origSt && origSt.src === videoPath && textureUsable(origSt.texture)) {
      const prevOwned = st.owned;
      const prevTex = st.texture;
      st.generation = (st.generation ?? 0) + 1;
      st.loadingSrc = null;
      st.src = videoPath;
      st.texture = origSt.texture;
      st.owned = false;
      activeSubjectVideoTokens.delete(token);
      ensureVideoPlaying(token, origSt.texture);
      if (mesh.texture !== origSt.texture) {
        mesh.texture = origSt.texture;
        if (!skipSync) syncRingAfterVideoTexture(ring, token, mesh);
      }
      if (prevOwned && prevTex && prevTex !== origSt.texture) {
        const borrower = findPreviewBorrower(prevTex, token);
        if (borrower) {
          const bst = subjectVideoState.get(borrower);
          if (bst) { bst.owned = true; activeSubjectVideoTokens.add(borrower); }
        } else {
          releaseVideoTexture(prevTex);
        }
      }
      return;
    }

    // Keep any previous video alive until the new one finishes loading so the
    // mesh never flashes a destroyed BaseTexture mid-transition.
    const prevOwned = st.owned;
    const prevTex = st.texture;
    const gen = ++st.generation;
    st.loadingSrc = videoPath;

    // If base video texture is already cached in PIXI, bind it synchronously while
    // cloning so even a freshly placed token never flashes the static portrait.
    const getTexFn = foundry.canvas?.getTexture ?? globalThis.getTexture;
    const cachedBase = typeof getTexFn === "function" ? getTexFn(videoPath) : null;
    if (textureUsable(cachedBase) && mesh.texture !== cachedBase) {
      mesh.texture = cachedBase;
      if (!skipSync) syncRingAfterVideoTexture(ring, token, mesh);
    }

    const loadFn = foundry.canvas?.loadTexture ?? globalThis.loadTexture;
    if (typeof loadFn !== "function") {
      st.loadingSrc = null;
      return;
    }

    Promise.resolve(loadFn(videoPath)).then(async (baseTex) => {
      if (st.generation !== gen) return;
      if (token.destroyed || !token.mesh || token.mesh.destroyed || !token.document?.ring?.enabled
        || (token.document.hidden && !game.user?.isGM)) {
        st.loadingSrc = null;
        return;
      }
      const baseVid = game.video?.getVideoSource?.(baseTex);
      let finalTex = baseTex;
      let owned = false;
      if (baseVid && typeof game.video?.cloneTexture === "function") {
        finalTex = await game.video.cloneTexture(baseVid);
        if (textureUsable(finalTex)) {
          owned = true;
        } else {
          if (finalTex) releaseVideoTexture(finalTex);
          finalTex = baseTex;
        }
      }
      if (st.generation !== gen) {
        if (owned) releaseVideoTexture(finalTex);
        return;
      }
      if (token.destroyed || !token.mesh || token.mesh.destroyed || !token.document?.ring?.enabled
        || (token.document.hidden && !game.user?.isGM)) {
        st.loadingSrc = null;
        if (owned) releaseVideoTexture(finalTex);
        return;
      }
      // Start playback & seek off-screen first, then wait until the decoded frame is ready
      // (readyState >= 2 && !seeking) before swapping mesh.texture so the token never blinks blank.
      ensureVideoPlaying(token, finalTex);
      await waitForVideoFrameReady(finalTex);
      if (st.generation !== gen) {
        if (owned) releaseVideoTexture(finalTex);
        return;
      }
      if (token.destroyed || !token.mesh || token.mesh.destroyed || !token.document?.ring?.enabled
        || (token.document.hidden && !game.user?.isGM)) {
        st.loadingSrc = null;
        if (owned) releaseVideoTexture(finalTex);
        return;
      }
      if (!textureUsable(finalTex)) {
        st.loadingSrc = null;
        if (owned) releaseVideoTexture(finalTex);
        return;
      }
      finalTex.baseTexture?.update?.();
      st.loadingSrc = null;
      st.src = videoPath;
      st.texture = finalTex;
      st.owned = owned;
      if (owned) activeSubjectVideoTokens.add(token);
      else activeSubjectVideoTokens.delete(token);
      token.mesh.texture = finalTex;
      if (prevOwned && prevTex && prevTex !== finalTex) {
        const borrower = findPreviewBorrower(prevTex, token);
        if (borrower) {
          const bst = subjectVideoState.get(borrower);
          if (bst) { bst.owned = true; activeSubjectVideoTokens.add(borrower); }
        } else {
          releaseVideoTexture(prevTex);
        }
      }
      syncRingAfterVideoTexture(ring, token, token.mesh);
    }).catch((err) => {
      if (st.generation === gen) st.loadingSrc = null;
      console.warn(`${MODULE_ID} | failed to load subject video "${videoPath}"`, err);
    });
    return;
  }

  // Case 2: video placed directly in `texture.src` with no explicit OR inferred static subject
  const hasDistinctStatic = Boolean(doc._source?.ring?.subject?.texture)
    || (doc.ring?.subject?.texture && doc.ring.subject.texture !== doc.texture?.src);
  if (token.isVideo && textureUsable(token.texture) && !hasDistinctStatic) {
    if (mesh.texture !== token.texture) {
      mesh.texture = token.texture;
      destroySubjectVideo(token);
      ensureVideoPlaying(token, token.texture, { randomize: false });
      if (!skipSync) syncRingAfterVideoTexture(ring, token, mesh);
    } else {
      destroySubjectVideo(token);
    }
    return;
  }

  // Switching away from a video subject to a static image (or no video at all)
  releaseSubjectVideoForStatic(ring, token, mesh, { skipSync });
}

/**
 * Stored (non-effect) ring choice of a document: its own non-empty flag or,
 * when unset/Default (""), the actor's prototype token choice. Uses `baseActor`
 * when available so reading an unlinked token's fallback never materializes
 * its lazy `ActorDelta`.
 * @returns {string|null}
 */
function storedRingValue(doc) {
  if (!doc) return null;
  const own = getOwnRingId(doc);
  if (own) return own;
  const proto = (doc.baseActor ?? actorOf(doc))?.prototypeToken;
  if (!proto || proto === doc) return null;
  return getOwnRingId(proto);
}

/**
 * Effective ring pack for a document.
 * Resolution order:
 *   1. ActiveEffect change with key `flags.multiple-rings.ringAppearance`
 *      ("" = explicit world default via effect)
 *   2. Token document flag (non-empty)
 *   3. Actor prototype token flag (when the token is on Default)
 *   4. null (= world default)
 */
function getEffectiveRingId(doc) {
  if (!doc) return null;
  const ae = effectRingOverride(actorOf(doc));
  if (ae !== undefined) return ae || null;
  return storedRingValue(doc);
}

/**
 * Ring pack choices for UI selectors.
 * @param {object} [options]
 * @param {boolean} [options.indexedOnly] Only packs the atlas can actually
 *   bake (indexed at preload). DAE wants every registered pack; the token
 *   selector must not offer one the module would silently strand on the
 *   world default.
 */
function getRingChoices({ indexedOnly = false } = {}) {
  const ring = globalThis.CONFIG?.Token?.ring;
  if (!ring) return {};
  const out = {};
  try {
    for (const id of ring.configIDs ?? []) {
      if (id === MEGA_ID) continue;
      if (indexedOnly && !sheetFrameIds.has(id)) continue;
      out[id] = game.i18n.localize(ring.getConfig(id)?.label ?? id);
    }
  } catch { /* noop */ }
  return out;
}

function colorToLE(value, fallback = null) {
  try {
    const ColorClass = foundry.utils.Color ?? globalThis.Color;
    if (value === undefined || value === null || !ColorClass) return fallback;
    const c = ColorClass.from(value);
    return c.valid ? c.littleEndian : fallback;
  } catch {
    return fallback;
  }
}

function getMaxTextureSize() {
  try {
    const r = canvas.app?.renderer;
    if (r?.gl) return r.gl.getParameter(r.gl.MAX_TEXTURE_SIZE) || 4096;
  } catch { /* noop */ }
  return 4096;
}

/** Largest atlas side both the GPU and a 2D canvas can handle. */
function atlasMaxSide() {
  return Math.min(getMaxTextureSize(), CANVAS_MAX_SIDE);
}

function warnCapacityOnce() {
  if (capacityWarned) return;
  capacityWarned = true;
  console.warn(`${MODULE_ID} | atlas capacity reached: some ring packs could not be baked (see packList in MultipleRings.status())`);
}

function markFailed(cfgId) {
  failedSheets.set(cfgId, Date.now());
}

/** Failed and not yet due for a retry. Indexed packs get another chance
 * after FAILED_RETRY_MS (transient load errors, temporary lack of room). */
function isFailed(cfgId) {
  const t = failedSheets.get(cfgId);
  if (t === undefined) return false;
  if (sheetSources.has(cfgId) && Date.now() - t > FAILED_RETRY_MS) {
    failedSheets.delete(cfgId);
    return false;
  }
  return true;
}

function textureUsable(tex) {
  const bt = tex?.baseTexture;
  return !!bt && bt.valid && !bt.destroyed && !!bt.resource?.source;
}

function redrawToken(t) {
  if (!t || t.destroyed) return;
  try {
    const flags = t.renderFlags?.flags;
    if (flags && "refreshMesh" in flags && "refreshRingVisuals" in flags) {
      const patch = { refreshMesh: true, refreshRingVisuals: true };
      if ("refreshShader" in flags) patch.refreshShader = true;
      t.renderFlags.set(patch);
    } else {
      t.renderFlags?.set({ redraw: true });
    }
  } catch { /* noop */ }
}

/** True when two UV arrays have the same length and all finite matching values. */
function uvsMatch(expected, actual) {
  if (!expected || !actual || expected.length !== actual.length) return false;
  for (let i = 0; i < expected.length; i++) {
    if (!Number.isFinite(expected[i]) || !Number.isFinite(actual[i])) return false;
    if (Math.abs(expected[i] - actual[i]) > 1e-4) return false;
  }
  return true;
}

/**
 * Recompute a rendered token's ring UVs and visuals synchronously in the same
 * tick as an atlas/UV swap, then schedule a standard renderFlags refresh.
 * Prevents any intermediate WebGL frame from sampling the new atlas with stale
 * UVs (which makes rings shift or vanish during level/atlas transitions).
 */
function syncTokenRingNow(t) {
  if (!t || t.destroyed) return;
  try {
    if (t.hasDynamicRing && t.ring && t.mesh && !t.mesh.destroyed) {
      const shaderCls = CONFIG.Token?.ring?.shaderClass;
      if (shaderCls && t.mesh.shader?.constructor !== shaderCls) {
        if (typeof t._refreshShader === "function") t._refreshShader();
        else t.mesh.setShaderClass?.(shaderCls);
      }
      // Apply subject video BEFORE mesh sizing so we only compute size/visuals once.
      applySubjectVideo(t.ring, t.mesh, { skipSync: true });
      const meshTex = t.mesh.texture;
      const tex = meshTex ?? t.texture;
      if (tex && tex.width > 0 && tex.height > 0) {
        if (meshTex && meshTex.width > 0 && meshTex.height > 0
          && typeof t._refreshMeshSizeAndScale === "function") {
          t._refreshMeshSizeAndScale();
        } else {
          t.ring.configureSize({ fit: t.document?.texture?.fit ?? "contain" });
        }
        t.ring.configureVisuals();
      }
    }
  } catch { /* noop */ }
  redrawToken(t);
}

/** Re-sync any rendered ring token whose UVs, shader, pack, or overlay bit are stale. */
function syncStaleTokenRings() {
  if (!isMegaConfigActive()) return;
  ensureAtlasActive();
  const TokenRing = foundry.canvas?.placeables?.tokens?.TokenRing;
  const tData = TokenRing?.texturesData;
  if (!tData) return;
  const shaderCls = CONFIG.Token?.ring?.shaderClass;
  for (const t of ringWearers()) {
    if (!t || t.destroyed || !t.hasDynamicRing || !t.ring) continue;
    const ring = t.ring;
    if (shaderCls && t.mesh && !t.mesh.destroyed && t.mesh.shader?.constructor !== shaderCls) {
      syncTokenRingNow(t);
      continue;
    }
    const name = ring.ringName;
    if (!name || !tData[name] || !Number.isFinite(ring.scaleCorrection)) {
      syncTokenRingNow(t);
      continue;
    }
    if (ringShown(t)) {
      const wantPack = effectivePackOf(t);
      if (wantPack && materialized.has(wantPack)) {
        const wantVariants = bakedVariantsOf(wantPack);
        const wantKey = resolveVariantKey(wantPack, tokenRingSize(t));
        if (wantKey && wantVariants.has(wantKey) && tData[wantKey] && name !== wantKey) {
          syncTokenRingNow(t);
          continue;
        }
        if (wantVariants.size && !wantVariants.has(name)) {
          let hasAnyDrawable = false;
          for (const k of wantVariants) { if (tData[k]) { hasAnyDrawable = true; break; } }
          if (hasAnyDrawable) {
            syncTokenRingNow(t);
            continue;
          }
        }
      }
    }
    const sc = ring.scaleCorrection;
    if (!uvsMatch(TokenRing.getTextureUVs(name, sc), ring.ringUVs)) {
      syncTokenRingNow(t);
      continue;
    }
    if (ring.bkgName && tData[ring.bkgName]
      && !uvsMatch(TokenRing.getTextureUVs(ring.bkgName, sc), ring.bkgUVs)) {
      syncTokenRingNow(t);
      continue;
    }
    if (ring.maskName && tData[ring.maskName]
      && !uvsMatch(TokenRing.getTextureUVs(ring.maskName, sc), ring.maskUVs)) {
      syncTokenRingNow(t);
      continue;
    }
    const wantTopBit = Boolean(ring.topName && topLayerClasses && activeTopAtlasBaseTexture());
    if (Boolean(ring.effects & TOP_LAYER_EFFECT) !== wantTopBit) {
      syncTokenRingNow(t);
    }
  }
}

/* ------------------------------------------------------------------ */
/* Preload: fetch JSONs, build metadata registry, size the atlas      */
/* ------------------------------------------------------------------ */

/**
 * Resolve an image path from a spritesheet against the sheet location.
 * Handles relative paths, absolute/protocol URLs, data: and blob: URIs —
 * custom rings (e.g. SETT) may register any of these.
 */
function resolveSheetURL(img, sheetSrc) {
  img = String(img);
  if (/^(data|blob|https?|ftp):/i.test(img) || img.startsWith("/")) return img;
  try {
    return new URL(img, new URL(sheetSrc, location.origin)).href;
  } catch {
    const dir = sheetSrc.slice(0, sheetSrc.lastIndexOf("/") + 1);
    return dir + img;
  }
}

/** Frame dictionary of a sheet JSON. Accepts the PIXI hash format and the
 * TexturePacker array export ([{filename, frame, ...}]). */
function sheetFrames(json) {
  const frames = json?.frames ?? json?.config?.frames;
  if (!frames) return null;
  if (!Array.isArray(frames)) return typeof frames === "object" ? frames : null;
  const out = {};
  for (const f of frames) {
    const name = f?.filename ?? f?.name;
    if (name) out[String(name)] = f;
  }
  return out;
}

function validRect(fr) {
  return fr && [fr.x, fr.y, fr.w, fr.h].every(Number.isFinite) && fr.w > 0 && fr.h > 0;
}

async function fetchSheet(cfgId) {
  const cfg = CONFIG.Token.ring.getConfig(cfgId);
  if (!cfg?.spritesheet) return null;
  try {
    const resp = await fetch(cfg.spritesheet);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return { cfgId, cfg, json: await resp.json() };
  } catch (e) {
    console.warn(`${MODULE_ID} | skipping ring sheet ${cfg.spritesheet}:`, e);
    return null;
  }
}

function indexSheet({ cfgId, cfg, json }) {
  const frames = sheetFrames(json);
  if (!frames) {
    console.warn(`${MODULE_ID} | sheet ${cfg.spritesheet} has no recognizable frames — skipped`);
    return;
  }
  const metaImage = json.meta?.image;
  if (!metaImage) {
    console.warn(`${MODULE_ID} | sheet ${cfg.spritesheet} has no meta.image — skipped`);
    return;
  }

  const rects = [];
  for (const [name, f] of Object.entries(frames)) {
    const fr = f?.frame;
    if (!validRect(fr)) continue;
    rects.push({ key: `${cfgId}:${name}`, data: f, w: fr.w, h: fr.h });
  }
  if (!rects.length) {
    console.warn(`${MODULE_ID} | sheet ${cfg.spritesheet} has no drawable frames — skipped`);
    return;
  }

  // Top-layer companions: `config.overlays` maps a base frame name to an
  // extra frame drawn ABOVE the token subject. The rect points either
  // into the sheet image itself (`frame` only) or into a separate file
  // (`image` + `frame`, resolved relative to the sheet URL). Neither
  // PIXI nor the core ring renderer read that block, so with the module
  // disabled the sheet behaves as a normal ring sheet.
  const topByBase = new Map();
  const overlayDefs = (json.config ?? {}).overlays;
  if (overlayDefs && typeof overlayDefs === "object") {
    for (const [baseName, ov] of Object.entries(overlayDefs)) {
      const fr = ov?.frame;
      if (!validRect(fr)) continue;
      if (!frames[baseName]) {
        console.warn(`${MODULE_ID} | sheet ${cfg.spritesheet}: overlay "${baseName}" has no matching base frame — skipped`);
        continue;
      }
      const key = `${cfgId}:${baseName}-top`;
      rects.push({
        key,
        data: { frame: fr },
        w: fr.w,
        h: fr.h,
        isTop: true,
        imageOverride: ov.image ? resolveSheetURL(ov.image, cfg.spritesheet) : null
      });
      topByBase.set(baseName, key);
    }
  }

  rects.sort((a, b) => b.h - a.h);

  // Group frames into size variants: a base frame plus its optional
  // -bkg/-msk/-top companions targets one token grid size, and a placed
  // token resolves exactly one variant via getRingDataBySize. Only the
  // variants in actual use get baked (see bakeRects).
  const variantTargets = new Map();
  for (const r of rects) {
    if (r.isTop || r.key.endsWith("-bkg") || r.key.endsWith("-msk")) continue;
    variantTargets.set(r.key, r.data.gridTarget ?? 1);
  }
  for (const r of rects) {
    r.variant = variantBaseKey(r.key);
    r.gridTarget = variantTargets.get(r.variant) ?? 1;
  }

  const frameByVariant = new Map();
  for (const r of rects) {
    if (r.isTop) continue;
    const prev = frameByVariant.get(r.variant) ?? 0;
    frameByVariant.set(r.variant, Math.max(prev, r.data.frame.w, r.data.frame.h));
  }

  // Remember raw locations; image URL is resolved lazily per pack
  const src = {
    imgPath: null,
    rects,
    frameByVariant,
    variantCount: variantTargets.size,
    config: json.config ?? {},
    sheetSrc: cfg.spritesheet,
    metaImage
  };
  sheetSources.set(cfgId, src);

  // Metadata registry with PER-SHEET default colors baked per frame
  const defBand = src.config.defaultColorBand
    ?? { startRadius: 0.59, endRadius: 0.7225 };
  const defRC = colorToLE(src.config.defaultRingColor);
  const defBC = colorToLE(src.config.defaultBackgroundColor);
  const DEFAULT_RING_THICKNESS = 0.1269848;
  const DEFAULT_SUBJECT_THICKNESS = 0.6666666;

  sheetFrameIds.set(cfgId, new Set(rects.map(r => r.key)));

  // Ring scale: `config.scale` from the sheet JSON magnifies the ring art
  // relative to the token (subject unchanged). Core ignores the field; the
  // configureSize patch feeds it in as scaleMultiplier (1/scale).
  const cfgScale = Number(src.config.scale);
  if (Number.isFinite(cfgScale) && cfgScale > 0) {
    sheetScale.set(cfgId, Math.min(10, Math.max(0.1, cfgScale)));
  }

  const packEntries = [];
  for (const r of rects) {
    if (r.isTop || r.key.endsWith("-bkg") || r.key.endsWith("-msk")) continue;
    const fm = r.data;
    const rc = colorToLE(fm.ringColor, defRC);
    const bc = colorToLE(fm.backgroundColor, defBC);
    const ringThickness = fm.ringThickness ?? DEFAULT_RING_THICKNESS;
    const topName = topByBase.get(r.key.slice(cfgId.length + 1));
    const regEntry = {
      ringName: r.key,
      bkgName: `${r.key}-bkg`,
      maskName: `${r.key}-msk`,
      colorBand: foundry.utils.deepClone(fm.colorBand ?? defBand),
      gridTarget: fm.gridTarget ?? 1,
      defaultRingColorLittleEndian: rc,
      defaultBackgroundColorLittleEndian: bc,
      subjectScaleAdjustment: 1 / (ringThickness + DEFAULT_SUBJECT_THICKNESS),
      ...(topName ? { topName } : {})
    };
    ringRegistry.push(regEntry);
    packEntries.push(regEntry);
  }
  packEntries.sort((a, b) => a.gridTarget - b.gridTarget);
  ringRegistryByPack.set(cfgId, packEntries);
}

async function preloadRegistries() {
  ringRegistry.length = 0;
  ringRegistryByPack.clear();
  sheetFrameIds.clear();
  sheetScale.clear();
  sheetSources.clear();

  const ring = CONFIG.Token.ring;
  const ids = (ring.configIDs ?? []).filter(id => id !== MEGA_ID);
  if (!ids.length) return false;

  // Fetch all sheet JSONs in parallel, index them in registration order
  const sheets = await Promise.all(ids.map(fetchSheet));
  for (const entry of sheets) {
    if (!entry) continue;
    try {
      indexSheet(entry);
    } catch (e) {
      console.warn(`${MODULE_ID} | skipping ring sheet ${entry.cfg.spritesheet}:`, e);
    }
  }

  ringRegistry.sort((a, b) => a.gridTarget - b.gridTarget);

  // Resolve which config the world actually uses.
  // NOTE: do NOT use CONFIG.Token.ring.id here — module-registered packs
  // (e.g. SETT) build DynamicRingData without an `id` field, so cfg.id is ""
  // even though the config map key is a real id. The world SETTING stores
  // the map key directly, which is exactly what we need. The setting has
  // requiresReload, so it never changes under a running session.
  let worldSetting = null;
  try { worldSetting = game.settings.get("core", "dynamicTokenRing") ?? null; } catch { /* noop */ }
  worldConfigId ??= worldSetting;
  const worldIndexed = sheetFrameIds.has(worldConfigId);
  console.log(`${MODULE_ID} | world ring setting "${worldConfigId}" ${worldIndexed ? "indexed" : "NOT indexed"}; ` +
    `indexed packs: ${[...sheetFrameIds.keys()].join(", ") || "(none)"}`);

  console.log(`${MODULE_ID} | indexed ${sheetSources.size} ring sheets, ${ringRegistry.length} rings`);
  return sheetSources.size > 0 && worldConfigId != null;
}

/** Packs the budget actually plans for: the world default plus everything in use on the current scene (all levels). */
function planningSet(exclude = null) {
  const set = new Set();
  for (const id of materialized.keys()) {
    if (!exclude?.has(id)) set.add(id);
  }
  for (const id of pendingSheets.keys()) set.add(id);
  for (const t of sceneRingWearers()) {
    if (!ringShown(t)) continue;
    const id = effectivePackOf(t);
    if (id && !isFailed(id)) set.add(id);
  }
  if (worldConfigId) set.add(worldConfigId);
  return [...set].filter(id => sheetSources.has(id));
}

/**
 * Deterministic bake order shared by the planner and the rebuild, so the
 * simulated layout is exactly the one that gets baked: world default first,
 * then baked packs by recency, then packs still waiting for their first bake
 * (they are appended after the rebuild).
 */
function bakeOrder(ids) {
  const mru = (a, b) => (lastUsed.get(b) ?? 0) - (lastUsed.get(a) ?? 0);
  const rest = ids.filter(id => id !== worldConfigId);
  return [
    ...(ids.includes(worldConfigId) ? [worldConfigId] : []),
    ...rest.filter(id => materialized.has(id)).sort(mru),
    ...rest.filter(id => !materialized.has(id)).sort(mru)
  ];
}

/* ------------------------------------------------------------------ */
/* Size variants                                                      */
/* ------------------------------------------------------------------ */

/** Strip a frame key's -bkg/-msk/-top companion suffix (base variant key). */
function variantBaseKey(key) {
  return key.replace(/-(bkg|msk|top)$/, "");
}

/** Size variants (base frame keys) of a pack that are currently baked (cached). */
function bakedVariantsOf(cfgId) {
  let set = bakedVariantsCache.get(cfgId);
  if (set) return set;
  set = new Set();
  for (const s of sheetSlots.get(cfgId) ?? []) set.add(variantBaseKey(s.key));
  bakedVariantsCache.set(cfgId, set);
  return set;
}

/** Resolve TokenDocument from either a Token placeable or a TokenDocument without touching TokenDocument#document (midi-qol 14.6.9+ deprecation). */
function tokenDocOf(token) {
  if (!token) return null;
  if (token.documentName === "Token") return token;
  return token.document ?? token;
}

/** Token size exactly as the core computes it for getRingDataBySize. */
function tokenRingSize(token) {
  const doc = tokenDocOf(token);
  const w = Number(doc?.width), h = Number(doc?.height);
  return Math.min(Number.isFinite(w) ? w : 1, Number.isFinite(h) ? h : 1);
}

/**
 * Target (post-animation) token size read from `doc._source`. During a resize
 * animation core interpolates `doc.width` / `doc.height` every frame for 1000ms
 * while `doc._source` already holds the destination dimensions; sizing and
 * eviction against `_source` avoids per-frame density-cap rebuilds and keeps
 * mid-animation eviction from dropping or retaining the wrong size variant.
 */
function tokenTargetRingSize(token) {
  const doc = tokenDocOf(token);
  const src = doc?._source;
  const sw = Number(src?.width), sh = Number(src?.height);
  if (Number.isFinite(sw) && Number.isFinite(sh)) return Math.min(sw, sh);
  return tokenRingSize(token);
}

/**
 * Variant (base frame key) a token size resolves to within a pack. Mirrors
 * the wrapped getRingDataBySize pick over the pack's full frame list, so the
 * baked set always covers exactly what placed tokens would resolve to.
 */
function resolveVariantKey(cfgId, size) {
  const entries = ringRegistryByPack.get(cfgId);
  if (!entries?.length) return null;
  let best = null, bestDist = Infinity;
  for (const r of entries) {
    const d = Math.abs(r.gridTarget - size);
    if (d < bestDist) { bestDist = d; best = r; }
  }
  return best?.ringName ?? null;
}

/** Pack a placed token renders with: its explicit choice or the world default. */
function effectivePackOf(token) {
  return getEffectiveRingId(tokenDocOf(token)) || worldConfigId;
}

function ringShown(token) {
  const doc = tokenDocOf(token);
  return doc?.ring?.enabled === true;
}

/** True for a live Token preview object inside `canvas.tokens.preview`. */
function isTokenPreviewObject(c) {
  return !!c && !c.destroyed && c.document?.documentName === "Token";
}

/**
 * Everything currently rendered on the canvas that displays (or previews) a
 * ring: placed tokens on the viewed level(s) plus open config/drag previews.
 */
function ringWearers() {
  const out = [];
  for (const t of canvas.tokens?.placeables ?? []) {
    if (t && !t.destroyed) out.push(t);
  }
  for (const c of canvas.tokens?._configPreview?.children ?? []) {
    if (c && !c.destroyed && c._previewType === "config") out.push(c);
  }
  for (const c of canvas.tokens?.preview?.children ?? []) {
    if (isTokenPreviewObject(c)) out.push(c);
  }
  return out;
}

/**
 * Every token/preview belonging to the current scene across ALL levels (plus
 * open previews). Used for atlas planning, variant sizing, density caps, and
 * eviction so switching between levels of the same scene never evicts and
 * rebuilds the atlas on every floor transition.
 */
function sceneRingWearers() {
  const out = [];
  const seenIds = new Set();
  for (const t of canvas.tokens?.placeables ?? []) {
    if (!t || t.destroyed) continue;
    out.push(t);
    const id = tokenDocOf(t)?.id;
    if (id) seenIds.add(id);
  }
  for (const doc of canvas.scene?.tokens ?? []) {
    if (!doc?.id || seenIds.has(doc.id)) continue;
    out.push(doc);
  }
  for (const c of canvas.tokens?._configPreview?.children ?? []) {
    if (c && !c.destroyed && c._previewType === "config") out.push(c);
  }
  for (const c of canvas.tokens?.preview?.children ?? []) {
    if (isTokenPreviewObject(c)) out.push(c);
  }
  return out;
}

/** True while any token on the current scene (any level) or open preview renders the given pack. */
function packHasWearers(cfgId, wearers = sceneRingWearers()) {
  for (const t of wearers) {
    if (ringShown(t) && effectivePackOf(t) === cfgId) return true;
  }
  return false;
}

/** Base keys of the size variants tokens on the current scene actually use in a pack. */
function neededVariants(cfgId, wearers = sceneRingWearers()) {
  const set = new Set();
  for (const t of wearers) {
    if (!ringShown(t)) continue; // core renders no ring
    if (effectivePackOf(t) !== cfgId) continue;
    const cur = tokenRingSize(t);
    const target = tokenTargetRingSize(t);
    const curKey = resolveVariantKey(cfgId, cur);
    const targetKey = resolveVariantKey(cfgId, target);
    if (curKey) set.add(curKey);
    if (targetKey) set.add(targetKey);
    // While a resize animation is in flight, keep any intermediate size
    // variants between the current and target sizes so mid-animation frames
    // never fall back to a distant size.
    if (Math.abs(cur - target) > 1e-4) {
      const lo = Math.min(cur, target), hi = Math.max(cur, target);
      for (const r of ringRegistryByPack.get(cfgId) ?? []) {
        if (r.gridTarget >= lo && r.gridTarget <= hi) {
          set.add(r.ringName);
        }
      }
    }
  }
  return set;
}

/** True when a baked pack holds size variants no current wearer needs anymore. */
function hasUnusedVariants(cfgId, wearers = sceneRingWearers()) {
  const baked = bakedVariantsOf(cfgId);
  if (!baked.size) return false;
  const needed = neededVariants(cfgId, wearers);
  if (cfgId === worldConfigId) {
    const key = resolveVariantKey(cfgId, 1);
    if (key) needed.add(key);
  }
  for (const k of baked) {
    if (!needed.has(k)) return true;
  }
  return false;
}

/**
 * Upper bound on a pack's bake scale derived from actual need rather than
 * frame authoring. Each wearer resolves to a specific size variant in the
 * pack; ~RING_PX_PER_CELL per grid cell of that wearer against the frame size
 * of the variant it resolves to is full parity with well-authored packs.
 * Denser source frames (e.g. single-variant 2048px sheets worn by 1×1 tokens,
 * or core's 2048px gargantuan variant worn only by 3×3 Huge tokens) are
 * capped instead of burning atlas memory on texels the shader can never show,
 * while 1×1 tokens on multi-variant packs keep their 512px medium frames at
 * 100% even when a 3×3 token shares the pack.
 */
/** O(1) density-cap requirement for a single token against a pack's baked frames. */
function tokenScaleCap(cfgId, token) {
  const frameByVariant = sheetSources.get(cfgId)?.frameByVariant;
  if (!frameByVariant?.size) return 1;
  const visualScale = Math.max(1, sheetScale.get(cfgId) ?? 1);
  const pxPerCell = RING_PX_PER_CELL * visualScale;
  let maxCap = 0;
  const considerSize = size => {
    const vKey = resolveVariantKey(cfgId, size);
    const frameSide = vKey ? frameByVariant.get(vKey) : 0;
    if (frameSide > 0) maxCap = Math.max(maxCap, (pxPerCell * size) / frameSide);
  };
  considerSize(tokenRingSize(token));
  considerSize(tokenTargetRingSize(token));
  if (cfgId === worldConfigId || maxCap === 0) considerSize(1);
  return maxCap > 0 ? Math.min(1, maxCap) : 1;
}

function packScaleCap(cfgId, rects = bakeRects(cfgId), wearers = sceneRingWearers()) {
  if (!rects.length) return 1;
  let frameByVariant = sheetSources.get(cfgId)?.frameByVariant;
  if (!frameByVariant) {
    const allRects = sheetSources.get(cfgId)?.rects ?? rects;
    frameByVariant = new Map();
    for (const r of allRects) {
      if (r.isTop) continue;
      const prev = frameByVariant.get(r.variant) ?? 0;
      frameByVariant.set(r.variant, Math.max(prev, r.data.frame.w, r.data.frame.h));
    }
  }
  const visualScale = Math.max(1, sheetScale.get(cfgId) ?? 1);
  const pxPerCell = RING_PX_PER_CELL * visualScale;
  let maxCap = 0;
  const considerSize = size => {
    const vKey = resolveVariantKey(cfgId, size);
    const frameSide = vKey ? frameByVariant.get(vKey) : 0;
    if (frameSide > 0) maxCap = Math.max(maxCap, (pxPerCell * size) / frameSide);
  };
  for (const t of wearers) {
    if (!ringShown(t) || effectivePackOf(t) !== cfgId) continue;
    considerSize(tokenRingSize(t));
    considerSize(tokenTargetRingSize(t));
  }
  if (cfgId === worldConfigId || maxCap === 0) considerSize(1);
  if (maxCap === 0) {
    let maxFrame = 0;
    for (const r of rects) maxFrame = Math.max(maxFrame, r.data.frame.w, r.data.frame.h);
    return maxFrame ? Math.min(1, pxPerCell / maxFrame) : 1;
  }
  return Math.min(1, maxCap);
}

/**
 * Source rects to bake for a pack: only the size variants placed tokens
 * resolve to, each with its -bkg/-msk/-top companions. Empty when unused —
 * a pack sheet with 5 size variants then costs 1 instead of 5.
 * Exception: the world pack always keeps its medium variant. It is the
 * fallback every token draws with while its own pack bakes (or after its
 * pack failed); without it such a token would pick an arbitrary pack.
 */
function bakeRects(cfgId) {
  const src = sheetSources.get(cfgId);
  if (!src) return [];
  const needed = neededVariants(cfgId);
  if (cfgId === worldConfigId) {
    const key = resolveVariantKey(cfgId, 1);
    if (key) needed.add(key);
  }
  if (!needed.size) return [];
  return src.rects.filter(r => needed.has(r.variant));
}

/** Frames that live in the main atlas (overlays go to the shadow atlas only). */
function mainRects(rects) {
  return rects.filter(r => !r.isTop);
}

function hasOverlayRects(rects) {
  return rects.some(r => r.isTop);
}

/**
 * Shelf packer step shared by the planner, the fit check and the baker.
 * Mutates the cursor `st` and returns the slot origin; the caller checks
 * the slot against the atlas bounds.
 */
function shelfPlace(st, w, h, width) {
  const fw = w + SLOT_PAD, fh = h + SLOT_PAD;
  if (st.x > 0 && st.x + fw > width) { st.x = 0; st.y += st.rowH; st.rowH = 0; }
  const pos = { x: st.x, y: st.y };
  st.x += fw;
  st.rowH = Math.max(st.rowH, fh);
  return pos;
}

/** Packed height of the given packs, each at its own scale (Infinity when a
 * frame is wider than the atlas). */
function simulateHeight(width, packIds, scaleOf, rectsById) {
  const st = { x: 0, y: 0, rowH: 0 };
  for (const cfgId of packIds) {
    const s = scaleOf(cfgId) ?? 1;
    for (const r of mainRects(rectsById.get(cfgId) ?? [])) {
      const { w, h } = scaledFrameSize(r.data.frame, s);
      if (w > width) return Infinity;
      shelfPlace(st, w, h, width);
    }
  }
  return st.y + st.rowH;
}

/**
 * Assign every pack its starting scale (the density cap — fully automatic),
 * then step the least important packs down the ladder until the full layout
 * fits the size limit. The atlas width is a choice too: a layout that fits
 * at the full width always beats degrading packs.
 */
function planScales(maxSide, { exclude = null } = {}) {
  const ids = bakeOrder(planningSet(exclude));
  // Only the size variants placed tokens actually use count against the budget
  const rectsById = new Map(ids.map(id => [id, bakeRects(id)]));
  const startById = new Map(ids.map(id => [id, packStartScale(id, rectsById.get(id))]));

  // Packs degrade by staleness. The world pack has no special priority —
  // it degrades like any other pack, down to its floor (never above its
  // density cap, so a 2048px single-variant world pack still gets capped).
  const byOldestUse = (a, b) => (lastUsed.get(a) ?? 0) - (lastUsed.get(b) ?? 0);
  const degradeOrder = [...ids].sort(byOldestUse);
  const scaleFloor = id => (id === worldConfigId ? Math.min(startById.get(id) ?? 1, WORLD_MIN_SCALE) : 0);

  /** Round-robin degradation at a fixed width until the layout fits. */
  const planAtWidth = width => {
    const assign = new Map();
    for (const id of ids) {
      assign.set(id, startById.get(id) ?? 1);
    }
    let needed = simulateHeight(width, ids, id => assign.get(id), rectsById);
    let guard = degradeOrder.length * SCALE_STEPS.length + 2;
    while (needed > maxSide && guard-- > 0) {
      // Degrade round-robin: each pass steps every eligible pack down one
      // rung, so quality stays even across rings instead of sinking single
      // packs to the bottom. Priority only decides who yields first.
      let progressed = false;
      for (const id of degradeOrder) {
        const next = nextStepBelow(assign.get(id));
        if (next === null || next < scaleFloor(id) - 1e-9) continue;
        assign.set(id, next);
        progressed = true;
        needed = simulateHeight(width, ids, innerId => assign.get(innerId), rectsById);
        if (needed <= maxSide) break;
      }
      if (!progressed) break; // everyone is at their floor / bottom rung
    }
    return { width, assign, needed, minScale: Math.min(...assign.values(), 1) };
  };

  // Evaluate candidate widths: a layout that fits beats one that doesn't,
  // then the one preserving quality best; the narrower atlas wins ties
  // (less VRAM). Scaling changes are reported once per pack for the winning plan.
  const candidates = [...new Set([Math.min(2048, maxSide), maxSide])].map(planAtWidth);
  const fits = c => c.needed <= maxSide;
  const best = candidates.reduce((a, b) => {
    if (fits(a) !== fits(b)) return fits(b) ? b : a;
    return b.minScale > a.minScale + 1e-9 ? b : a;
  });
  const needTop = !!topLayerClasses && ids.some(id => hasOverlayRects(rectsById.get(id) ?? []));
  return { assign: best.assign, width: best.width, needed: best.needed, order: ids, needTop, rectsById, startById };
}

/** Commit planned scale-change log entries once an atlas generation activates. */
function flushReportedScales(report) {
  if (!report) return;
  for (const [id, to] of report.assign) {
    const start = report.startById.get(id) ?? 1;
    const prev = reportedScales.get(id) ?? start;
    reportScaleChange(id, start, prev, to);
  }
}

/** Log scale changes once per actual change; report restorations back to start. */
function reportScaleChange(cfgId, start, from, to) {
  if (to >= start - 1e-9) {
    if (reportedScales.has(cfgId)) {
      console.log(`${MODULE_ID} | bake budget: "${cfgId}" restored to ${(100 * to).toFixed(0)}%`);
      reportedScales.delete(cfgId);
    }
    return;
  }
  if (Math.abs((reportedScales.get(cfgId) ?? -1) - to) <= 1e-9) return;
  reportedScales.set(cfgId, to);
  console.warn(`${MODULE_ID} | bake budget: "${cfgId}" degraded ${(100 * from).toFixed(0)}% -> ${(100 * to).toFixed(0)}% to fit the atlas`);
}

function newCanvas(w, h) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d");
  if (!ctx || c.width !== w || c.height !== h) throw new Error(`cannot create a ${w}x${h} canvas`);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  return { canvas: c, ctx };
}

function atlasTextureOptions() {
  const mipmap = canvas?.performance?.mipmap === "ON" ? PIXI.MIPMAP_MODES.ON : PIXI.MIPMAP_MODES.OFF;
  return { mipmap };
}

/**
 * Plan a new atlas generation and create its (empty) canvases. Live
 * renderer state is untouched: the generation is installed by commitAtlas()
 * once rebuildAtlas() has baked it — except for the very first generation,
 * which has nothing to replace.
 * Must be followed synchronously by rebuildAtlas() (see rebuildWithNewPlan).
 */
function createAtlas({ exclude = null } = {}) {
  const maxSide = atlasMaxSide();
  const plan = planScales(maxSide, { exclude });
  const width = plan.width;
  const needed = Number.isFinite(plan.needed) ? Math.max(1, Math.ceil(plan.needed)) : maxSide;
  const headroom = Math.min(ATLAS_HEADROOM_MAX,
    Math.max(ATLAS_HEADROOM_MIN, Math.ceil(needed * ATLAS_HEADROOM_RATIO)));
  const height = Math.min(maxSide, needed + headroom);

  // Create everything first: a failure must not leave half-swapped state
  const main = newCanvas(width, height);
  let top = null;
  if (plan.needTop) {
    try { top = newCanvas(width, height); } catch (e) {
      console.warn(`${MODULE_ID} | shadow atlas unavailable — overlays skipped`, e);
    }
  }

  // Retire the previous generation: it stays fully renderable while the new
  // atlas bakes, and commitAtlas() destroys it after tokens have redrawn.
  // Before activation (`!booted`), any prior atlas is an uncommitted leftover
  // from a failed activation attempt and must be replaced directly instead of
  // entering `pendingGenerationSwap`.
  if (retiredAtlas) {
    destroyRetiredTextures(retiredAtlas, { immediate: true });
    retiredAtlas = null;
  }
  const firstGeneration = !booted || !atlasBaseTexture;
  const priorUnbooted = firstGeneration && (atlasBaseTexture || topAtlasBaseTexture)
    ? { sheet: atlasSheet, baseTexture: atlasBaseTexture, top: topAtlasBaseTexture }
    : null;
  retiredAtlas = firstGeneration ? null : {
    canvas: atlasCanvas,
    ctx: atlasCtx,
    baseTexture: atlasBaseTexture,
    sheet: atlasSheet,
    topCanvas: topAtlasCanvas,
    topCtx: topAtlasCtx,
    top: topAtlasBaseTexture,
    pack: { ...pack },
    scaleAssignments: new Map(scaleAssignments),
    appliedScaleCaps: new Map(appliedScaleCaps),
    plannedOrder: [...plannedOrder],
    plannedRects: new Map(plannedRects),
    currentPlanNeedTop
  };

  scaleAssignments.clear();
  for (const [id, s] of plan.assign) scaleAssignments.set(id, s);
  appliedScaleCaps.clear();
  for (const [id, s] of plan.startById) appliedScaleCaps.set(id, s);
  plannedOrder = plan.order;
  plannedRects = plan.rectsById;
  atlasW = width;
  atlasH = height;
  const scales = [...scaleAssignments].map(([id, s]) => `${id} ${(100 * s).toFixed(0)}%`).join(", ");
  console.log(`${MODULE_ID} | bake budget (auto), atlas ${atlasW}x${atlasH}${top ? " (+overlay atlas)" : ""}, ` +
    `size limit ${maxSide}; scales: ${scales}`);

  atlasCanvas = main.canvas;
  atlasCtx = main.ctx;
  atlasBaseTexture = PIXI.BaseTexture.from(atlasCanvas, atlasTextureOptions());
  atlasSheet = new PIXI.Spritesheet(atlasBaseTexture, {
    frames: {},
    meta: { scale: "1" }
  });
  topAtlasCanvas = top?.canvas ?? null;
  topAtlasCtx = top?.ctx ?? null;
  topAtlasBaseTexture = top ? PIXI.BaseTexture.from(topAtlasCanvas, atlasTextureOptions()) : null;
  currentPlanNeedTop = !!plan.needTop;
  pack.x = 0; pack.y = 0; pack.rowH = 0;

  const scaleReport = { assign: new Map(plan.assign), startById: new Map(plan.startById) };
  if (firstGeneration) {
    pendingScaleReport = null;
    installGeneration();
    flushReportedScales(scaleReport);
    if (priorUnbooted) destroyRetiredTextures(priorUnbooted, { immediate: true });
  } else {
    pendingScaleReport = scaleReport;
    pendingGenerationSwap = true;
  }
}

let megaPromiseEntry = null;
let megaPromiseSheet = null;

/** Currently renderer-facing atlas objects (stay on retiredAtlas while a rebuild is baking). */
function activeAtlasSheet() {
  return pendingGenerationSwap ? (retiredAtlas?.sheet ?? atlasSheet) : atlasSheet;
}
function activeAtlasBaseTexture() {
  return pendingGenerationSwap ? (retiredAtlas?.baseTexture ?? atlasBaseTexture) : atlasBaseTexture;
}
function activeTopAtlasBaseTexture() {
  const top = pendingGenerationSwap ? (retiredAtlas?.top ?? null) : topAtlasBaseTexture;
  return (top && !top.destroyed && top.valid !== false) ? top : null;
}

/**
 * Safely destroy a retired generation's base textures once nothing references
 * them. Delays while `canvas.loading` is true so an in-flight scene/level
 * texture load cannot observe a destroyed spritesheet before createAssetsUVs().
 * Also repairs `PIXI.Assets.cache` and retries if an in-flight `Assets.load()`
 * overwrote any `megaSheetKeys()` entry back to the retired generation.
 */
function destroyRetiredTextures(old, { immediate = false, retries = 15, delay = 2000 } = {}) {
  if (!old) return;
  const run = () => {
    if (!immediate && canvas?.loading && retries > 0) {
      destroyRetiredTextures(old, { immediate: false, retries: retries - 1, delay });
      return;
    }
    const liveRingBT = foundry.canvas?.placeables?.tokens?.TokenRing?.baseTexture;
    const activeBT = activeAtlasBaseTexture();
    const activeTop = activeTopAtlasBaseTexture();
    let referencedByCache = !!(old.sheet && megaPromiseSheet === old.sheet);
    if (!referencedByCache) {
      for (const key of megaSheetKeys()) {
        if (!PIXI.Assets.cache.has(key)) continue;
        const entry = PIXI.Assets.cache.get(key);
        if (!entry) continue;
        if ((old.sheet && entry === old.sheet)
          || (old.baseTexture && (entry === old.baseTexture || entry.baseTexture === old.baseTexture))) {
          referencedByCache = true;
          break;
        }
      }
    }
    const baseStillActive = !!old.baseTexture
      && (old.baseTexture === atlasBaseTexture || old.baseTexture === activeBT);
    const referencedByRing = !!old.baseTexture && old.baseTexture === liveRingBT;
    if (baseStillActive || referencedByRing || referencedByCache) {
      // Keep both baseTexture and top alive while the retired generation is
      // still referenced; if an in-flight Assets.load() raced commitAtlas()
      // and put the old sheet back into cache (or TokenRing still points at
      // it), repair cache/UVs and schedule a retry.
      if (!baseStillActive && retries > 0) {
        if (referencedByRing && !canvas?.loading) {
          ensureAtlasActive({ rebuildUVs: true });
          const nextRingBT = foundry.canvas?.placeables?.tokens?.TokenRing?.baseTexture;
          if (nextRingBT && nextRingBT !== old.baseTexture) refreshAllRingTokens();
        } else {
          ensureAtlasActive({ rebuildUVs: false });
        }
        destroyRetiredTextures(old, { immediate: false, retries: retries - 1, delay });
      }
      return;
    }
    try {
      if (old.baseTexture && !old.baseTexture.destroyed) {
        old.baseTexture.destroy();
      }
    } catch { /* noop */ }
    try {
      if (old.top
        && !old.top.destroyed
        && old.top !== topAtlasBaseTexture
        && old.top !== activeTop) {
        old.top.destroy();
      }
    } catch { /* noop */ }
  };
  if (immediate) run();
  else setTimeout(run, delay);
}

/** All cache/loader keys PIXI.Assets may look up for MEGA_SHEET_KEY. */
function megaSheetKeys() {
  const keys = new Set([MEGA_SHEET_KEY]);
  const add = v => { if (typeof v === "string" && v) keys.add(v); };
  let resolved = null;
  try {
    resolved = PIXI.Assets.resolver?.resolveUrl?.(MEGA_SHEET_KEY) ?? null;
    add(resolved);
  } catch { /* noop */ }
  // PIXI.Assets.loader#load indexes promiseCache by PIXI.utils.path.toAbsolute(src)
  // (joining against document.baseURI, e.g. ".../game/multiple-rings-combined.json",
  // which differs from `new URL(..., location.href)` on extensionless `/game` routes).
  try {
    const toAbs = PIXI.utils?.path?.toAbsolute;
    if (typeof toAbs === "function") {
      add(toAbs.call(PIXI.utils.path, MEGA_SHEET_KEY));
      if (resolved && resolved !== MEGA_SHEET_KEY) add(toAbs.call(PIXI.utils.path, resolved));
    }
  } catch { /* noop */ }
  try {
    if (typeof location !== "undefined" && location?.href) {
      add(new URL(MEGA_SHEET_KEY, location.href).href);
    }
  } catch { /* noop */ }
  return [...keys];
}

/** Install a spritesheet under all MEGA_SHEET_KEY aliases in PIXI cache + promiseCache. */
function installSheetCache(sheet) {
  const keys = megaSheetKeys();
  const promiseEntry = { promise: Promise.resolve(sheet), parser: null };
  megaPromiseEntry = promiseEntry;
  megaPromiseSheet = sheet;
  // Remove all keys before setting: PIXI Cache.remove() clears every alias
  // linked to a key in _cacheMap, so interleaved remove/set could wipe a
  // sibling key written in an earlier iteration.
  for (const key of keys) {
    if (PIXI.Assets.cache.has(key)) PIXI.Assets.cache.remove(key);
  }
  for (const key of keys) {
    PIXI.Assets.cache.set(key, sheet);
    if (PIXI.Assets.loader?.promiseCache) PIXI.Assets.loader.promiseCache[key] = promiseEntry;
    try { foundry.canvas.TextureLoader?.pinSource?.(key); } catch { /* noop */ }
  }
}

/** Ensure every frame declared on `sheet` has a matching PIXI.Texture in PIXI.Assets.cache. */
function ensureSheetFramesCached(sheet, bt) {
  const frames = sheet?.data?.frames;
  if (!frames || !bt || bt.destroyed || bt.valid === false) return false;
  let repaired = false;
  for (const [key, entry] of Object.entries(frames)) {
    const existing = PIXI.Assets.cache.has(key) ? PIXI.Assets.cache.get(key) : null;
    if (existing && !existing.destroyed && existing.baseTexture === bt) continue;
    const fr = entry?.frame;
    if (!validRect(fr)) continue;
    const frameTex = new PIXI.Texture(bt, new PIXI.Rectangle(fr.x, fr.y, fr.w, fr.h));
    if (PIXI.Assets.cache.has(key)) PIXI.Assets.cache.remove(key);
    PIXI.Texture.removeFromCache(key);
    PIXI.BaseTexture.removeFromCache(key);
    PIXI.Assets.cache.set(key, frameTex);
    repaired = true;
  }
  return repaired;
}

/** Point the renderer-facing caches at the current generation. */
function installGeneration() {
  // Register under the relative key (used by TextureLoader#getCache), the
  // resolver URL, and PIXI.utils.path.toAbsolute(...) (used by PIXI.Assets.load
  // / loader.promiseCache during scene & level texture loading) so level
  // transitions hit cache instead of issuing failing 404 fetches.
  installSheetCache(atlasSheet);
  topLayerClasses?.setTopAtlas(topAtlasBaseTexture);
  pendingGenerationSwap = false;
}

/**
 * Ensure PIXI's asset cache, loader promiseCache, per-frame textures, and
 * TokenRing UV tables point at the currently active (committed) atlas
 * generation. Works even while a background rebuild is baking
 * (`pendingGenerationSwap === true`) by verifying the still-live `retiredAtlas`.
 */
function ensureAtlasActive({ rebuildUVs = true } = {}) {
  if (!booted) return;
  const sheet = activeAtlasSheet();
  const bt = activeAtlasBaseTexture();
  if (!sheet || !bt || bt.destroyed || bt.valid === false) return;
  const keys = megaSheetKeys();
  const promiseCache = PIXI.Assets.loader?.promiseCache;
  let cacheMissing = megaPromiseSheet !== sheet;
  if (!cacheMissing) {
    for (const key of keys) {
      if (!PIXI.Assets.cache.has(key) || PIXI.Assets.cache.get(key) !== sheet) {
        cacheMissing = true;
        break;
      }
      if (promiseCache && promiseCache[key] !== megaPromiseEntry) {
        cacheMissing = true;
        break;
      }
    }
  }
  if (cacheMissing) installSheetCache(sheet);
  const framesRepaired = ensureSheetFramesCached(sheet, bt);
  if (!rebuildUVs) return;
  if (CONFIG.Token?.ring?.spritesheet !== MEGA_SHEET_KEY) return;
  const TokenRing = foundry.canvas?.placeables?.tokens?.TokenRing;
  if (!TokenRing) return;
  const frameKeys = Object.keys(sheet.data?.frames ?? {});
  const tData = TokenRing.texturesData;
  const uvsMissing = TokenRing.baseTexture !== bt
    || !tData
    || framesRepaired
    || frameKeys.some(k => !tData[k]);
  if (uvsMissing) {
    refreshUVs();
  }
}

/* ------------------------------------------------------------------ */
/* Live re-plan                                                       */
/* ------------------------------------------------------------------ */

/** Resolve once no atlas rebuild is running. Callers that must act on an
 * idle atlas re-check `rebuildInProgress` synchronously after awaiting. */
async function waitForIdleAtlas() {
  while (rebuildInProgress) await rebuildPromise;
}

/**
 * Re-plan the budget and rebuild the atlas. Serialized: waits for a running
 * rebuild, then plans and starts the new one in the same tick, so no other
 * bake can slip in between createAtlas() and rebuildAtlas().
 */
async function rebuildWithNewPlan(reason, { evict = null } = {}) {
  if (!atlasCtx) return false;
  while (rebuildInProgress) await rebuildPromise;
  const exclude = evict
    ? new Set([...evict].filter(id => id !== worldConfigId
      && !pendingSheets.has(id)
      && !variantJobs.has(id)
      && !packHasWearers(id)))
    : null;
  try {
    createAtlas({ exclude });
  } catch (e) {
    console.error(`${MODULE_ID} | cannot create a new atlas (${reason}) — keeping the current one`, e);
    return false;
  }
  return rebuildAtlas(reason, { evict: exclude });
}

/** Re-plan, rebuild, retry failed packs and bake whatever tokens still miss. */
async function replanAndRefresh(reason, { evict = null } = {}) {
  if (!atlasCtx) return false;
  // Clear previous failures BEFORE planning so the new atlas reserves room
  // for worn packs that had failed under the old budget.
  const hadFailed = [...failedSheets.keys()].filter(id => sheetSources.has(id));
  for (const id of hadFailed) failedSheets.delete(id);
  if (hadFailed.length) capacityWarned = false;
  const rebuilt = await rebuildWithNewPlan(reason, { evict });
  if (failedSheets.size) await retryFailed({ quiet: true, allowReplan: false });
  // commitAtlas() already redrew every token; this only bakes what is still
  // missing (including packs that were cleared from failedSheets above) and
  // redraws the tokens that actually got new frames
  for (const t of ringWearers()) scheduleTokenRefresh(t);
  return rebuilt;
}

/** Re-plan pack scales and rebuild the atlas without a reload. */
async function replanAndRebuild(reason) {
  if (!booted || !atlasCtx) return;
  return replanAndRefresh(reason);
}

/** True if the given frames fit the atlas' free space at the given scale. */
function packFitsAtlas(cfgId, scale, rects = bakeRects(cfgId)) {
  if (!atlasCtx) return false;
  // Overlays need the shadow atlas, which only exists when planned for. If the
  // current plan already asked for a shadow atlas (`currentPlanNeedTop`) and
  // its canvas creation failed, replanning cannot help — bake the ring without
  // overlays instead of failing the pack.
  if (topLayerClasses && !topAtlasCtx && !currentPlanNeedTop && hasOverlayRects(rects)) return false;
  const st = { ...pack };
  for (const r of mainRects(rects)) {
    const { w, h } = scaledFrameSize(r.data.frame, scale);
    const pos = shelfPlace(st, w, h, atlasW);
    if (pos.x + w > atlasW || pos.y + h > atlasH) return false;
  }
  return true;
}

/* ------------------------------------------------------------------ */
/* Baking & lazy materialization                                      */
/* ------------------------------------------------------------------ */

function frameEntry(slot, dw, dh, extra) {
  return {
    frame: { x: slot.x, y: slot.y, w: dw, h: dh },
    rotated: false,
    trimmed: false,
    spriteSourceSize: { x: 0, y: 0, w: dw, h: dh },
    sourceSize: { w: dw, h: dh },
    ...extra
  };
}

const META_KEYS = ["ringColor", "backgroundColor", "colorBand", "gridTarget", "ringThickness"];

/** Overlay art stored in standalone files (`config.overlays[].image`):
 * loaded once per URL, kept for the session (reloaded if Foundry's idle
 * texture sweep destroyed the cached copy). */
function loadTopImage(url) {
  if (resolvedTopImages.has(url) && !textureUsable(resolvedTopImages.get(url))) {
    resolvedTopImages.delete(url);
    topImageCache.delete(url);
  }
  let job = topImageCache.get(url);
  if (!job) {
    job = (async () => {
      try {
        const tex = await foundry.canvas.loadTexture(url);
        if (!textureUsable(tex)) throw new Error("invalid texture");
        try { foundry.canvas.TextureLoader?.pinSource?.(url); } catch { /* noop */ }
        resolvedTopImages.set(url, tex);
        return tex;
      } catch (e) {
        console.warn(`${MODULE_ID} | top-layer image "${url}" failed to load — overlay skipped`, e);
        topImageCache.delete(url); // allow a later retry
        return null;
      }
    })();
    topImageCache.set(url, job);
  }
  return job;
}

/** Preload every override image a pack's overlays reference. */
async function ensureTopImages(cfgId) {
  const src = sheetSources.get(cfgId);
  if (!src) return;
  await Promise.all(src.rects
    .filter(r => r.isTop && r.imageOverride)
    .map(r => loadTopImage(r.imageOverride)));
}

/** Resolved texture for an override image, or null while loading / on failure. */
function topImageTexture(url) {
  const tex = resolvedTopImages.get(url);
  return textureUsable(tex) ? tex : null;
}

/**
 * Source image of a pack. Reloads it when Foundry's texture cache expired
 * (destroyed) the copy the module held.
 */
async function loadSourceTexture(cfgId) {
  const held = materialized.get(cfgId) ?? stagedTextures.get(cfgId);
  if (textureUsable(held)) return held;
  const src = sheetSources.get(cfgId);
  if (!src) throw new Error(`pack "${cfgId}" is not indexed`);
  src.imgPath ??= resolveSheetURL(src.metaImage, src.sheetSrc);
  const tex = await foundry.canvas.loadTexture(src.imgPath);
  if (!textureUsable(tex)) throw new Error(`image load failed: ${src.imgPath}`);
  // The world default pack is never evicted, so pin its source image against
  // Foundry's idle texture cache sweep to avoid redundant re-fetches on rebuilds
  if (cfgId === worldConfigId) {
    try { foundry.canvas.TextureLoader?.pinSource?.(src.imgPath); } catch { /* noop */ }
  }
  if (materialized.has(cfgId)) materialized.set(cfgId, tex);
  if (stagedTextures.has(cfgId)) stagedTextures.set(cfgId, tex);
  return tex;
}

/** Free a pack's source image once no other baked or pending pack shares it. */
function releaseSourceTexture(cfgId) {
  const path = sheetSources.get(cfgId)?.imgPath;
  if (!path) return;
  for (const id of [...materialized.keys(), ...pendingSheets.keys(), ...stagedTextures.keys()]) {
    if (id !== cfgId && sheetSources.get(id)?.imgPath === path) return;
  }
  try {
    const bust = foundry.utils.getCacheBustURL?.(path);
    const key = PIXI.Assets.cache.has(path) ? path : (bust && PIXI.Assets.cache.has(bust) ? bust : null);
    if (key) Promise.resolve(PIXI.Assets.unload(key)).catch(() => {});
  } catch { /* noop */ }
}

/**
 * Draw a pack's given frames into the atlas and register their textures.
 * The pack bakes atomically: every slot is planned first, and when one does
 * not fit nothing is drawn or registered. append=true adds slots to the
 * pack's existing ones (variant top-up) instead of replacing them; with no
 * rects this is a successful no-op (a pack nobody currently wears bakes
 * nothing).
 */
function bakeSheetPixels(cfgId, tex, rects, { append = false, defer = false } = {}) {
  const src = sheetSources.get(cfgId);
  if (!src || !atlasCtx || !textureUsable(tex)) return false;
  const scale = packScale(cfgId);

  // Plan every main-atlas slot first
  const st = { ...pack };
  const planned = [];
  for (const r of mainRects(rects)) {
    const { w, h } = scaledFrameSize(r.data.frame, scale);
    const pos = shelfPlace(st, w, h, atlasW);
    if (pos.x + w > atlasW || pos.y + h > atlasH) {
      warnCapacityOnce();
      return false;
    }
    planned.push({ r, x: pos.x, y: pos.y, w, h });
  }
  Object.assign(pack, st);

  const source = tex.baseTexture.resource.source;
  const slots = [];
  for (const { r, x, y, w: dw, h: dh } of planned) {
    const fr = r.data.frame;
    atlasCtx.drawImage(source, fr.x, fr.y, fr.w, fr.h, x, y, dw, dh);
    const extra = Object.fromEntries(Object.entries(r.data).filter(([k]) => META_KEYS.includes(k)));
    atlasSheet.data.frames[r.key] = frameEntry({ x, y }, dw, dh, extra);
    const frameTex = new PIXI.Texture(atlasBaseTexture, new PIXI.Rectangle(x, y, dw, dh));
    if (defer) {
      // Mid-rebuild: keep the previous generation's cache entries alive so
      // live draws keep rendering the old rings; commitAtlas() swaps them
      deferredFrameTextures.set(r.key, frameTex);
    } else {
      // PIXI v7: Assets.cache has no `delete` (only `remove`), and `remove`
      // clears just the Assets-level maps — Texture/BaseTexture also keep
      // global id entries that `set` would warn over on every re-bake. Clear
      // all three layers first; each call is a no-op when the id is absent.
      if (PIXI.Assets.cache.has(r.key)) PIXI.Assets.cache.remove(r.key);
      PIXI.Texture.removeFromCache(r.key);
      PIXI.BaseTexture.removeFromCache(r.key);
      PIXI.Assets.cache.set(r.key, frameTex);
    }
    slots.push({ key: r.key, x, y, w: dw, h: dh });
  }

  if (defer) pendingSlots.set(cfgId, append ? [...(pendingSlots.get(cfgId) ?? []), ...slots] : slots);
  else {
    sheetSlots.set(cfgId, append ? [...(sheetSlots.get(cfgId) ?? []), ...slots] : slots);
    bakedVariantsCache.delete(cfgId);
  }

  // Top-layer frames go to the shadow atlas only, at the SAME rect as their
  // ring frame — the shader samples it with the ring's own UVs, so the base
  // frame's slot must already be known (hence after the main loop). Scaled
  // to the base slot's on-atlas size; overlay and ring art share the same
  // authored frame size.
  if (topAtlasCtx) {
    const allSlots = defer ? (pendingSlots.get(cfgId) ?? slots) : (sheetSlots.get(cfgId) ?? slots);
    for (const r of rects) {
      if (!r.isTop) continue;
      const slot = slots.find(s => s.key === r.variant) ?? allSlots.find(s => s.key === r.variant);
      if (!slot) continue;
      const overlayTex = r.imageOverride ? topImageTexture(r.imageOverride) : null;
      // No fallback to the sheet texture here: with an override missing
      // (still loading / failed), the ring frame's rect would sample wrong
      // pixels — render no overlay instead.
      if (r.imageOverride && !overlayTex) continue;
      const rectSource = (overlayTex ?? tex).baseTexture.resource.source;
      const fr = r.data.frame;
      topAtlasCtx.drawImage(rectSource, fr.x, fr.y, fr.w, fr.h, slot.x, slot.y, slot.w, slot.h);
    }
  }
  return true;
}

/**
 * Swap the freshly baked atlas generation into the renderer in one
 * synchronous tick: sheet + shadow atlas, per-frame cache entries, slot
 * bookkeeping, UV tables and token redraws all switch together. Until this
 * runs, every token draw — including ones triggered mid-rebuild — resolves
 * against the previous generation and keeps showing its old (or fallback)
 * ring instead of rendering nothing.
 */
function commitAtlas({ finalizeUnload = null, newlyBaked = null, unstage = null, fail = null } = {}) {
  const wasPendingSwap = pendingGenerationSwap;
  const old = retiredAtlas;
  const deferredKeys = [...deferredFrameTextures.keys()];

  if (wasPendingSwap) {
    // Switch spritesheet cache first so refreshUVs() reads the new generation,
    // but defer topLayerClasses.setTopAtlas() until UV rebuild succeeds.
    installSheetCache(atlasSheet);
    pendingGenerationSwap = false;
  }
  for (const [key, tex] of deferredFrameTextures) {
    if (PIXI.Assets.cache.has(key)) PIXI.Assets.cache.remove(key);
    PIXI.Texture.removeFromCache(key);
    PIXI.BaseTexture.removeFromCache(key);
    PIXI.Assets.cache.set(key, tex);
  }
  atlasBaseTexture.update();
  topAtlasBaseTexture?.update();

  // Only when the UV tables actually rebuilt do meshes stop referencing the
  // previous atlas; otherwise roll back cleanly so UVs, PIXI caches, metadata,
  // and the top overlay atlas stay on the previous generation together.
  const uvRebuilt = booted ? refreshUVs() : true;
  if (booted && !uvRebuilt) {
    if (old) {
      const oldFrames = old.sheet?.data?.frames ?? {};
      for (const key of deferredKeys) {
        if (oldFrames[key]) continue;
        if (PIXI.Assets.cache.has(key)) PIXI.Assets.cache.remove(key);
        PIXI.Texture.removeFromCache(key);
        PIXI.BaseTexture.removeFromCache(key);
      }
      installSheetCache(old.sheet);
      ensureSheetFramesCached(old.sheet, old.baseTexture);
      pendingGenerationSwap = true;
      const unused = rollbackUncommittedAtlas({ destroy: false });
      topLayerClasses?.setTopAtlas(topAtlasBaseTexture);
      const TokenRing = foundry.canvas?.placeables?.tokens?.TokenRing;
      const oldFrameKeys = Object.keys(atlasSheet?.data?.frames ?? {});
      const tData = TokenRing?.texturesData;
      if (TokenRing && (TokenRing.baseTexture !== atlasBaseTexture
        || !tData
        || oldFrameKeys.some(k => !tData[k]))) {
        refreshUVs();
      }
      if (unused) destroyRetiredTextures(unused, { immediate: true });
    } else {
      deferredFrameTextures.clear();
      pendingSlots.clear();
      pendingScaleReport = null;
    }
    return false;
  }

  topLayerClasses?.setTopAtlas(topAtlasBaseTexture);
  flushReportedScales(pendingScaleReport);
  pendingScaleReport = null;
  deferredFrameTextures.clear();
  // Frames that didn't make it into the new generation (evicted packs,
  // size variants no token resolves to) — drop their stale cache entries
  for (const keys of sheetFrameIds.values()) {
    for (const key of keys) {
      if (atlasSheet.data.frames[key]) continue;
      if (PIXI.Assets.cache.has(key)) PIXI.Assets.cache.remove(key);
      PIXI.Texture.removeFromCache(key);
      PIXI.BaseTexture.removeFromCache(key);
    }
  }
  sheetSlots.clear();
  bakedVariantsCache.clear();
  for (const [cfgId, slots] of pendingSlots) sheetSlots.set(cfgId, slots);
  pendingSlots.clear();

  if (newlyBaked) {
    for (const [cfgId, tex] of newlyBaked) {
      materialized.set(cfgId, tex);
      stagedTextures.delete(cfgId);
      lastUsed.set(cfgId, Date.now());
      warnedNoWearers.delete(cfgId);
      if (!appliedScaleCaps.has(cfgId)) appliedScaleCaps.set(cfgId, packScaleCap(cfgId));
    }
  }
  if (unstage) {
    for (const cfgId of unstage) stagedTextures.delete(cfgId);
  }
  if (fail) {
    for (const cfgId of fail) markFailed(cfgId);
  }
  if (finalizeUnload?.size) {
    for (const cfgId of finalizeUnload) {
      materialized.delete(cfgId);
      stagedTextures.delete(cfgId);
      appliedScaleCaps.delete(cfgId);
      reportedScales.delete(cfgId);
      lastUsed.delete(cfgId);
      sheetSlots.delete(cfgId);
      bakedVariantsCache.delete(cfgId);
      pendingSlots.delete(cfgId);
    }
    for (const cfgId of finalizeUnload) releaseSourceTexture(cfgId);
  }

  // New atlas generation: every existing ring mesh must redraw or it keeps
  // sampling the new texture with UVs from the old one
  refreshAllRingTokens();
  retiredAtlas = null;
  // Tokens pick up the new generation on the next frame or two; only then is
  // the previous atlas truly unreferenced and safe to free from the GPU
  if (old) {
    destroyRetiredTextures(old);
  }
  return true;
}

/**
 * Wait until no rebuild runs and the pack's frames fit, re-planning the atlas
 * when allowed, then run `bake(rects)` in the same synchronous tick as the
 * final fit check — nothing can swap the atlas in between.
 * @returns {Promise<boolean|"deferred">} bake()'s result, "deferred" when no
 *   frames are needed (anymore), false when the pack does not fit
 */
async function bakeWhenRoom(cfgId, getRects, bake, { allowReplan = true, reason = "" } = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    while (rebuildInProgress) await rebuildPromise;
    // ---- synchronous from here until the next await ----
    const rects = getRects();
    if (!rects.length) return "deferred";
    if (packFitsAtlas(cfgId, packScale(cfgId), rects)) return bake(rects);
    if (!allowReplan) break;
    await rebuildWithNewPlan(reason || `make room for "${cfgId}"`);
  }
  warnCapacityOnce();
  return false;
}

async function materializeSheet(cfgId, { allowReplan = true } = {}) {
  if (materialized.has(cfgId)) return true;
  if (isFailed(cfgId)) return false;
  if (pendingSheets.has(cfgId)) return pendingSheets.get(cfgId);

  const job = (async () => {
    const src = sheetSources.get(cfgId);
    if (!src || !atlasCtx) {
      console.warn(`${MODULE_ID} | cannot bake "${cfgId}": ${!src ? "pack is not indexed (its sheet failed to load at startup)" : "atlas is not created yet"}`);
      markFailed(cfgId);
      return false;
    }
    try {
      // Usage-based budget: only the size variants placed tokens (and open
      // token-config previews) actually use are planned and baked. A pack
      // nobody wears bakes nothing — and must NOT be marked materialized:
      // an "empty baked" pack would make every draw re-request it, each
      // request "succeeding" and triggering another redraw — an endless
      // chain that keeps the token hidden until its pack is truly baked.
      // Returns the string "deferred" here (not true) so callers can tell
      // "nothing baked yet" apart from success and skip their redraws.
      if (!bakeRects(cfgId).length) {
        if (!warnedNoWearers.has(cfgId)) {
          warnedNoWearers.add(cfgId);
          console.log(`${MODULE_ID} | "${cfgId}" has no wearers yet — bake deferred until a token (or open preview) wears it`);
        }
        return "deferred";
      }

      const tex = await loadSourceTexture(cfgId);
      await ensureTopImages(cfgId);
      stagedTextures.set(cfgId, tex);
      // If the newly worn pack doesn't fit the current atlas, degrade
      // everyone just enough to make room for it (the plan includes packs
      // that are pending, like this one, and rebuildAtlas bakes staged packs
      // directly in plannedOrder so concurrent wakeups cannot fragment rows)
      const result = await bakeWhenRoom(cfgId,
        () => (materialized.has(cfgId) ? missingRects(cfgId) : bakeRects(cfgId)),
        rects => {
          const appending = materialized.has(cfgId);
          if (!bakeSheetPixels(cfgId, tex, rects, { append: appending })) return false;
          materialized.set(cfgId, tex);
          stagedTextures.delete(cfgId);
          if (!appliedScaleCaps.has(cfgId)) appliedScaleCaps.set(cfgId, packScaleCap(cfgId));
          return true;
        },
        { allowReplan, reason: `make room for "${cfgId}"` });
      if (result === "deferred") {
        if (materialized.has(cfgId) && !missingRects(cfgId).length) {
          stagedTextures.delete(cfgId);
          pendingSheets.delete(cfgId);
          warnedNoWearers.delete(cfgId);
          if (booted && cfgId !== worldConfigId && !packHasWearers(cfgId)) {
            scheduleEviction("wearer left during bake");
          }
          console.log(`${MODULE_ID} | baked ring sheet "${cfgId}" (${sheetSlots.get(cfgId)?.length ?? 0} frames)`);
          return true;
        }
        stagedTextures.delete(cfgId);
        pendingSheets.delete(cfgId);
        releaseSourceTexture(cfgId);
        return "deferred";
      }
      if (result !== true) {
        stagedTextures.delete(cfgId);
        pendingSheets.delete(cfgId);
        releaseSourceTexture(cfgId);
        markFailed(cfgId);
        return false;
      }

      stagedTextures.delete(cfgId);
      pendingSheets.delete(cfgId);
      lastUsed.set(cfgId, Date.now());
      atlasBaseTexture.update();
      topAtlasBaseTexture?.update();
      if (booted) {
        refreshUVs();
        // Frames just landed: every placed wearer that drew against the
        // world default while this bake was in flight must redraw onto them
        refreshPackWearers(cfgId);
        if (cfgId !== worldConfigId && !packHasWearers(cfgId)) {
          scheduleEviction("wearer left during bake");
        }
      }
      warnedNoWearers.delete(cfgId);
      console.log(`${MODULE_ID} | baked ring sheet "${cfgId}" (${sheetSlots.get(cfgId)?.length ?? 0} frames)`);
      return true;
    } catch (e) {
      console.warn(`${MODULE_ID} | failed to bake ring sheet "${cfgId}"`, e);
      stagedTextures.delete(cfgId);
      pendingSheets.delete(cfgId);
      releaseSourceTexture(cfgId);
      markFailed(cfgId);
      return false;
    } finally {
      stagedTextures.delete(cfgId);
      pendingSheets.delete(cfgId);
    }
  })();

  pendingSheets.set(cfgId, job);
  return job;
}

/** Make sure this token's pack AND its size variant are baked. */
function ensureForToken(token) {
  if (!ringShown(token)) return Promise.resolve("noop");
  const cfgId = effectivePackOf(token);
  if (!cfgId || !sheetSources.has(cfgId)) return Promise.resolve("noop");
  return ensureVariantsFor(cfgId);
}

/** Frames of a pack's needed variants that are not baked yet. */
function missingRects(cfgId) {
  const have = bakedVariantsOf(cfgId);
  return bakeRects(cfgId).filter(r => !have.has(r.variant));
}

/**
 * Bake size variants a pack's placed tokens need but the atlas lacks yet
 * (token placed, or grew into a different size). Appends in free atlas space
 * when possible, otherwise re-plans the whole budget.
 * @returns {Promise<true|false|"deferred"|"noop">} "noop": nothing was missing
 */
async function ensureVariantsFor(cfgId) {
  if (!booted || !atlasCtx || !sheetSources.has(cfgId)) {
    console.warn(`${MODULE_ID} | cannot prepare "${cfgId}": ${!booted ? "module is not booted" : !atlasCtx ? "atlas is not created yet" : "pack is not indexed"}`);
    return false;
  }
  if (!materialized.has(cfgId)) return materializeSheet(cfgId);
  if (variantJobs.has(cfgId)) return variantJobs.get(cfgId);
  // Fast path when idle and nothing changed for this pack
  if (!rebuildInProgress
    && packScaleCap(cfgId) <= (appliedScaleCaps.get(cfgId) ?? 1) + 1e-6
    && !missingRects(cfgId).length) {
    return "noop";
  }
  const job = (async () => {
    let bakedAny = false;
    for (let pass = 0; pass < 3; pass++) {
      await waitForIdleAtlas();
      if (!materialized.has(cfgId)) {
        variantJobs.delete(cfgId);
        return materializeSheet(cfgId); // evicted meanwhile
      }
      // A larger token arrived: the pack's density cap rose above what the
      // current atlas was planned with — re-plan so its frames re-bake higher.
      // Compared against the cap recorded at plan time (not the assigned
      // scale) so budget degradation below the cap can't loop the rebuild.
      const capNow = packScaleCap(cfgId);
      if (capNow > (appliedScaleCaps.get(cfgId) ?? 1) + 1e-6) {
        await rebuildWithNewPlan(`higher resolution needed for "${cfgId}"`);
        bakedAny = true;
        if (!materialized.has(cfgId)) continue;
        if (packScaleCap(cfgId) <= (appliedScaleCaps.get(cfgId) ?? 1) + 1e-6
          && !missingRects(cfgId).length) {
          return true;
        }
        continue;
      }
      if (!missingRects(cfgId).length) return bakedAny ? true : "noop";
      const tex = await loadSourceTexture(cfgId);
      await ensureTopImages(cfgId);
      const result = await bakeWhenRoom(cfgId,
        () => (materialized.has(cfgId) ? missingRects(cfgId) : []),
        rects => bakeSheetPixels(cfgId, tex, rects, { append: true }),
        { reason: `make room for new ring size on "${cfgId}"` });
      if (result === "deferred") {
        // A re-plan baked the variant as part of the rebuild, or it is no
        // longer needed — check if newer demand arrived meanwhile
        if (!materialized.has(cfgId)) continue;
        if (packScaleCap(cfgId) > (appliedScaleCaps.get(cfgId) ?? 1) + 1e-6
          || missingRects(cfgId).length > 0) {
          continue;
        }
        return !missingRects(cfgId).length ? true : "deferred";
      }
      if (result !== true) return false;
      bakedAny = true;
      atlasBaseTexture.update();
      topAtlasBaseTexture?.update();
      refreshUVs();
      refreshPackWearers(cfgId);
      console.log(`${MODULE_ID} | baked new ring frame(s) for "${cfgId}"`);
      if (packScaleCap(cfgId) <= (appliedScaleCaps.get(cfgId) ?? 1) + 1e-6
        && !missingRects(cfgId).length) {
        return true;
      }
    }
    return !missingRects(cfgId).length;
  })().catch(e => {
    console.warn(`${MODULE_ID} | failed to bake new ring size for "${cfgId}"`, e);
    return false;
  }).finally(() => variantJobs.delete(cfgId));
  variantJobs.set(cfgId, job);
  return job;
}

/**
 * Bake what a token needs, then redraw it.
 * Without `force` the redraw only happens when frames actually landed
 * (true): "deferred" = nothing was baked (no wearer recorded a need) —
 * redrawing would re-request the same nothing and loop; "noop" = everything
 * was already there. With `force` (the token's ring choice itself changed)
 * it always redraws once, so even a failed/unknown pack swaps to the
 * fallback ring instead of keeping the old one.
 */
function scheduleTokenRefresh(t, { force = false } = {}) {
  if (t && force) lastPackOf.set(t, effectivePackOf(t));
  Promise.resolve(ensureForToken(t)).then(ok => {
    if (ok === true || force) redrawToken(t);
  }).catch(() => { if (force) redrawToken(t); });
}

function refreshUVs() {
  try {
    // Core's createAssetsUVs throws on a frameless sheet — after having
    // already cleared its static UV table and ring data, which would break
    // every subsequent ring draw. Never feed it an empty atlas.
    const sheet = activeAtlasSheet();
    if (!Object.keys(sheet?.data.frames ?? {}).length) return false;
    foundry.canvas.placeables.tokens.TokenRing.createAssetsUVs();
    return true;
  } catch (e) {
    console.warn(`${MODULE_ID} | createAssetsUVs failed`, e);
    return false;
  }
}

/**
 * Redraw every placed ring token. Token meshes capture UVs and the atlas
 * baseTexture at draw time; an atlas rebuild replaces both, so meshes drawn
 * against the previous generation sample the new texture with stale UVs and
 * render broken rings until redrawn.
 */
function refreshAllRingTokens() {
  for (const t of ringWearers()) syncTokenRingNow(t);
}

/**
 * Redraw only the placed tokens (and open preview clones) wearing a given
 * pack. Called when that pack's frames land in the atlas: every wearer may
 * have drawn against the world default while the bake was in flight, and a
 * token that drew mid-bake gets no redraw on its own — the chain attached at
 * draw time only covers the token whose draw happened to kick the bake off.
 */
function refreshPackWearers(cfgId) {
  for (const t of ringWearers()) {
    if (effectivePackOf(t) === cfgId) syncTokenRingNow(t);
  }
}

/** Redraw every config preview clone (their pack choice changed in the form). */
function refreshConfigPreviews() {
  for (const clone of canvas.tokens?._configPreview?.children ?? []) {
    if (clone?._previewType === "config") syncTokenRingNow(clone);
  }
}

/* ------------------------------------------------------------------ */
/* Eviction of unplaced packs                                         */
/* ------------------------------------------------------------------ */

/** Number of tokens on the current scene (all levels) wearing a given pack (visible rings only). */
function tokensWearingCount(cfgId) {
  let n = 0;
  const seen = new Set();
  for (const t of sceneRingWearers()) {
    if (!ringShown(t) || effectivePackOf(t) !== cfgId) continue;
    const doc = tokenDocOf(t);
    const key = doc?.id || doc?.uuid || doc || t;
    if (seen.has(key)) continue;
    seen.add(key);
    n++;
  }
  return n;
}

/** Restore the previous atlas generation if a rebuild aborts before commit. */
function rollbackUncommittedAtlas({ destroy = true } = {}) {
  pendingSlots.clear();
  deferredFrameTextures.clear();
  pendingScaleReport = null;
  if (!pendingGenerationSwap || !retiredAtlas) {
    pendingGenerationSwap = false;
    return null;
  }
  const unused = { sheet: atlasSheet, baseTexture: atlasBaseTexture, top: topAtlasBaseTexture };
  atlasCanvas = retiredAtlas.canvas;
  atlasCtx = retiredAtlas.ctx;
  atlasBaseTexture = retiredAtlas.baseTexture;
  atlasSheet = retiredAtlas.sheet;
  topAtlasCanvas = retiredAtlas.topCanvas;
  topAtlasCtx = retiredAtlas.topCtx;
  topAtlasBaseTexture = retiredAtlas.top;
  atlasW = atlasCanvas?.width ?? atlasW;
  atlasH = atlasCanvas?.height ?? atlasH;
  Object.assign(pack, retiredAtlas.pack);
  scaleAssignments.clear();
  for (const [k, v] of retiredAtlas.scaleAssignments) scaleAssignments.set(k, v);
  appliedScaleCaps.clear();
  for (const [k, v] of retiredAtlas.appliedScaleCaps) appliedScaleCaps.set(k, v);
  plannedOrder = retiredAtlas.plannedOrder;
  plannedRects = retiredAtlas.plannedRects;
  currentPlanNeedTop = retiredAtlas.currentPlanNeedTop;
  retiredAtlas = null;
  pendingGenerationSwap = false;
  if (destroy) destroyRetiredTextures(unused, { immediate: true });
  return unused;
}

/** Re-blit all surviving packs onto the freshly created atlas generation. */
async function rebuildAtlas(reason, { evict = null } = {}) {
  if (!atlasCtx || rebuildInProgress) return false;
  rebuildInProgress = true;
  let committed = false;
  const job = (async () => {
    try {
      atlasSheet.data.frames = {};
      pendingSlots.clear();
      deferredFrameTextures.clear();
      const newlyBaked = new Map();
      const toUnload = new Set();
      const toUnstage = new Set();
      const toFail = new Set();
      if (evict) {
        for (const id of evict) {
          if (materialized.has(id)) toUnload.add(id);
        }
      }

      // Same order the plan was simulated with (world first, then MRU, then
      // staged pending packs whose textures already finished loading)
      const isReadyPack = id => !toUnload.has(id) && (materialized.has(id) || stagedTextures.has(id));
      const order = plannedOrder.filter(isReadyPack);
      for (const id of [...materialized.keys(), ...stagedTextures.keys()]) {
        if (isReadyPack(id) && !order.includes(id)) order.push(id);
      }

      for (const cfgId of order) {
        const wasMaterialized = materialized.has(cfgId);
        if (!wasMaterialized && !stagedTextures.has(cfgId)) continue;
        if (!sheetSources.has(cfgId)) {
          if (wasMaterialized) toUnload.add(cfgId);
          else toUnstage.add(cfgId);
          continue;
        }
        let tex;
        try {
          tex = await loadSourceTexture(cfgId);
        } catch (e) {
          console.warn(`${MODULE_ID} | rebuild: cannot reload "${cfgId}", dropping`, e);
          if (cfgId !== worldConfigId) {
            toFail.add(cfgId);
            if (wasMaterialized) toUnload.add(cfgId);
            else toUnstage.add(cfgId);
          }
          continue;
        }
        await ensureTopImages(cfgId);
        if (!materialized.has(cfgId) && !stagedTextures.has(cfgId)) continue;
        const liveRects = bakeRects(cfgId);
        // A non-world pack whose last wearer disappeared while the rebuild was
        // loading textures has nothing left to bake — defer eviction to commit
        // instead of mutating live state mid-rebuild.
        if (!liveRects.length && cfgId !== worldConfigId) {
          if (materialized.has(cfgId)) toUnload.add(cfgId);
          else toUnstage.add(cfgId);
          continue;
        }
        // Bake at most the variants createAtlas() planned for (filtering out
        // variants no longer needed), so a larger token placed mid-rebuild
        // cannot overflow the planned canvas; any newly arrived variants are
        // topped up after commitAtlas().
        const planned = plannedRects.get(cfgId);
        let rects = liveRects;
        if (planned?.length) {
          const liveVariants = new Set(liveRects.map(r => r.variant));
          const intersection = planned.filter(r => liveVariants.has(r.variant));
          rects = intersection.length ? intersection : (wasMaterialized ? planned : []);
        }
        if (!rects.length) continue;
        if (!bakeSheetPixels(cfgId, tex, rects, { defer: true })) {
          if (cfgId !== worldConfigId) {
            toFail.add(cfgId);
            if (materialized.has(cfgId)) toUnload.add(cfgId);
            else toUnstage.add(cfgId);
          }
          continue;
        }
        if (!materialized.has(cfgId)) newlyBaked.set(cfgId, tex);
      }

      if (!Object.keys(atlasSheet.data.frames).length
        || (worldConfigId && materialized.has(worldConfigId) && !pendingSlots.has(worldConfigId))) {
        console.warn(`${MODULE_ID} | rebuild produced incomplete atlas (${reason}) — keeping previous atlas cache`);
        rollbackUncommittedAtlas();
        return;
      }

      committed = commitAtlas({
        finalizeUnload: toUnload,
        newlyBaked,
        unstage: toUnstage,
        fail: toFail
      });
      if (committed) {
        console.log(`${MODULE_ID} | atlas rebuilt (${reason}); ${materialized.size} pack(s) baked`);
      }
    } catch (e) {
      console.error(`${MODULE_ID} | atlas rebuild failed (${reason})`, e);
      rollbackUncommittedAtlas();
    }
  })();
  rebuildPromise = job;
  try {
    await job;
  } finally {
    rebuildInProgress = false;
  }
  return committed;
}

/**
 * Unload every pack that no placed token (or open preview) wears anymore,
 * then compact the atlas. Event-driven (scene changes, token/effect
 * updates) instead of a slow sweep, so a freed pack releases its memory
 * right away.
 */
async function evictUnplaced(reason = "manual") {
  if (!booted) return;
  // Never evict mid-scene/level transition: while canvas.loading is true the
  // token layer is torn down (or Region BEHAVIOR_VIEWED handlers are still
  // running after canvasReady). Reschedule while loading on an active scene
  // instead of dropping eviction permanently.
  if (!canvas.ready || !canvas.scene) return;
  if (canvas.loading) return scheduleEviction(reason);
  await waitForIdleAtlas();
  if (!canvas.ready || !canvas.scene) return;
  if (canvas.loading || rebuildInProgress) return scheduleEviction(reason);
  const wearers = sceneRingWearers();
  const victims = [...materialized.keys()].filter(id =>
    id !== worldConfigId
    && !pendingSheets.has(id)  // don't yank packs that are mid-bake
    && !variantJobs.has(id)
    && !packHasWearers(id, wearers));
  // Demand can also shrink without a pack leaving: a token got smaller (or a
  // larger wearer left while a smaller one still wears the pack), so its
  // needed size variants or density cap dropped below what was baked
  const victimSet = new Set(victims);
  const overshot = [...materialized.keys()].filter(id =>
    !victimSet.has(id)
    && !pendingSheets.has(id)
    && !variantJobs.has(id)
    && ((appliedScaleCaps.has(id) && appliedScaleCaps.get(id) > packScaleCap(id, undefined, wearers) + 1e-6)
      || hasUnusedVariants(id, wearers)));
  if (!victims.length && !overshot.length) return;
  // Re-plan instead of plain rebuild: freed budget steps remaining packs
  // back up toward their start quality and shrinks the atlas. Victims stay
  // live in the current atlas until commitAtlas() succeeds so a failed
  // createAtlas() or rolled-back rebuild cannot corrupt live caches.
  const reasonParts = [];
  if (victims.length) reasonParts.push(`evicted ${victims.join(", ")}`);
  if (overshot.length) reasonParts.push(`demand shrank for ${overshot.join(", ")}`);
  const rebuilt = await replanAndRefresh(`${reasonParts.join("; ")} (${reason})`, { evict: victims });
  // A pack finishing its bake while we ran would have been missed — re-check
  if (rebuilt && [...materialized.keys()].some(id => id !== worldConfigId && !packHasWearers(id))) {
    scheduleEviction("post-eviction recheck");
  }
}

/** Debounced eviction so token bursts collapse into one rebuild. */
function scheduleEviction(reason) {
  if (!booted) return;
  clearTimeout(evictDebounce);
  evictDebounce = setTimeout(() => {
    evictDebounce = null;
    evictUnplaced(reason).catch(e => console.warn(`${MODULE_ID} | eviction failed`, e));
  }, EVICT_DEBOUNCE_MS);
}

/* ------------------------------------------------------------------ */
/* Console diagnostics API                                            */
/* ------------------------------------------------------------------ */

function packState(cfgId) {
  if (pendingSheets.has(cfgId)) return "pending";
  if (materialized.has(cfgId)) return "baked";
  if (failedSheets.has(cfgId)) return "failed";
  return "unloaded";
}

function packLabel(cfgId) {
  try {
    return game.i18n.localize(CONFIG.Token.ring.getConfig(cfgId)?.label ?? cfgId) || cfgId;
  } catch {
    return cfgId;
  }
}

/** Baked size variants of a pack as a compact label, e.g. "med-ring+gnt-ring". */
function variantLabel(cfgId) {
  const src = sheetSources.get(cfgId);
  const targets = new Map((src?.rects ?? []).map(r => [r.variant, r.gridTarget]));
  const baked = [...bakedVariantsOf(cfgId)]
    .sort((a, b) => (targets.get(a) ?? 0) - (targets.get(b) ?? 0))
    .map(k => k.slice(k.indexOf(":") + 1));
  return baked.join("+") || null;
}

/** Snapshot of module internals as plain data (safe to call at any time). */
function buildStatus() {
  const atlasPx = atlasW * atlasH;
  let slotPx = 0, slotCount = 0;
  for (const slots of sheetSlots.values()) {
    slotCount += slots.length;
    for (const s of slots) slotPx += s.w * s.h;
  }
  const inUse = bakeOrder(planningSet());
  const rectsById = new Map(inUse.map(id => [id, bakeRects(id)]));
  const plannedPx = atlasCtx ? simulateHeight(atlasW, inUse, id => packScale(id), rectsById) : 0;
  const fullQualityPx = atlasCtx ? simulateHeight(atlasW, inUse, id => packStartScale(id), rectsById) : 0;

  const packList = [...sheetFrameIds.keys()].map(cfgId => {
    const tex = materialized.get(cfgId);
    const scale = packScale(cfgId);
    return {
      id: cfgId,
      label: packLabel(cfgId),
      state: packState(cfgId),
      scale: +scale.toFixed(2),
      startScale: +packStartScale(cfgId).toFixed(2),
      planned: scaleAssignments.has(cfgId),
      frames: sheetFrameIds.get(cfgId)?.size ?? 0,
      topFrames: [...(sheetFrameIds.get(cfgId) ?? [])].filter(k => k.endsWith("-top")).length,
      bakedSlots: sheetSlots.get(cfgId)?.length ?? 0,
      variants: variantLabel(cfgId),
      variantsAll: sheetSources.get(cfgId)?.variantCount ?? 0,
      cap: Math.round(100 * packScaleCap(cfgId)),
      tokens: tokensWearingCount(cfgId),
      sourceMB: textureUsable(tex) ? +((tex.width * tex.height * 4) / (1024 * 1024)).toFixed(1) : 0,
      idleSec: lastUsed.has(cfgId) ? Math.round((Date.now() - lastUsed.get(cfgId)) / 1000) : null
    };
  });
  const degradedCount = packList.filter(p => p.scale < p.startScale - 1e-9).length;

  const renderer = canvas.app?.renderer;
  return {
    booted,
    worldPack: worldConfigId,
    ringsIndexed: ringRegistry.length,
    topLayer: !!topLayerClasses,
    atlas: {
      w: atlasW,
      h: atlasH,
      overlayAtlas: !!topAtlasCtx,
      gpuMaxTextureSize: getMaxTextureSize(),
      sizeLimit: atlasMaxSide(),
      megabytes: +(atlasPx * 4 * (topAtlasCtx ? 2 : 1) / (1024 * 1024)).toFixed(1),
      slotCount,
      rowFill: atlasH ? Math.min(1, (pack.y + pack.rowH) / atlasH) : 0,
      pixelFill: atlasPx ? slotPx / atlasPx : 0,
      plannedPx,        // height of the current per-pack layout
      fullQualityPx,    // height everything would need at start quality
      fitsAllIndexed: plannedPx <= atlasH
    },
    renderer: renderer ? {
      type: renderer.constructor.name,
      resolution: renderer.resolution,
      fps: Math.round(canvas.app.ticker?.FPS ?? 0)
    } : null,
    packs: {
      indexed: sheetFrameIds.size,
      planned: packList.filter(p => p.planned).length,
      baked: materialized.size,
      failed: failedSheets.size,
      pending: pendingSheets.size,
      degraded: degradedCount
    },
    failedIds: [...failedSheets.keys()],
    packList
  };
}

function printStatus() {
  const s = buildStatus();
  const pct = x => `${(100 * x).toFixed(0)}%`;
  console.group(`%c${MODULE_ID} | status${s.booted ? "" : " (NOT BOOTED)"}`, "font-weight:bold");
  console.log(`bake budget: automatic, ${s.packs.degraded} pack(s) degraded`);
  console.log(`atlas: ${s.atlas.w}x${s.atlas.h}px${s.atlas.overlayAtlas ? " + overlay atlas" : ""} = ${s.atlas.megabytes} MB, ` +
    `GPU max texture ${s.atlas.gpuMaxTextureSize}px, size limit ${s.atlas.sizeLimit}px`);
  console.log(`atlas fill: ${pct(s.atlas.rowFill)} of rows, ${pct(s.atlas.pixelFill)} of pixels, ${s.atlas.slotCount} frame slot(s)`);
  console.log(`layout: ${s.atlas.plannedPx}px for ${s.packs.planned} in-use pack(s) vs ${s.atlas.fullQualityPx}px at full quality, ${s.atlas.h}px available — ${s.atlas.fitsAllIndexed ? "OK" : "OVERFLOW, some packs will fall back"}`);
  if (s.renderer) {
    console.log(`renderer: ${s.renderer.type}, resolution ${s.renderer.resolution}x, fps ${s.renderer.fps}`);
  }
  console.log(`packs: ${s.packs.baked}/${s.packs.indexed} baked, ${s.packs.failed} failed, ${s.packs.pending} pending` +
    (s.failedIds.length ? ` — failed: ${s.failedIds.join(", ")}` : ""));
  console.table(s.packList);
  console.groupEnd();
  return s;
}

/** Forget packs that failed to bake and try them again (no reload needed). */
async function retryFailed({ quiet = false, allowReplan = true } = {}) {
  if (!atlasCtx) {
    if (!quiet) console.warn(`${MODULE_ID} | atlas not created yet`);
    return {};
  }
  const ids = [...failedSheets.keys()].filter(id => sheetSources.has(id));
  if (!ids.length) {
    if (!quiet) console.log(`${MODULE_ID} | no failed packs to retry`);
    return {};
  }
  for (const id of ids) failedSheets.delete(id);
  capacityWarned = false;
  const results = {};
  for (const id of ids) results[id] = await materializeSheet(id, { allowReplan });
  if (!quiet) {
    console.table(Object.entries(results).map(([id, ok]) => ({ pack: id, baked: ok === true, deferred: ok === "deferred" })));
  }
  // Redraw tokens (and open preview clones) that were wearing a pack we just baked
  for (const t of ringWearers()) {
    const id = effectivePackOf(t);
    if (results[id] === true) redrawToken(t);
  }
  return results;
}

function registerApi() {
  const api = {
    status: printStatus,
    packs: () => buildStatus().packList,
    retryFailed: () => retryFailed(),
    evictNow: () => evictUnplaced("manual"),
    replan: () => replanAndRebuild("manual")
  };
  const mod = game.modules?.get(MODULE_ID);
  if (mod) mod.api = api;
  window.MultipleRings = api; // convenience alias for console use
}

Hooks.once("init", registerApi);
Hooks.once("ready", registerApi);

/* ------------------------------------------------------------------ */
/* Runtime wrappers (libWrapper with direct fallback)                 */
/* ------------------------------------------------------------------ */

/** Set up the allowed-frame context for a token being drawn. Any exception
 * here would abort the token's draw mid-way, leaving it invisible (draw()
 * hides the placeable until _draw completes), so it must never throw. */
function applyRingContext(token) {
  try {
    applyRingContextInner(token);
  } catch (e) {
    console.error(`${MODULE_ID} | applyRingContext failed`, e);
    setAllowed(null);
    moduleContext.renderPack = null;
  }
}

/** Render with the world pack's baked frames (fallback while the token's own
 * pack is unavailable). */
function useWorldFallback() {
  const worldBaked = worldConfigId ? bakedVariantsOf(worldConfigId) : null;
  if (worldBaked?.size) {
    setAllowed(worldBaked);
    moduleContext.renderPack = worldConfigId;
  } else {
    setAllowed(null);
    moduleContext.renderPack = null;
  }
}

function applyRingContextInner(token) {
  const doc = tokenDocOf(token);
  const rid = getEffectiveRingId(doc);
  const now = Date.now();

  // Track usage so the budget degrades stale packs first
  if (worldConfigId) lastUsed.set(worldConfigId, now);

  const packId = rid || worldConfigId;
  if (token) lastPackOf.set(token, packId);

  if (packId && materialized.has(packId)) {
    lastUsed.set(packId, now);
    // Resolve against baked variants only, so an unbaked size can never be
    // referenced — until its frames land, the closest baked one stands in.
    const have = bakedVariantsOf(packId);
    if (have.size) {
      setAllowed(have);
      moduleContext.renderPack = packId;
    } else {
      useWorldFallback();
    }
    const want = resolveVariantKey(packId, tokenTargetRingSize(token));
    const capExceeded = tokenScaleCap(packId, token) > (appliedScaleCaps.get(packId) ?? 1) + 1e-6;
    if (booted && ((want && !have.has(want)) || capExceeded)) {
      ensureVariantsFor(packId).then(ok => {
        // Redraw only when the wanted variant or higher density cap actually
        // got baked — otherwise this draw would re-request it and loop the
        // chain forever, hiding the token the whole time
        if (ok !== true || (want && !bakedVariantsOf(packId).has(want))) return;
        redrawToken(token);
      });
    }
  } else {
    useWorldFallback();
    // Kick off lazy baking; this token redraws once the frames land. ALWAYS
    // attach — even when another wearer's bake is already pending or a
    // rebuild is running (materializeSheet waits behind both and dedupes
    // via pendingSheets). Skipping the attach here is what left tokens stuck
    // on the world default: only the token that happened to kick the bake
    // off ever redrawed when it completed.
    if (rid && booted && !isFailed(rid)) {
      if (!sheetFrameIds.has(rid) && !warnedUnknownPacks.has(rid)) {
        warnedUnknownPacks.add(rid);
        console.warn(`${MODULE_ID} | token "${token?.name ?? "?"}" requests unknown ring pack "${rid}" — using world default`);
      }
      materializeSheet(rid).then(ok => {
        // Loop guard: deferred (no need recorded yet) or failed bakes must
        // not schedule another draw that would re-request them
        if (ok !== true || !materialized.has(rid) || !bakedVariantsOf(rid).size) return;
        redrawToken(token);
      });
    }
  }
}

function featureDetect(TokenRing) {
  const proto = TokenRing?.prototype;
  if (!proto
    || typeof proto.configureSize !== "function"
    || typeof proto.configureVisuals !== "function"
    || typeof TokenRing.getRingDataBySize !== "function"
    || typeof TokenRing.getTextureUVs !== "function"
    || typeof TokenRing.createAssetsUVs !== "function") {
    featureOK = false;
    ui.notifications.warn(game.i18n.localize("MRINGS.WarnPatchFailed"));
    return false;
  }
  return true;
}

let uvMismatchWarned = false;

/**
 * Resolve ring data for a token size among the allowed frames, preferring
 * frames the renderer can actually draw. Core builds its UV table from the
 * baked atlas; a resolution whose frame is missing from that table leaves
 * the mesh without UVs — the whole token (art + ring) renders nothing until
 * a manual refresh. Filtering here means a stale or mid-bake state can only
 * ever show a neighbouring ring, never a blank token.
 * Without an allowed set the pick is confined to the world pack, so a token
 * never ends up with an arbitrary other pack's ring.
 */
function pickRingData(allowed, size) {
  if (!ringRegistry.length) return null;
  const pool = allowed ?? sheetFrameIds.get(worldConfigId) ?? null;
  const tData = foundry.canvas.placeables.tokens.TokenRing.texturesData;
  let best = null, bestDist = Infinity;       // closest drawable in pool
  let fallback = null, fallbackDist = Infinity; // closest in pool (diagnostics)
  for (const r of ringRegistry) {
    if (pool && !pool.has(r.ringName)) continue;
    const d = Math.abs(r.gridTarget - size);
    const drawable = !tData || !!tData[r.ringName];
    if (drawable && (d < bestDist || best === null)) { best = r; bestDist = d; }
    if (!drawable && d < fallbackDist) { fallback = r; fallbackDist = d; }
  }
  if (best) return { ring: best, drawable: true };
  // Nothing in `pool` has UVs yet — pick the closest drawable frame from the
  // world pack (or anywhere in the UV table) so the ring never gets undefined UVs
  const worldPool = sheetFrameIds.get(worldConfigId);
  let anyBest = null, anyDist = Infinity;
  for (const r of ringRegistry) {
    if (tData && !tData[r.ringName]) continue;
    const d = Math.abs(r.gridTarget - size) + (worldPool?.has(r.ringName) ? 0 : 100);
    if (d < anyDist) { anyDist = d; anyBest = r; }
  }
  const chosen = anyBest ?? fallback;
  if (chosen) {
    if (!uvMismatchWarned) {
      uvMismatchWarned = true;
      console.warn(`${MODULE_ID} | resolved ring frame "${(fallback ?? chosen).ringName}" is not in the renderer UV table yet — using fallback until the next redraw`);
    }
    return { ring: chosen, drawable: !!anyBest };
  }
  return null;
}

/* Ring scale: configureSize's scaleMultiplier feeds scaleCorrection, where a
 * value < 1 MAGNIFIES the ring art — and core itself adds the mesh padding
 * needed so the enlarged ring is not clipped. Pack scale 2 → multiplier ½ →
 * ring drawn twice as large; the subject texture keeps its own size.
 * The scale is taken from the pack the token actually renders with right
 * now (a fallback ring keeps its own scale while the chosen pack bakes). */
function withPackScale(options) {
  const packId = moduleContext.renderPack;
  const s = packId ? sheetScale.get(packId) : undefined;
  if (!Number.isFinite(s) || s <= 0 || s === 1) return options;
  const opts = (options && typeof options === "object") ? { ...options } : {};
  opts.scaleMultiplier = (Number.isFinite(opts.scaleMultiplier) ? opts.scaleMultiplier : 1) / s;
  return opts;
}

/* Top-layer support on ANY ring instance: core recreates ring instances
 * only when none exists (`#initializeRing`), so subclassing cannot reach
 * tokens drawn before activation. Instead:
 * - configureSize starts with a clean topName (Object.assign only adds
 *   keys, so a pack switch must not keep the previous pack's overlay);
 * - configureVisuals raises the module's TOP_LAYER effect bit after core's
 *   mask pass whenever the resolved ring variant carries an overlay. */

function syncTopLayerBit(ring) {
  if (!isMegaConfigActive()) return;
  if (ring.topName && topLayerClasses && activeTopAtlasBaseTexture()) ring.effects |= TOP_LAYER_EFFECT;
  else ring.effects &= ~TOP_LAYER_EFFECT;
}

/** Fix Foundry v14's TokenRing#configureSize padding math when c0 < 1:
 * core computes `scalePadding = (1 - c0) * maxSideLength` in world grid
 * pixels instead of `((1 / c0) - 1) * (longSide / 2)` in texture pixels,
 * clipping enlarged rings into a square box and mis-scaling them whenever
 * the texture resolution differs from the grid pixel size. */
function fixLowScalePadding(ring, opts) {
  const scaleMultiplier = Number.isFinite(opts?.scaleMultiplier) ? opts.scaleMultiplier : 1;
  const rawSubjScale = Number(ring.token?.document?.ring?.subject?.scale);
  const subjScale = (Number.isFinite(rawSubjScale) && rawSubjScale > 0) ? rawSubjScale : 1;
  const c0 = subjScale * scaleMultiplier;
  if (!(c0 > 0 && c0 < 1)) return;
  const mesh = ring.token?.mesh;
  const tex = mesh?.texture ?? ring.token?.texture;
  const tw = tex?.width ?? 0;
  const th = tex?.height ?? 0;
  const longSide = Math.max(tw, th);
  const shortSide = Math.min(tw, th);
  if (!mesh || !(longSide > 0 && shortSide > 0)) return;

  const scalePadding = ((1 / c0) - 1) * (longSide / 2);
  const padding = (longSide - shortSide) / 2;
  const paddingX = (tw < th) ? padding : 0;
  const paddingY = (tw > th) ? padding : 0;
  mesh.paddingX = paddingX + scalePadding;
  mesh.paddingY = paddingY + scalePadding;

  ring.scaleCorrection = 1;
  const scaleAdjustment = c0;
  const aspectRatioAdjustment = (shortSide / longSide) * scaleAdjustment;
  ring.scaleAdjustmentX = paddingX ? aspectRatioAdjustment : scaleAdjustment;
  ring.scaleAdjustmentY = paddingY ? aspectRatioAdjustment : scaleAdjustment;

  const TokenRing = ring.constructor;
  const nullUvs = CONFIG.Token?.ring?.shaderClass?.nullUvs;
  ring.ringUVs = TokenRing.getTextureUVs(ring.ringName, 1) ?? nullUvs;
  ring.bkgUVs = TokenRing.getTextureUVs(ring.bkgName, 1) ?? nullUvs;
  ring.maskUVs = TokenRing.getTextureUVs(ring.maskName, 1) ?? nullUvs;
}

function runConfigureSize(ring, options, callOriginal) {
  if (!isMegaConfigActive()) return callOriginal(options);
  const prevAllowed = moduleContext.allowed;
  const prevPack = moduleContext.renderPack;
  try {
    applyRingContext(ring.token);
    const prevDefRC = ring.defaultRingColorLittleEndian;
    const prevDefBC = ring.defaultBackgroundColorLittleEndian;
    ring.topName = undefined;
    const opts = withPackScale(options);
    const result = callOriginal(opts);
    fixLowScalePadding(ring, opts);
    // Core's _refreshSize / _refreshMesh calls configureSize without a
    // matching configureVisuals; keep the top-layer bit and any changed
    // default ring/background colors in sync right here too (skip on the
    // initial TokenRing#configure call, where prevDefRC/prevDefBC are still
    // undefined and core calls configureVisuals on the very next line)
    syncTopLayerBit(ring);
    if ((prevDefRC !== undefined || prevDefBC !== undefined)
      && (ring.defaultRingColorLittleEndian !== prevDefRC
        || ring.defaultBackgroundColorLittleEndian !== prevDefBC)) {
      ring.configureVisuals();
    }
    return result;
  } finally {
    moduleContext.allowed = prevAllowed;
    moduleContext.renderPack = prevPack;
  }
}

function ringDataBySize(size, original) {
  const base = original(size);
  if (!isMegaConfigActive()) return base;
  const picked = pickRingData(currentAllowed(), Number.isFinite(size) ? size : 1);
  if (picked) return { ...picked.ring, colorBand: foundry.utils.deepClone(picked.ring.colorBand) };
  return base;
}

/** NaN scaleCorrection (e.g. a config-preview clone whose subject texture
 * has not loaded yet) would scale UVs into NaN — a mesh that renders
 * nothing. Clamp to identity instead; it heals on the next draw. */
function safeScaleCorrection(scaleCorrection) {
  return Number.isFinite(scaleCorrection) ? scaleCorrection : 1;
}

/**
 * Lightweight video-subject patches installed early on `init` (and retried on
 * `ready`), independent of canvas atlas activation (`booted`) so PrototypeTokenConfig,
 * `noCanvas: true`, Showstopper, and SUtils work even before `canvasReady` or if
 * the combined atlas fails to boot.
 */
function applyDerivedSubjectVideo(doc) {
  if (!doc?.ring?.enabled || !doc.ring.subject || doc._source?.ring?.subject?.texture) return;
  const sv = getEffectiveSubjectVideo(doc);
  if (sv && hasVideoExtension(sv)) {
    doc.ring.subject.texture = sv;
  }
}

function installEarlyVideoLibWrapperPatches() {
  const registered = [];
  const reg = (target, fn, type) => {
    libWrapper.register(MODULE_ID, target, fn, type);
    registered.push(target);
  };
  try {
    if (foundry.canvas?.placeables?.tokens?.TokenRing?.prototype) {
      const base = "foundry.canvas.placeables.tokens.TokenRing";
      reg(`${base}.prototype.configure`, function (wrapped, mesh) {
        const result = wrapped(mesh);
        applySubjectVideo(this, mesh);
        return result;
      }, "WRAPPER");

      reg(`${base}.prototype.clear`, function (wrapped, ...args) {
        destroySubjectVideo(this.token);
        return wrapped(...args);
      }, "WRAPPER");
    }

    if (foundry.documents?.TokenDocument?.prototype) {
      reg("foundry.documents.TokenDocument.prototype.hasDistinctSubjectTexture", function (wrapped) {
        const base = wrapped();
        const sv = getEffectiveSubjectVideo(this);
        if (sv && hasVideoExtension(sv)) return true;
        return base;
      }, "WRAPPER");

      reg("foundry.documents.TokenDocument.prototype.prepareDerivedData", function (wrapped, ...args) {
        const result = wrapped(...args);
        applyDerivedSubjectVideo(this);
        return result;
      }, "WRAPPER");
    }

    if (foundry.data?.PrototypeToken?.prototype) {
      reg("foundry.data.PrototypeToken.prototype._initialize", function (wrapped, ...args) {
        const result = wrapped(...args);
        applyDerivedSubjectVideo(this);
        return result;
      }, "WRAPPER");
    }

    if (foundry.data?.ClientDatabaseBackend?.prototype) {
      reg("foundry.data.ClientDatabaseBackend.prototype._updateDocuments", function (wrapped, documentClass, operation, user) {
        rewriteSubjectVideoOperation(documentClass, operation, "updates");
        return wrapped(documentClass, operation, user);
      }, "WRAPPER");

      reg("foundry.data.ClientDatabaseBackend.prototype._createDocuments", function (wrapped, documentClass, operation, user) {
        rewriteSubjectVideoOperation(documentClass, operation, "data");
        return wrapped(documentClass, operation, user);
      }, "WRAPPER");
    }
    return true;
  } catch (e) {
    for (const target of registered) {
      try { libWrapper.unregister(MODULE_ID, target, false); } catch { /* noop */ }
    }
    throw e;
  }
}

function installEarlyVideoPatches() {
  if (earlyVideoPatchesInstalled) return;
  if (typeof globalThis.libWrapper?.register !== "function") return;
  try {
    installEarlyVideoLibWrapperPatches();
    earlyVideoPatchesInstalled = true;
    console.log(`${MODULE_ID} | early video patches installed via libWrapper`);
  } catch (e) {
    console.error(`${MODULE_ID} | early video libWrapper registration failed`, e);
  }
}

Hooks.once("setup", installEarlyVideoPatches);
Hooks.once("ready", installEarlyVideoPatches);

// Backstop for other modules mutating `ring.subject.texture` inside preUpdate/preCreate hooks
Hooks.on("preUpdateToken", (doc, changes) => {
  rewriteSubjectVideoInPayload(changes, { doc, isCreate: false });
});
Hooks.on("preUpdateActor", (actor, changes) => {
  rewriteSubjectVideoInPayload(changes, { prefix: "prototypeToken", doc: actor?.prototypeToken ?? null, isCreate: false });
});
Hooks.on("preCreateToken", (doc, data) => {
  const found = findPayloadPath(data, ["ring", "subject", "texture"]);
  if (found && typeof found.value === "string" && hasVideoExtension(found.value)) {
    doc.updateSource({ "ring.subject.texture": null, [SUBJECT_VIDEO_FLAG_PATH]: found.value.trim() });
  }
});
Hooks.on("preCreateActor", (actor, data) => {
  const found = findPayloadPath(data, ["prototypeToken", "ring", "subject", "texture"]);
  if (found && typeof found.value === "string" && hasVideoExtension(found.value)) {
    actor.updateSource({ "prototypeToken.ring.subject.texture": null, [`prototypeToken.${SUBJECT_VIDEO_FLAG_PATH}`]: found.value.trim() });
  }
});

function installLibWrapperPatches() {
  const base = "foundry.canvas.placeables.tokens.TokenRing";
  const registered = [];
  const reg = (target, fn, type) => {
    libWrapper.register(MODULE_ID, target, fn, type);
    registered.push(target);
  };
  try {
    reg(`${base}.prototype.configureSize`,
      function (wrapped, options) {
        return runConfigureSize(this, options, opts => wrapped(opts));
      }, "WRAPPER");

    reg(`${base}.getRingDataBySize`,
      function (wrapped, size) {
        return ringDataBySize(size, wrapped);
      }, "WRAPPER");

    reg(`${base}.prototype.configureVisuals`,
      function (wrapped, ...args) {
        const result = wrapped(...args);
        syncTopLayerBit(this);
        return result;
      }, "WRAPPER");

    reg(`${base}.getTextureUVs`,
      function (wrapped, name, scaleCorrection = 1) {
        return wrapped(name, safeScaleCorrection(scaleCorrection));
      }, "WRAPPER");

    reg(`${base}.createAssetsUVs`,
      function (wrapped, ...args) {
        ensureAtlasActive({ rebuildUVs: false });
        return wrapped(...args);
      }, "WRAPPER");
  } catch (e) {
    // Only unregister the atlas patches registered in this attempt so we never
    // tear down the early video patches registered on `init`.
    for (const target of registered) {
      try { libWrapper.unregister(MODULE_ID, target, false); } catch { /* noop */ }
    }
    throw e;
  }
}

function installPatches() {
  installEarlyVideoPatches();
  if (wrappersInstalled) return;
  if (!featureDetect(foundry.canvas?.placeables?.tokens?.TokenRing)) return;
  if (typeof globalThis.libWrapper?.register !== "function") return;

  try {
    installLibWrapperPatches();
    wrappersInstalled = true;
    console.log(`${MODULE_ID} | patches installed via libWrapper`);
  } catch (e) {
    console.error(`${MODULE_ID} | libWrapper registration failed`, e);
  }
}

/* ------------------------------------------------------------------ */
/* Activation                                                         */
/* ------------------------------------------------------------------ */

async function activateFlow() {
  if (booted || activationStarted) return;
  activationStarted = true;

  // Self-heal: reset internal config accidentally picked as world setting
  // (world setting — only a GM may write it)
  if (game.user?.isGM) {
    try {
      if (game.settings.get("core", "dynamicTokenRing") === MEGA_ID) {
        const coreSteel = foundry.canvas.placeables.tokens.TokenRingConfig
          ?.CORE_TOKEN_RINGS?.coreSteel?.id ?? "coreSteel";
        await game.settings.set("core", "dynamicTokenRing", coreSteel);
        console.log(`${MODULE_ID} | world ring setting pointed at internal config; reset to ${coreSteel}`);
      }
    } catch { /* noop */ }
  }

  try {
    // Core's texture cache expires entries it has not handed out for a
    // while; the combined sheet is only fetched when UVs rebuild, so it
    // must be pinned or a later scene change would unload it.
    try { foundry.canvas.TextureLoader?.pinSource?.(MEGA_SHEET_KEY); } catch { /* noop */ }

    const ok = await preloadRegistries();
    if (!ok) {
      ui.notifications.warn(game.i18n.localize("MRINGS.WarnNoSheets"));
      return;
    }

    // Never take over rendering with a substituted world pack: if the actual
    // world setting could not be indexed, staying native preserves its look.
    if (!sheetFrameIds.has(worldConfigId)) {
      ui.notifications.warn(game.i18n.localize("MRINGS.WarnBuildFailed"));
      console.warn(`${MODULE_ID} | world ring pack "${worldConfigId}" could not be indexed — staying on native rendering`);
      return;
    }

    // Clean slate for retry after a previously failed activation attempt.
    failedSheets.delete(worldConfigId);
    materialized.clear();
    sheetSlots.clear();
    bakedVariantsCache.clear();
    pendingSlots.clear();
    deferredFrameTextures.clear();
    stagedTextures.clear();

    createAtlas();

    // Bake the world-default sheet first — everything falls back to it
    const worldBaked = await materializeSheet(worldConfigId);
    if (worldBaked !== true) {
      ui.notifications.warn(game.i18n.localize("MRINGS.WarnBuildFailed"));
      return; // stay on native config
    }

    installPatches();
    if (!featureOK) return;

    const topOK = topLayerClasses ? topLayerClasses.TopRingSamplerShader.ensurePlugin() : false;
    CONFIG.Token.ring.useConfig(MEGA_ID);
    if (topLayerClasses && !topOK) {
      // No plugin, no custom shader: fall back to core's
      CONFIG.Token.ring.shaderClass = foundry.canvas.rendering.shaders.TokenRingSamplerShader;
      topLayerClasses = null;
    }
    foundry.canvas.placeables.tokens.TokenRing.tokenRingSamplerShader = CONFIG.Token.ring.shaderClass;
    if (!refreshUVs()) {
      try {
        topLayerClasses?.setTopAtlas(null);
        CONFIG.Token.ring.useConfig(worldConfigId);
        foundry.canvas.placeables.tokens.TokenRing.tokenRingSamplerShader = CONFIG.Token.ring.shaderClass;
        foundry.canvas.placeables.tokens.TokenRing.createAssetsUVs();
      } catch { /* noop */ }
      ui.notifications.warn(game.i18n.localize("MRINGS.WarnBuildFailed"));
      return;
    }

    booted = true;
    registerDaeIntegration(); // belt & braces if dae.ready raced ahead of us
    // Tokens drawn before activation still hold native UVs and the native
    // ring shader: switch them onto the combined atlas (and world fallback
    // while custom packs download) immediately, then kick off bakes for all
    // current wearers.
    refreshAllRingTokens();
    for (const t of ringWearers()) scheduleTokenRefresh(t, { force: true });
  } catch (e) {
    console.error(`${MODULE_ID} | activation failed`, e);
    ui.notifications.warn(game.i18n.localize("MRINGS.WarnBuildFailed"));
  } finally {
    if (!booted && featureOK) activationStarted = false;
  }
}

Hooks.on("canvasReady", activateFlow);

/* ------------------------------------------------------------------ */
/* Document hooks                                                     */
/* ------------------------------------------------------------------ */

/** Tokens on the current scene representing an actor. Checks `document.actorId`
 * first so scanning the scene never eagerly materializes lazy `ActorDelta`
 * instances on unrelated unlinked tokens. */
function tokensOfActor(actor) {
  if (!actor) return [];
  if (actor.isToken) {
    const t = actor.token?.object;
    return t ? [t] : [];
  }
  const id = actor.id;
  return (canvas.tokens?.placeables ?? []).filter(t => {
    const doc = t?.document;
    if (id && doc?.actorId) return doc.actorId === id;
    return t?.actor === actor || (id && t?.actor?.id === id);
  });
}

/** Redraw an actor's tokens whose effective pack differs from the one they
 * were last drawn with, and re-check the budget. */
function refreshActorTokens(actor, reason) {
  for (const t of tokensOfActor(actor)) {
    if (lastPackOf.has(t) && lastPackOf.get(t) === effectivePackOf(t)) continue;
    scheduleTokenRefresh(t, { force: true });
  }
  scheduleEviction(reason);
}

/** Fast check whether an actor currently carries any ActiveEffect touching ringAppearance. */
function actorHasAnyRingEffect(actor) {
  if (!actor) return false;
  if (actor.effects?.size) {
    for (const e of actor.effects) {
      if (effectTouchesRing(e)) return true;
    }
  }
  if (actor.items?.size) {
    for (const item of actor.items) {
      if (item?.effects?.size && itemCarriesRingEffect(item)) return true;
    }
  }
  return false;
}

/** Check every placed token on the scene for an effective-pack change (e.g.
 * when a temporary ActiveEffect expires on combat/time advance). */
function syncSceneTokenRings(reason) {
  if (!booted || !canvas.scene) return;
  const isEffectCheck = reason === "effect duration check";
  let changed = false;
  for (const t of canvas.tokens?.placeables ?? []) {
    if (!ringShown(t) && !lastPackOf.has(t)) continue;
    if (isEffectCheck) {
      const doc = tokenDocOf(t);
      // Skip tokens that have no ring-modifying effects and aren't currently showing an effect override
      const actor = doc?.isLazyDelta ? doc.baseActor : actorOf(doc);
      if (!actorHasAnyRingEffect(actor)) {
        const stored = storedRingValue(doc) || worldConfigId;
        if (lastPackOf.has(t) && lastPackOf.get(t) === stored) continue;
      }
    }
    if (lastPackOf.has(t) && lastPackOf.get(t) === effectivePackOf(t)) continue;
    changed = true;
    scheduleTokenRefresh(t, { force: true });
  }
  if (changed) scheduleEviction(reason);
}

/** Whether a document diff touches this module's flags (set or delete). */
function diffTouchesModuleFlags(flagsDiff) {
  return !!flagsDiff && Object.keys(flagsDiff).some(k => k.replace(/^-=/, "") === MODULE_ID);
}

function diffTouchesSubjectVideo(flagsDiff) {
  if (!flagsDiff) return false;
  if (`-=${MODULE_ID}` in flagsDiff) return true;
  const mod = flagsDiff[MODULE_ID];
  if (!mod || typeof mod !== "object") return false;
  return Object.keys(mod).some(k => k.replace(/^-=/, "") === "subjectVideo");
}

function diffTouchesRingAppearance(flagsDiff) {
  if (!flagsDiff) return false;
  if (`-=${MODULE_ID}` in flagsDiff) return true;
  const mod = flagsDiff[MODULE_ID];
  if (!mod || typeof mod !== "object") return false;
  return Object.keys(mod).some(k => k.replace(/^-=/, "") === "ringAppearance");
}

function syncSubjectVideoOnTokenUpdate(t, options) {
  if (!t || t.destroyed || !t.hasDynamicRing || !t.ring || !t.mesh || t.mesh.destroyed) return;
  // When a texture transition animation is in flight, do NOT swap or destroy
  // `t.mesh.texture` synchronously (core uses it as the "from" frame). Wait
  // until the transition finishes, then reconcile video state.
  const animName = options?.animation?.name || t.animationName;
  const anim = (options?.animate !== false && animName)
    ? foundry.canvas?.animation?.CanvasAnimation?.getAnimation?.(animName)
    : null;
  if (anim?.promise) {
    anim.promise.finally(() => {
      if (!t.destroyed && t.hasDynamicRing && t.ring && t.mesh && !t.mesh.destroyed) {
        applySubjectVideo(t.ring, t.mesh);
      }
    });
    return;
  }
  applySubjectVideo(t.ring, t.mesh);
}

Hooks.on("updateToken", (doc, changed, options) => {
  if (!changed || !canvas.scene || (doc?.parent && doc.parent !== canvas.scene)) return;
  const videoFlagTouched = diffTouchesSubjectVideo(changed.flags);
  const hiddenChanged = "hidden" in changed;
  const t = canvas.tokens?.get(doc.id);

  // Handle player visibility toggle for video decoders even if the combined atlas is not booted
  if (hiddenChanged && !game.user?.isGM && t && t.hasDynamicRing && t.ring && t.mesh && !t.mesh.destroyed) {
    if (getEffectiveSubjectVideo(doc) || t.isVideo || subjectVideoState.has(t)) {
      applySubjectVideo(t.ring, t.mesh);
    }
  }

  if (!booted) {
    if (videoFlagTouched && t) syncSubjectVideoOnTokenUpdate(t, options);
    return;
  }

  const resized = "width" in changed || "height" in changed;
  const ringFlagTouched = diffTouchesRingAppearance(changed.flags);
  const ringToggled = foundry.utils.hasProperty(changed, "ring.enabled");
  const actorSwapped = "actorId" in changed || "actorLink" in changed;
  if (!resized && !ringFlagTouched && !videoFlagTouched && !ringToggled && !actorSwapped) return;

  // Video-only flag change does not affect the ring atlas budget at all
  if (videoFlagTouched && !resized && !ringFlagTouched && !ringToggled && !actorSwapped) {
    if (t) syncSubjectVideoOnTokenUpdate(t, options);
    return;
  }

  // Resize in either direction changes the budget: growth may need new
  // variants, shrink frees the frames and density the token no longer needs
  scheduleEviction("token ring changed");
  if (resized && t) {
    // Core animates width/height over 1000ms (past EVICT_DEBOUNCE_MS) under
    // `movementAnimationPromise` (v14) / `animationName` (v13); re-run
    // eviction once the animation settles so any intermediate size variants
    // held during the transition are reclaimed promptly.
    const animPromise = t.movementAnimationPromise
      ?? foundry.canvas?.animation?.CanvasAnimation?.getAnimation?.(t.animationName)?.promise;
    animPromise?.finally?.(() => scheduleEviction("token resize finished"));
  }
  // Core redraws on size/ring toggles itself; a changed ring choice is
  // invisible to core and needs an explicit redraw
  if (t) {
    if (videoFlagTouched) syncSubjectVideoOnTokenUpdate(t, options);
    scheduleTokenRefresh(t, { force: ringFlagTouched || actorSwapped });
  }
});

Hooks.on("updateActor", (actor, changed) => {
  if (!booted) return;
  if (!diffTouchesRingAppearance(changed?.prototypeToken?.flags)) return;
  refreshActorTokens(actor, "prototype ring changed");
});

Hooks.on("createToken", (doc) => {
  if (!booted) return;
  if (!canvas.scene || (doc?.parent && doc.parent !== canvas.scene)) return;
  if (!ringShown(doc)) return;
  const t = canvas.tokens?.get(doc.id);
  if (t) scheduleTokenRefresh(t);
});

// Safety net for draws that raced a bake: a token that had to draw against
// the world default (or a neighbouring size variant) re-arms its redraw chain
// here. Silent when nothing is missing or the pack is known-failed, so it
// cannot loop — the redraw this schedules only fires when new frames land.
Hooks.on("drawToken", (token) => {
  if (!booted || !ringShown(token)) return;
  const cfgId = effectivePackOf(token);
  if (!cfgId || isFailed(cfgId)) return;
  scheduleTokenRefresh(token);
});

Hooks.on("destroyToken", (token) => {
  destroySubjectVideo(token);
});

Hooks.on("deleteToken", (doc) => {
  if (!canvas.scene || (doc?.parent && doc.parent !== canvas.scene)) return;
  scheduleEviction("token deleted");
});
Hooks.on("canvasTearDown", () => {
  clearTimeout(evictDebounce);
  evictDebounce = null;
  destroyAllSubjectVideos();
});
Hooks.on("canvasInit", () => {
  preloadSceneSubjectVideos();
  if (!booted) return;
  // A new scene or level is a natural point to retry previously failed packs —
  // clear before TokensLayer#_draw() so tokens on the new level can bake them.
  for (const id of [...failedSheets.keys()]) if (sheetSources.has(id)) failedSheets.delete(id);
  // Make sure the virtual spritesheet is pinned in PIXI cache + promiseCache
  // before Canvas##loadTextures runs TextureLoader.loadSceneTextures().
  ensureAtlasActive();
});
Hooks.on("canvasDraw", () => {
  if (!booted) return;
  // Re-assert cache & TokenRing.baseTexture after #loadTextures() and core's
  // createAssetsUVs(), right before TokensLayer#_draw() builds token meshes.
  ensureAtlasActive();
});
Hooks.on("canvasReady", () => {
  if (!booted) return;
  // Guard against any token whose ring UVs were captured before a mid-draw
  // atlas commit swapped the base texture generation.
  syncStaleTokenRings();
  scheduleEviction("scene ready");
});
// A closed config window takes its preview clone (and the pack it previewed) along
Hooks.on("closeTokenConfig", () => scheduleEviction("token config closed"));
Hooks.on("closePrototypeTokenConfig", (app) => {
  // PrototypeTokenConfig's "Assign Token" action updates `actor.prototypeToken`
  // with `{noHook: true}` (suppressing `updateActor`), so sync the actor's
  // placed tokens here as well.
  const actor = configActor(app, configDocument(app));
  if (actor) refreshActorTokens(actor, "prototype config closed");
  else scheduleEviction("token config closed");
});

/* --- ActiveEffect-driven rings ------------------------------------ */

/** Actor an effect applies to (directly or transferred from an owned item). */
function effectActor(effect) {
  const parent = effect?.parent;
  if (!parent) return null;
  if (parent.documentName === "Actor") return parent;
  if (parent.documentName === "Item" && parent.parent?.documentName === "Actor") return parent.parent;
  return null;
}

for (const hook of ["createActiveEffect", "deleteActiveEffect"]) {
  Hooks.on(hook, (effect) => {
    if (!booted || !effectTouchesRing(effect)) return;
    refreshActorTokens(effectActor(effect), hook === "createActiveEffect" ? "effect added" : "effect removed");
  });
}

Hooks.on("updateActiveEffect", (effect, changes) => {
  if (!booted) return;
  const touchesRing =
    effectTouchesRing(effect) ||
    foundry.utils.hasProperty(changes ?? {}, "system.changes") ||
    foundry.utils.hasProperty(changes ?? {}, "changes");
  if (!touchesRing) return;
  refreshActorTokens(effectActor(effect), "effect updated");
});

// Item-transferred effects: adding/removing the item, or a system toggling
// suppression through item data (e.g. equipping), changes the ring
function itemCarriesRingEffect(item) {
  for (const effect of item?.effects ?? []) if (effectTouchesRing(effect)) return true;
  return false;
}

for (const hook of ["createItem", "updateItem", "deleteItem"]) {
  Hooks.on(hook, (item) => {
    if (!booted) return;
    const actor = item?.parent;
    if (actor?.documentName !== "Actor" || !itemCarriesRingEffect(item)) return;
    refreshActorTokens(actor, `item ${hook.replace("Item", "").toLowerCase()}d`);
  });
}

// Temporary ActiveEffects expire when combat or world time advances without
// firing updateActiveEffect
for (const hook of ["updateCombat", "deleteCombat", "updateWorldTime"]) {
  Hooks.on(hook, () => syncSceneTokenRings("effect duration check"));
}

/* ------------------------------------------------------------------ */
/* DAE integration                                                    */
/* ------------------------------------------------------------------ */

let daeRegistered = false;

/**
 * Register `flags.multiple-rings.ringAppearance` as a first-class DAE change key:
 * - appears in DAE's field browser;
 * - its value renders as a <select> of all registered ring packs;
 * - change mode is forced to "override" (a ring choice is a replacement).
 * `options` is a getter, so packs registered by other modules appear immediately.
 */
function registerDaeIntegration() {
  if (daeRegistered) return true;
  const api = globalThis.DAE ?? game.modules.get("dae")?.api;
  const ValidSpec = api?.ValidSpec;
  const actorSpecs = ValidSpec?.actorSpecs;
  if (!actorSpecs) return false;

  const label = game.i18n.localize("MRINGS.SelectLabel");
  const description = game.i18n.localize("MRINGS.DAEDescription");
  const fieldType = foundry?.data?.fields?.StringField
    ? new foundry.data.fields.StringField()
    : "string";

  // DAE v14 introduced ValidSpec.modeName(), string change modes ("override"),
  // and a 6th `phase` constructor parameter. DAE v13 uses numeric
  // CONST.ACTIVE_EFFECT_MODES.OVERRIDE (5) and reads internal `_fieldSpec`,
  // `_label`, `_description` fields directly in DAEActiveEffectConfig.
  const isV14Dae = typeof ValidSpec.modeName === "function";
  const forcedMode = isV14Dae
    ? "override"
    : (globalThis.CONST?.ACTIVE_EFFECT_MODES?.OVERRIDE ?? 5);

  let specEntry;
  if (typeof ValidSpec === "function") {
    specEntry = isV14Dae
      ? new ValidSpec(FLAG_PATH, fieldType, forcedMode, label, description, "final")
      : new ValidSpec(FLAG_PATH, fieldType, forcedMode, label, description);
  } else {
    specEntry = {
      _fieldSpec: FLAG_PATH,
      fieldSpec: FLAG_PATH,
      _fieldType: fieldType,
      fieldType,
      _forcedMode: forcedMode,
      forcedMode,
      _label: label,
      label,
      _description: description,
      description,
      phase: "final"
    };
  }

  // Dynamic getter so packs registered by other modules after dae.ready appear
  // immediately; no-op setter avoids strict-mode throws if anything assigns it.
  const getOptions = () => ({
    "": game.i18n.localize("MRINGS.WorldDefault"),
    ...getRingChoices()
  });
  Object.defineProperty(specEntry, "options", {
    configurable: true,
    enumerable: true,
    get: getOptions,
    set() {}
  });
  if ("_options" in specEntry) {
    Object.defineProperty(specEntry, "_options", {
      configurable: true,
      enumerable: true,
      get: getOptions,
      set() {}
    });
  }

  let touched = 0;
  for (const specMap of Object.values(actorSpecs)) {
    if (!specMap?.allSpecsObj) continue;
    specMap.allSpecsObj[FLAG_PATH] = specEntry;
    if (Array.isArray(specMap.allSpecs) && !specMap.allSpecs.includes(specEntry)) {
      specMap.allSpecs.push(specEntry);
    }
    if (specMap.derivedSpecsObj) {
      specMap.derivedSpecsObj[FLAG_PATH] = specEntry;
    }
    if (Array.isArray(specMap.derivedSpecs) && !specMap.derivedSpecs.includes(specEntry)) {
      specMap.derivedSpecs.push(specEntry);
    }
    touched++;
  }

  try {
    api.addAutoFields?.([{ name: FLAG_PATH, type: fieldType }]);
    // localizationMap is a plain object in current DAE ({}), not a Map
    const locEntry = {
      name: label,
      description
    };
    if (api.localizationMap instanceof Map) api.localizationMap.set(FLAG_PATH, locEntry);
    else if (api.localizationMap) api.localizationMap[FLAG_PATH] = locEntry;
  } catch (e) {
    console.warn(`${MODULE_ID} | failed to register DAE field metadata`, e);
  }

  daeRegistered = true;
  console.log(`${MODULE_ID} | DAE integration registered (${touched} actor spec maps)`);
  return true;
}

Hooks.once("dae.ready", () => registerDaeIntegration());

/* ------------------------------------------------------------------ */
/* Token / Prototype token config UI injection                        */
/* ------------------------------------------------------------------ */

/**
 * Document the config form edits. `app.token` is the live preview (it
 * carries unsaved form changes, so re-renders keep the pending choice):
 * a TokenDocument clone in TokenConfig, the PrototypeToken in
 * PrototypeTokenConfig (which has no `document`).
 */
function configDocument(app) {
  let doc = null;
  try { doc = app?.token ?? null; } catch { doc = null; }
  doc ??= app?.document ?? app?.object ?? null;
  if (doc?.documentName === "Actor") doc = doc.prototypeToken ?? null;
  return doc;
}

function configActor(app, doc) {
  try { return app?.actor ?? actorOf(doc); } catch { return actorOf(doc); }
}

/**
 * Upgrade the native `ring.subject.texture` file-picker in TokenConfig /
 * PrototypeTokenConfig to accept video files (.webm/.mp4) and wire `_processFormData`
 * + live config preview updates. Runs independently of `booted` / `featureOK`.
 */
function enhanceSubjectVideoPicker(app, element) {
  try {
    const root = element instanceof HTMLElement ? element : element?.[0] ?? app?.element ?? null;
    if (!root?.querySelector) return false;

    const doc = configDocument(app);

    // Wrap `_processFormData` BEFORE setting `subjectPicker.value` so any
    // change/preview validation triggered during injection already routes
    // video paths into `flags.multiple-rings.subjectVideo`.
    if (app && typeof app._processFormData === "function" && !app.__mringsProcessFormDataWrapped) {
      app.__mringsProcessFormDataWrapped = true;
      const origProcessFormData = app._processFormData.bind(app);
      app._processFormData = function (event, form, formData) {
        const submitData = origProcessFormData(event, form, formData);
        if (submitData && typeof submitData === "object") {
          const rawSubj = foundry.utils.getProperty(submitData, "ring.subject.texture");
          if (typeof rawSubj === "string" && hasVideoExtension(rawSubj)) {
            foundry.utils.setProperty(submitData, SUBJECT_VIDEO_FLAG_PATH, rawSubj.trim());
            foundry.utils.setProperty(submitData, "ring.subject.texture", null);
          } else if (rawSubj !== undefined
            && (hasStoredSubjectVideoFlag(app.document) || hasStoredSubjectVideoFlag(configDocument(app)))) {
            foundry.utils.setProperty(submitData, `flags.${MODULE_ID}.-=subjectVideo`, null);
          }
        }
        return submitData;
      };
    }

    const subjectPicker = root.querySelector('[name="ring.subject.texture"]');
    if (!subjectPicker) return false;

    if (subjectPicker.getAttribute("type") !== "imagevideo") {
      subjectPicker.setAttribute("type", "imagevideo");
      try { subjectPicker.type = "imagevideo"; } catch { /* noop */ }
    }
    const currentVideo = getOwnSubjectVideo(doc);
    if (currentVideo && !subjectPicker.value) {
      try {
        subjectPicker.value = currentVideo;
      } catch {
        subjectPicker.setAttribute("value", currentVideo);
      }
    }
    if (!subjectPicker.__mringsVideoBound) {
      subjectPicker.__mringsVideoBound = true;
      subjectPicker.addEventListener("change", () => {
        setTimeout(() => {
          const pickedVal = String(subjectPicker.value ?? "").trim();
          const loadFn = foundry.canvas?.loadTexture ?? globalThis.loadTexture;
          const previewToken = app?._preview?.object ?? null;
          const targetId = doc?.id ?? null;
          const candidates = previewToken
            ? [previewToken]
            : (canvas.tokens?._configPreview?.children ?? []).filter(c => !targetId || c?.document?.id === targetId);
          for (const t of candidates) {
            if (!t || t.destroyed || !t.hasDynamicRing || !t.ring || !t.mesh || t.mesh.destroyed) continue;
            if (pickedVal && !hasVideoExtension(pickedVal) && typeof loadFn === "function") {
              const getTexFn = foundry.canvas?.getTexture ?? globalThis.getTexture;
              const cached = typeof getTexFn === "function" ? getTexFn(pickedVal) : null;
              if (!textureUsable(cached)) {
                Promise.resolve(loadFn(pickedVal)).then((tex) => {
                  if (t.destroyed || !t.mesh || t.mesh.destroyed) return;
                  if (textureUsable(tex)) t.mesh.texture = tex;
                  t.ring?.configure?.(t.mesh);
                }).catch(() => {
                  if (!t.destroyed) t.renderFlags?.set?.({ redraw: true });
                });
                continue;
              }
            }
            t.ring.configure(t.mesh);
          }
        }, 0);
      });
    }
    return true;
  } catch (e) {
    console.warn(`${MODULE_ID} | subject video picker enhance failed`, e);
    return false;
  }
}

function injectRingSelect(app, element) {
  try {
    enhanceSubjectVideoPicker(app, element);
    if (!booted || !featureOK) return false;
    const root = element instanceof HTMLElement ? element : element?.[0] ?? app?.element ?? null;
    if (!root?.querySelector) return false;
    if (root.querySelector(`select[name="${FLAG_PATH}"]`)) return true;

    let ringFieldset = null;
    const ringLegend = game.i18n.localize("TOKEN.RING.SHEET.legend");
    for (const fs of root.querySelectorAll("fieldset")) {
      const legend = fs.querySelector("legend");
      if ((legend && legend.textContent.trim() === ringLegend)
        || fs.querySelector('[name="ring.enabled"], [name="ring.subject.scale"]')) {
        ringFieldset = fs;
        break;
      }
    }
    if (!ringFieldset) {
      ringFieldset = root.querySelector('.tab[data-tab="appearance"]')
        ?? root.querySelector('[data-tab="appearance"]')
        ?? root.querySelector(".standard-form, form")
        ?? root;
      if (!ringFieldset) return false;
    }

    const selectId = `${RING_SELECT_ID}-${app?.id ?? foundry.utils.randomID()}`;
    const row = document.createElement("div");
    row.className = "form-group";
    const label = document.createElement("label");
    label.textContent = game.i18n.localize("MRINGS.SelectLabel");
    label.htmlFor = selectId;

    const fields = document.createElement("div");
    fields.className = "form-fields";

    // Show the document's OWN stored flag, never the prototype fallback or
    // the effect-resolved ring: saving the form must not copy a prototype or
    // active-effect ring into the token's own flag
    const doc = configDocument(app);
    const currentValue = getOwnRingId(doc) ?? "";

    const choices = getRingChoices({ indexedOnly: true });
    const select = document.createElement("select");
    select.id = selectId;
    select.name = FLAG_PATH;

    const blank = document.createElement("option");
    blank.value = "";
    blank.textContent = game.i18n.localize("MRINGS.WorldDefault");
    select.appendChild(blank);

    for (const [id, labelText] of Object.entries(choices)) {
      const opt = document.createElement("option");
      opt.value = id;
      opt.textContent = labelText;
      if (id === currentValue) opt.selected = true;
      select.appendChild(opt);
    }
    if (currentValue && !choices[currentValue]) {
      const opt = document.createElement("option");
      opt.value = currentValue;
      opt.textContent = currentValue;
      opt.selected = true;
      select.appendChild(opt);
    }

    fields.appendChild(select);
    // Pre-bake the chosen pack while the form is still open (the preview
    // clone counts as a wearer, so its size variant is covered), then let the
    // live preview show the new ring immediately — core does not redraw the
    // preview for a flag change on its own. Unapplied choices get reclaimed
    // by the eviction sweep once the window closes.
    select.addEventListener("change", () => {
      const pickedId = select.value;
      // Defer past the form's own change handling so the preview clone
      // already carries the new choice when the wearer scan runs
      setTimeout(() => {
        const effectiveId = effectivePackOf(configDocument(app)) || pickedId;
        if (!effectiveId || !sheetSources.has(effectiveId)) {
          if (pickedId && !sheetSources.has(pickedId)) {
            console.warn(`${MODULE_ID} | ring "${pickedId}" is not indexed and cannot be baked — its sheet likely failed to load at startup (see earlier warnings)`);
          }
          refreshConfigPreviews();
          return;
        }
        // PrototypeTokenConfig has no live canvas preview clone; skip
        // pre-baking when no placed token or preview currently wears the pack
        if (!packHasWearers(effectiveId)) {
          refreshConfigPreviews();
          return;
        }
        ensureVariantsFor(effectiveId).then(ok => {
          if (ok === false) console.warn(`${MODULE_ID} | pre-bake of "${effectiveId}" failed; it will retry on apply`);
          refreshConfigPreviews();
        });
      }, 0);
    });
    // PrototypeTokenConfig's "Assign Token" button replaces `actor.prototypeToken`
    // using `{noHook: true}`; sync the select value and placed tokens after click.
    const assignBtn = root.querySelector('[data-action="assignToken"]');
    if (assignBtn && !assignBtn.__mringsBound) {
      assignBtn.__mringsBound = true;
      assignBtn.addEventListener("click", () => {
        setTimeout(() => {
          const actor = configActor(app, configDocument(app));
          if (actor) refreshActorTokens(actor, "prototype token assigned");
        }, 50);
      });
    }
    row.append(label, fields);

    // Note when an ActiveEffect currently overrides the choice
    const aeOverride = effectRingOverride(configActor(app, doc));
    if (aeOverride !== undefined) {
      const note = document.createElement("p");
      note.className = "hint";
      const shown = aeOverride ? (choices[aeOverride] ?? aeOverride) : game.i18n.localize("MRINGS.WorldDefault");
      note.textContent = `${game.i18n.localize("MRINGS.AEOverrideNote")} (${shown})`;
      row.append(note);
    }

    const textureRow = ringFieldset.querySelector('[name="ring.subject.texture"]')?.closest(".form-group");

    if (textureRow && textureRow.parentElement === ringFieldset) {
      textureRow.after(row);
    } else {
      const anchor = ringFieldset.querySelector('[name="ring.subject.scale"]')?.closest(".form-group");
      if (anchor && anchor.parentElement === ringFieldset) anchor.before(row);
      else ringFieldset.appendChild(row);
    }
    return true;
  } catch (e) {
    console.warn(`${MODULE_ID} | ring select inject failed`, e);
    return false;
  }
}

const observedRoots = new WeakSet();

function retryInject(app, element) {
  const done = () => (booted && featureOK) ? injectRingSelect(app, element) : enhanceSubjectVideoPicker(app, element);
  if (done()) return;
  let retryTimer = null;
  requestAnimationFrame(() => {
    if (app?.rendered === false) return;
    if (done()) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (app?.rendered !== false) done();
    }, 250);
  });
  try {
    const root = element instanceof HTMLElement ? element : element?.[0] ?? app?.element;
    // One observer per window element, however often it re-renders
    if (!root?.querySelector || observedRoots.has(root)) return;
    observedRoots.add(root);
    let stopTimer = null;
    const stop = () => {
      if (stopTimer !== null) { clearTimeout(stopTimer); stopTimer = null; }
      if (retryTimer !== null) { clearTimeout(retryTimer); retryTimer = null; }
      obs.disconnect();
      observedRoots.delete(root);
    };
    const obs = new MutationObserver(() => {
      const ok = (booted && featureOK) ? injectRingSelect(app, root) : enhanceSubjectVideoPicker(app, root);
      if (ok) stop();
    });
    obs.observe(root, { childList: true, subtree: true });
    stopTimer = setTimeout(stop, 4000);
  } catch { /* noop */ }
}

Hooks.on("renderTokenConfig", retryInject);
Hooks.on("renderPrototypeTokenConfig", retryInject);
