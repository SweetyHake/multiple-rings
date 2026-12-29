import {buildTopLayerClasses, TOP_LAYER_EFFECT} from "./top-ring.mjs";
import {
  openRingGallery,
  syncRingGallerySelection,
  closeRingGalleryForApp,
  computeThumbDrawBox,
  sortPackSources
} from "./ring-gallery.mjs";
import {buildVariantCacheKey, cacheVariantStripFromSources, takeCachedVariantStrip} from "./ring-cache.mjs";
import {
  MODULE_ID,
  FLAG_PATH,
  SUBJECT_VIDEO_FLAG_PATH,
  TOKEN_FLAG_PATH,
  TOKEN_SUBJECT_VIDEO_FLAG_PATH,
  actorOf,
  previewOrigDoc,
  containerHasMatchingEffect,
  effectChanges,
  resolveEffectOverride,
  normalizeRingValue,
  isForcedDeletion,
  isForcedReplacement,
  unwrapOperatorValue,
  diffTouchesModuleFlag,
  hasStoredModuleFlag,
  hasVideoExtension,
  findPayloadPath,
  extractSceneTokensUpdate,
  rewriteSubjectVideoInPayload,
  rewriteEmptyRingAppearanceInPayload,
  preloadCompendiumUpdateDocs,
  rewriteSubjectVideoOperation
} from "./payload-rewrite.mjs";
import {
  textureUsable,
  getOwnSubjectVideo,
  getEffectiveSubjectVideo,
  hasSubjectVideoState,
  destroySubjectVideo,
  destroyAllSubjectVideos,
  preloadSceneSubjectVideos,
  applySubjectVideo,
  applyDerivedSubjectVideo,
  syncSubjectVideoOnTokenUpdate,
  enhanceSubjectVideoPicker
} from "./subject-video.mjs";

const RING_SELECT_ID = "multiple-rings-appearance-select";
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
// 520px guarantees at least one full 512px (+4px gutter) row of free space.
const ATLAS_HEADROOM_MIN = 520;
const ATLAS_HEADROOM_MAX = 1024;
const ATLAS_HEADROOM_RATIO = 0.25;
// A pack that failed (load error, no room) is retried on demand after this.
const FAILED_RETRY_MS = 60_000;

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
const materialized = new Set();    // cfgIds currently baked into the active atlas (source textures are released after baking)
const stagedTextures = new Map();  // cfgId -> PIXI.Texture (loaded by pendingSheets, ready for rebuildAtlas)
const failedSheets = new Map();    // cfgId -> failure timestamp
const pendingSheets = new Map();   // cfgId -> Promise<boolean|"deferred">
const variantJobs = new Map();     // cfgId -> Promise (variant top-up bakes)
const overlayRetryJobs = new Map(); // cfgId -> Promise (standalone overlay retry bakes)
const sheetSlots = new Map();      // cfgId -> [{key,x,y,w,h}]
const bakedVariantsCache = new Map(); // cfgId -> Set<baseKey> (invalidated on sheetSlots writes)
const lastUsed = new Map();        // cfgId -> Date.now()
const topImageCache = new Map();   // overlay file url -> Promise<PIXI.Texture|null>
const resolvedTopImages = new Map(); // overlay file url -> PIXI.Texture (after load)
const failedTopImages = new Map(); // overlay file url -> failure timestamp (TTL = FAILED_RETRY_MS)
const inFlightUnloads = new Map(); // texture path -> Promise of PIXI.Assets.unload()
const pendingRetiredDestroy = new Set(); // retired generations deferred past canvas.loading
const lastPackOf = new WeakMap();  // Token -> pack id it asked for at its last draw
const lastRenderedPackOf = new WeakMap(); // Token -> last pack id actually rendered
const lastRenderedPackByDoc = new Map();  // doc key -> last pack id actually rendered (bridges Token <-> config preview)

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
let topAtlasH = 0;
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
const bakedTopVariants = new Set();      // variant keys whose overlay is currently in topAtlasCanvas
const pendingTopVariants = new Set();    // variant keys baked into the uncommitted topAtlasCanvas
const stagedStrips = new Map();          // cfgId -> { stripsByVariant, closeAll } awaiting rebuild
let retiredAtlas = null;                 // previous { baseTexture, top }, destroyed after commit
let pendingGenerationSwap = false;       // new sheet / shadow atlas wait for commitAtlas
let pendingScaleReport = null;           // { assign, startById } flushed only on commit

/** True only when this module is active and still owns CONFIG.Token.ring. */
function isMegaConfigActive() {
  return booted && CONFIG.Token?.ring?.spritesheet === MEGA_SHEET_KEY;
}

// Active context used by the wrapped getRingDataBySize / configureSize
const moduleContext = { allowed: null, renderPack: null };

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
  return scaleAssignments.get(cfgId) ?? packScaleCap(cfgId);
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

/** Whether an ActiveEffect change key targets the ring flag (directly or via v14's `token.` prefix). */
function isRingEffectKey(key) {
  return key === FLAG_PATH || key === TOKEN_FLAG_PATH;
}

function effectTouchesRing(effect) {
  return effectChanges(effect).some(c => isRingEffectKey(c?.key));
}

function isSubjectVideoEffectKey(key) {
  return key === SUBJECT_VIDEO_FLAG_PATH || key === TOKEN_SUBJECT_VIDEO_FLAG_PATH;
}

function effectTouchesSubjectVideo(effect) {
  return effectChanges(effect).some(c => isSubjectVideoEffectKey(c?.key));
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
  return resolveEffectOverride(actor, isRingEffectKey);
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
  // On TokenDocument, read prototype fallback exclusively from `baseActor`:
  // falling back to `actorOf(doc)` would read an orphaned `syntheticActor.prototypeToken`
  // after `deleteActor` removes the world Actor.
  const proto = (doc.documentName === "Token" ? doc.baseActor : actorOf(doc))?.prototypeToken;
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
  const origDoc = previewOrigDoc(doc);
  const ae = effectRingOverride(actorOf(origDoc ?? doc));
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
    const ColorClass = foundry.utils.Color;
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
  if (/^(data|blob|https?|ftp):/i.test(img)) return img;
  try {
    const base = (typeof document !== "undefined" && document?.baseURI) ? document.baseURI : location.href;
    if (img.startsWith("/")) return new URL(img, base).href;
    return new URL(img, new URL(sheetSrc, base)).href;
  } catch {
    if (img.startsWith("/")) return img;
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
  const topByBase = new Map();
  for (const [name, f] of Object.entries(frames)) {
    const fr = f?.frame;
    if (!validRect(fr)) continue;
    if (name.endsWith("-top")) {
      const baseName = name.slice(0, -4);
      if (!frames[baseName]) {
        console.warn(`${MODULE_ID} | sheet ${cfg.spritesheet}: inline overlay "${name}" has no matching base frame — skipped`);
        continue;
      }
      const key = `${cfgId}:${name}`;
      rects.push({ key, data: { frame: fr }, w: fr.w, h: fr.h, isTop: true, imageOverride: null });
      topByBase.set(baseName, key);
      continue;
    }
    rects.push({ key: `${cfgId}:${name}`, data: f, w: fr.w, h: fr.h });
  }
  if (!rects.some(r => !r.isTop)) {
    console.warn(`${MODULE_ID} | sheet ${cfg.spritesheet} has no drawable frames — skipped`);
    return;
  }

  // Top-layer companions: `config.overlays` maps a base frame name to an
  // extra frame drawn ABOVE the token subject. The rect points either
  // into the sheet image itself (`frame` only) or into a separate file
  // (`image` + `frame`, resolved relative to the sheet URL). Neither
  // PIXI nor the core ring renderer read that block, so with the module
  // disabled the sheet behaves as a normal ring sheet.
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
      // Replace any inline `*-top` frame for the same base so explicit
      // `config.overlays` takes precedence without duplicating rect keys.
      if (topByBase.has(baseName)) {
        const idx = rects.findIndex(r => r.key === key);
        if (idx >= 0) rects.splice(idx, 1);
      }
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

  const safeGridTarget = (v) => {
    const n = Number(v);
    return (Number.isFinite(n) && n > 0) ? n : 1;
  };

  // Group frames into size variants: a base frame plus its optional
  // -bkg/-msk/-top companions targets one token grid size, and a placed
  // token resolves exactly one variant via getRingDataBySize. Only the
  // variants in actual use get baked (see bakeRects).
  const variantTargets = new Map();
  for (const r of rects) {
    if (r.isTop || r.key.endsWith("-bkg") || r.key.endsWith("-msk") || r.key.endsWith("-top")) continue;
    variantTargets.set(r.key, safeGridTarget(r.data.gridTarget));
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
  const safeRingThickness = (v) => {
    const n = Number(v);
    return (Number.isFinite(n) && n + DEFAULT_SUBJECT_THICKNESS > 1e-4) ? n : DEFAULT_RING_THICKNESS;
  };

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
    if (r.isTop || r.key.endsWith("-bkg") || r.key.endsWith("-msk") || r.key.endsWith("-top")) continue;
    const fm = r.data;
    const rc = colorToLE(fm.ringColor, defRC);
    const bc = colorToLE(fm.backgroundColor, defBC);
    const ringThickness = safeRingThickness(fm.ringThickness);
    const topName = topByBase.get(r.key.slice(cfgId.length + 1));
    const regEntry = {
      ringName: r.key,
      bkgName: `${r.key}-bkg`,
      maskName: `${r.key}-msk`,
      colorBand: foundry.utils.deepClone(fm.colorBand ?? defBand),
      gridTarget: safeGridTarget(fm.gridTarget),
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
  // Non-GM clients cannot reset a stale MEGA_ID world setting, so fall back locally
  // to coreSteel instead of failing activation with WarnBuildFailed.
  if (worldSetting === MEGA_ID) {
    worldSetting = foundry.canvas?.placeables?.tokens?.TokenRingConfig
      ?.CORE_TOKEN_RINGS?.coreSteel?.id ?? "coreSteel";
  }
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
  for (const id of pendingSheets.keys()) {
    if (!isFailed(id)) set.add(id);
  }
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
 * simulated layout is exactly the one that gets baked. Packs with top-layer
 * overlays are grouped into the top rows first so the shadow atlas only needs
 * their height (`topAtlasH <= atlasH`); within each group: world default,
 * baked packs by recency, then packs waiting for their first bake.
 */
function bakeOrder(ids, rectsById = null) {
  const mru = (a, b) => (lastUsed.get(b) ?? 0) - (lastUsed.get(a) ?? 0);
  const sortGroup = group => {
    const rest = group.filter(id => id !== worldConfigId);
    return [
      ...(group.includes(worldConfigId) ? [worldConfigId] : []),
      ...rest.filter(id => materialized.has(id)).sort(mru),
      ...rest.filter(id => !materialized.has(id)).sort(mru)
    ];
  };
  if (!topLayerClasses) return sortGroup(ids);
  const hasTop = id => hasOverlayRects(rectsById ? (rectsById.get(id) ?? []) : (sheetSources.get(id)?.rects ?? []));
  const withTop = ids.filter(hasTop);
  if (!withTop.length || withTop.length === ids.length) return sortGroup(ids);
  const withoutTop = ids.filter(id => !hasTop(id));
  return [...sortGroup(withTop), ...sortGroup(withoutTop)];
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
 * Tokens/previews displaying a ring. With `allLevels: true`, includes token
 * documents from other levels of the current scene so atlas planning, variant
 * sizing, density caps, and eviction survive floor transitions cleanly.
 */
function ringWearers({ allLevels = false } = {}) {
  const out = [];
  const seenIds = allLevels ? new Set() : null;
  for (const t of canvas.tokens?.placeables ?? []) {
    if (!t || t.destroyed) continue;
    out.push(t);
    if (seenIds) {
      const id = tokenDocOf(t)?.id;
      if (id) seenIds.add(id);
    }
  }
  if (allLevels) {
    for (const doc of canvas.scene?.tokens ?? []) {
      if (!doc?.id || seenIds.has(doc.id)) continue;
      out.push(doc);
    }
  }
  for (const c of canvas.tokens?._configPreview?.children ?? []) {
    if (c && !c.destroyed && c._previewType === "config") out.push(c);
  }
  for (const c of canvas.tokens?.preview?.children ?? []) {
    if (isTokenPreviewObject(c)) out.push(c);
  }
  return out;
}

function sceneRingWearers() {
  return ringWearers({ allLevels: true });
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
function maxCapForSizes(cfgId, frameByVariant, pxPerCell, sizes) {
  let maxCap = 0;
  for (const size of sizes) {
    const vKey = resolveVariantKey(cfgId, size);
    const frameSide = vKey ? frameByVariant.get(vKey) : 0;
    if (frameSide > 0) maxCap = Math.max(maxCap, (pxPerCell * size) / frameSide);
  }
  return maxCap;
}

/** O(1) density-cap requirement for a single token against a pack's baked frames. */
function tokenScaleCap(cfgId, token) {
  const frameByVariant = sheetSources.get(cfgId)?.frameByVariant;
  if (!frameByVariant?.size) return 1;
  const pxPerCell = RING_PX_PER_CELL * Math.max(1, sheetScale.get(cfgId) ?? 1);
  const sizes = [tokenRingSize(token), tokenTargetRingSize(token)];
  let maxCap = maxCapForSizes(cfgId, frameByVariant, pxPerCell, sizes);
  if (cfgId === worldConfigId || maxCap === 0) {
    maxCap = Math.max(maxCap, maxCapForSizes(cfgId, frameByVariant, pxPerCell, [1]));
  }
  return maxCap > 0 ? Math.min(1, maxCap) : 1;
}

function packScaleCap(cfgId, rects = bakeRects(cfgId), wearers = sceneRingWearers()) {
  if (!rects.length) return 1;
  const frameByVariant = sheetSources.get(cfgId)?.frameByVariant;
  const pxPerCell = RING_PX_PER_CELL * Math.max(1, sheetScale.get(cfgId) ?? 1);
  let maxCap = 0;
  if (frameByVariant?.size) {
    const sizes = [];
    for (const t of wearers) {
      if (!ringShown(t) || effectivePackOf(t) !== cfgId) continue;
      sizes.push(tokenRingSize(t), tokenTargetRingSize(t));
    }
    if (cfgId === worldConfigId || !sizes.length) sizes.push(1);
    maxCap = maxCapForSizes(cfgId, frameByVariant, pxPerCell, sizes);
    if (maxCap === 0) maxCap = maxCapForSizes(cfgId, frameByVariant, pxPerCell, [1]);
  }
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

/** Packed heights of the given packs: total atlas height and the bottom Y
 * reached by frames that carry a top-layer overlay (Infinity when a frame is
 * wider than the atlas). */
function simulateLayout(width, packIds, scaleOf, rectsById) {
  const st = { x: 0, y: 0, rowH: 0 };
  let topNeeded = 0;
  for (const cfgId of packIds) {
    const s = scaleOf(cfgId) ?? 1;
    const rects = rectsById.get(cfgId) ?? [];
    const topVariants = new Set();
    for (const r of rects) {
      if (r.isTop) topVariants.add(r.variant);
    }
    for (const r of mainRects(rects)) {
      const { w, h } = scaledFrameSize(r.data.frame, s);
      if (w > width) return { height: Infinity, topHeight: Infinity };
      const pos = shelfPlace(st, w, h, width);
      if (topVariants.has(r.key)) {
        topNeeded = Math.max(topNeeded, pos.y + h + SLOT_PAD);
      }
    }
  }
  return { height: st.y + st.rowH, topHeight: topNeeded };
}

function computeAtlasHeadroom(needed) {
  return Math.min(ATLAS_HEADROOM_MAX,
    Math.max(ATLAS_HEADROOM_MIN, Math.ceil(needed * ATLAS_HEADROOM_RATIO)));
}

/**
 * Assign every pack its starting scale (the density cap — fully automatic),
 * then step the least important packs down the ladder until the full layout
 * fits the size limit. Evaluates power-of-two candidate widths up to maxSide
 * and picks the smallest-area layout (main + compact top atlas) among those
 * preserving best quality.
 */
function planScales(maxSide, { exclude = null } = {}) {
  const rawIds = planningSet(exclude);
  // Only the size variants placed tokens actually use count against the budget
  const rectsById = new Map(rawIds.map(id => [id, bakeRects(id)]));
  const ids = bakeOrder(rawIds, rectsById);
  const startById = new Map(ids.map(id => [id, packScaleCap(id, rectsById.get(id))]));
  const needTop = !!topLayerClasses && ids.some(id => hasOverlayRects(rectsById.get(id) ?? []));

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
    let sim = simulateLayout(width, ids, id => assign.get(id), rectsById);
    let guard = degradeOrder.length * SCALE_STEPS.length + 2;
    while (sim.height > maxSide && guard-- > 0) {
      // Degrade round-robin: each pass steps every eligible pack down one
      // rung, so quality stays even across rings instead of sinking single
      // packs to the bottom. Priority only decides who yields first.
      let progressed = false;
      for (const id of degradeOrder) {
        const next = nextStepBelow(assign.get(id));
        if (next === null || next < scaleFloor(id) - 1e-9) continue;
        assign.set(id, next);
        progressed = true;
        sim = simulateLayout(width, ids, innerId => assign.get(innerId), rectsById);
        if (sim.height <= maxSide) break;
      }
      if (!progressed) break; // everyone is at their floor / bottom rung
    }
    const clampedNeeded = Number.isFinite(sim.height) ? Math.max(1, Math.ceil(sim.height)) : maxSide;
    const height = Math.min(maxSide, clampedNeeded + computeAtlasHeadroom(clampedNeeded));
    let topHeight = 0;
    if (needTop && sim.topHeight > 0) {
      const clampedTop = Number.isFinite(sim.topHeight) ? Math.max(1, Math.ceil(sim.topHeight)) : height;
      // When every packed row belongs to overlay packs, keep headroom in the
      // shadow atlas too so variant top-ups append without forcing a rebuild;
      // otherwise trim the shadow atlas tightly to the top overlay rows.
      topHeight = clampedTop >= clampedNeeded ? height : Math.min(height, clampedTop);
    }
    let minRelScale = 1;
    for (const [id, sc] of assign) {
      const start = startById.get(id) ?? 1;
      if (start > 0) minRelScale = Math.min(minRelScale, sc / start);
    }
    return {
      width,
      height,
      topHeight,
      area: width * (height + topHeight),
      assign,
      needed: sim.height,
      minScale: Math.min(...assign.values(), 1),
      minRelScale
    };
  };

  // Evaluate power-of-two candidate widths up to maxSide: a layout that fits
  // beats one that doesn't, then highest preserved relative quality (so a
  // single density-capped 0.25 pack does not mask degradation of 1.0 packs),
  // then smallest combined pixel area (least VRAM), then narrower width.
  const widthSteps = [2048, 4096, 8192, maxSide].filter(w => w <= maxSide);
  const candidates = [...new Set(widthSteps.length ? widthSteps : [maxSide])]
    .sort((a, b) => a - b)
    .map(planAtWidth);
  const fits = c => c.needed <= maxSide;
  const best = candidates.reduce((a, b) => {
    if (fits(a) !== fits(b)) return fits(b) ? b : a;
    if (Math.abs(b.minRelScale - a.minRelScale) > 1e-9) return b.minRelScale > a.minRelScale ? b : a;
    if (b.area !== a.area) return b.area < a.area ? b : a;
    return b.width < a.width ? b : a;
  });
  return {
    assign: best.assign,
    width: best.width,
    height: best.height,
    topHeight: best.topHeight,
    needed: best.needed,
    order: ids,
    needTop,
    rectsById,
    startById
  };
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
  const height = plan.height;
  const topHeight = plan.topHeight;

  // Create every GPU/2D resource into locals first so any failure (OOM,
  // BaseTexture/Spritesheet error) leaves live globals completely untouched.
  const texOpts = atlasTextureOptions();
  const main = newCanvas(width, height);
  let mainBT = null;
  let mainSheet = null;
  try {
    mainBT = PIXI.BaseTexture.from(main.canvas, texOpts);
    mainSheet = new PIXI.Spritesheet(mainBT, { frames: {}, meta: { scale: "1" } });
  } catch (e) {
    try { mainBT?.destroy?.(); } catch { /* noop */ }
    main.canvas.width = 0; main.canvas.height = 0;
    throw e;
  }

  let top = null;
  let topBT = null;
  if (plan.needTop && topHeight > 0) {
    try {
      top = newCanvas(width, topHeight);
      topBT = PIXI.BaseTexture.from(top.canvas, texOpts);
    } catch (e) {
      try { topBT?.destroy?.(); } catch { /* noop */ }
      if (top?.canvas) { top.canvas.width = 0; top.canvas.height = 0; }
      top = null;
      topBT = null;
      console.warn(`${MODULE_ID} | shadow atlas unavailable — overlays skipped`, e);
    }
  }

  // Retire the previous generation: it stays fully renderable while the new
  // atlas bakes, and commitAtlas() destroys it after tokens have redrawn.
  // Before activation (`!booted`), any prior atlas is an uncommitted leftover
  // from a failed activation attempt and must be replaced directly instead of
  // entering `pendingGenerationSwap`.
  const prevRetired = retiredAtlas;
  retiredAtlas = null;
  if (prevRetired) {
    const liveRingBT = foundry.canvas?.placeables?.tokens?.TokenRing?.baseTexture;
    const stillBound = Boolean(prevRetired.baseTexture && prevRetired.baseTexture === liveRingBT);
    destroyRetiredTextures(prevRetired, { immediate: !stillBound });
  }
  const firstGeneration = !booted || !atlasBaseTexture;
  const priorUnbooted = firstGeneration && (atlasBaseTexture || topAtlasBaseTexture)
    ? { canvas: atlasCanvas, topCanvas: topAtlasCanvas, sheet: atlasSheet, baseTexture: atlasBaseTexture, top: topAtlasBaseTexture }
    : null;
  retiredAtlas = firstGeneration ? null : {
    canvas: atlasCanvas,
    ctx: atlasCtx,
    baseTexture: atlasBaseTexture,
    sheet: atlasSheet,
    topCanvas: topAtlasCanvas,
    topCtx: topAtlasCtx,
    top: topAtlasBaseTexture,
    topH: topAtlasH,
    slots: new Map([...sheetSlots.entries()].map(([k, v]) => [k, v.slice()])),
    bakedTopVariants: new Set(bakedTopVariants),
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
  topAtlasH = top ? topHeight : 0;
  const scales = [...scaleAssignments].map(([id, s]) => `${id} ${(100 * s).toFixed(0)}%`).join(", ");
  console.log(`${MODULE_ID} | bake budget (auto), atlas ${atlasW}x${atlasH}${top ? ` (+overlay ${atlasW}x${topAtlasH})` : ""}, ` +
    `size limit ${maxSide}; scales: ${scales}`);

  atlasCanvas = main.canvas;
  atlasCtx = main.ctx;
  atlasBaseTexture = mainBT;
  atlasSheet = mainSheet;
  topAtlasCanvas = top?.canvas ?? null;
  topAtlasCtx = top?.ctx ?? null;
  topAtlasBaseTexture = topBT;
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
    if (!immediate && canvas?.loading) {
      if (retries > 0) {
        destroyRetiredTextures(old, { immediate: false, retries: retries - 1, delay });
      } else {
        pendingRetiredDestroy.add(old);
      }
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
      if (!baseStillActive) {
        if (referencedByRing && !canvas?.loading) {
          ensureAtlasActive({ rebuildUVs: true });
          const nextRingBT = foundry.canvas?.placeables?.tokens?.TokenRing?.baseTexture;
          if (nextRingBT && nextRingBT !== old.baseTexture) refreshAllRingTokens();
        } else {
          ensureAtlasActive({ rebuildUVs: false });
        }
        if (retries > 0) {
          destroyRetiredTextures(old, { immediate: false, retries: retries - 1, delay });
        } else {
          pendingRetiredDestroy.add(old);
        }
      }
      return;
    }
    pendingRetiredDestroy.delete(old);
    try {
      if (old.sheet && old.sheet !== atlasSheet && old.sheet !== activeAtlasSheet()) {
        old.sheet.destroy?.(false);
      }
    } catch { /* noop */ }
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
    if (old.canvas && old.canvas !== atlasCanvas) {
      old.canvas.width = 0;
      old.canvas.height = 0;
      old.canvas = null;
    }
    if (old.topCanvas && old.topCanvas !== topAtlasCanvas) {
      old.topCanvas.width = 0;
      old.topCanvas.height = 0;
      old.topCanvas = null;
    }
  };
  if (immediate) run();
  else setTimeout(run, delay);
}

function flushPendingRetiredDestroys() {
  for (const old of [...pendingRetiredDestroy]) {
    pendingRetiredDestroy.delete(old);
    destroyRetiredTextures(old, { immediate: false, retries: 5, delay: 500 });
  }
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

/** Clear all three PIXI v7 global cache layers for a frame key (Assets + Texture + BaseTexture). */
function clearPixiFrameCache(key) {
  if (PIXI.Assets.cache.has(key)) PIXI.Assets.cache.remove(key);
  PIXI.Texture.removeFromCache(key);
  PIXI.BaseTexture.removeFromCache(key);
}

function setPixiFrameCache(key, tex) {
  clearPixiFrameCache(key);
  PIXI.Assets.cache.set(key, tex);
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
    setPixiFrameCache(key, new PIXI.Texture(bt, new PIXI.Rectangle(fr.x, fr.y, fr.w, fr.h)));
    repaired = true;
  }
  return repaired;
}

/** Ratio atlasH / topAtlasH passed as mrTopScaleY so compact top atlases share ring UVs. */
function computeTopScaleY(mainBT, topBT) {
  if (!topBT) return 1;
  const mh = mainBT?.realHeight || mainBT?.height || atlasH || 0;
  const th = topBT?.realHeight || topBT?.height || topAtlasH || 0;
  return (mh > 0 && th > 0) ? (mh / th) : 1;
}

/** Point the renderer-facing caches at the current generation. */
function installGeneration() {
  // Register under the relative key (used by TextureLoader#getCache), the
  // resolver URL, and PIXI.utils.path.toAbsolute(...) (used by PIXI.Assets.load
  // / loader.promiseCache during scene & level texture loading) so level
  // transitions hit cache instead of issuing failing 404 fetches.
  installSheetCache(atlasSheet);
  topLayerClasses?.setTopAtlas(topAtlasBaseTexture, computeTopScaleY(atlasBaseTexture, topAtlasBaseTexture));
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
      && !overlayRetryJobs.has(id)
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

/** Re-plan, rebuild, retry failed packs (when explicitly requested or after capacity freed) and bake what tokens still miss. */
async function replanAndRefresh(reason, { evict = null, retryFailures = false } = {}) {
  if (!atlasCtx) return false;
  // Only clear failedSheets on explicit retry/replan or when space opened after
  // capacity exhaustion — normal eviction must not bypass FAILED_RETRY_MS for 404s.
  const hadCapacityWarn = capacityWarned;
  if (retryFailures || hadCapacityWarn) {
    const hadFailed = [...failedSheets.keys()].filter(id => sheetSources.has(id));
    for (const id of hadFailed) failedSheets.delete(id);
    if (retryFailures) failedTopImages.clear();
    if (hadFailed.length || hadCapacityWarn) capacityWarned = false;
  }
  const rebuilt = await rebuildWithNewPlan(reason, { evict });
  if (retryFailures && failedSheets.size) {
    await retryFailed({ quiet: true, allowReplan: false });
  }
  // commitAtlas() already redrew every token; this only bakes what is still
  // missing (including packs that were cleared from failedSheets above) and
  // redraws the tokens that actually got new frames
  for (const t of ringWearers()) scheduleTokenRefresh(t);
  return rebuilt;
}

/** True if the given frames fit the atlas' free space at the given scale. */
function packFitsAtlas(cfgId, scale, rects = bakeRects(cfgId)) {
  if (!atlasCtx) return false;
  // Overlays need the shadow atlas, which only exists when planned for. If the
  // current plan already asked for a shadow atlas (`currentPlanNeedTop`) and
  // its canvas creation failed, replanning cannot help — bake the ring without
  // overlays instead of failing the pack.
  const hasTop = hasOverlayRects(rects);
  if (topLayerClasses && !topAtlasCtx && !currentPlanNeedTop && hasTop) return false;
  const topVariants = hasTop ? new Set(rects.filter(r => r.isTop).map(r => r.variant)) : null;
  const st = { ...pack };
  for (const r of mainRects(rects)) {
    const { w, h } = scaledFrameSize(r.data.frame, scale);
    const pos = shelfPlace(st, w, h, atlasW);
    if (pos.x + w > atlasW || pos.y + h > atlasH) return false;
    // Compact shadow atlas only covers the top `topAtlasH` rows (with SLOT_PAD gutter).
    if (topAtlasCtx && topVariants?.has(r.key) && pos.y + h + SLOT_PAD > topAtlasH) return false;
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

function sourceImgPath(cfgId) {
  const src = sheetSources.get(cfgId);
  if (!src) return null;
  src.imgPath ??= resolveSheetURL(src.metaImage, src.sheetSrc);
  return src.imgPath;
}

async function waitForInFlightUnload(url) {
  if (!url) return;
  const pending = inFlightUnloads.get(url);
  if (pending) await pending;
}

/** Unload a standalone source image from PIXI.Assets once baked into the atlas. */
function unloadTextureByPath(path) {
  if (!path) return;
  // Keep the world ring's original source texture intact until boot succeeds:
  // PIXI.Assets.unload() destroys the shared native TokenRing.baseTexture, which
  // would break fallback native rings if activateFlow() aborts before booting.
  if (!booted && worldConfigId && path === sourceImgPath(worldConfigId)) return;
  try {
    try { foundry.canvas.TextureLoader?.unpinSource?.(path); } catch { /* noop */ }
    const bust = foundry.utils.getCacheBustURL?.(path);
    const key = PIXI.Assets.cache.has(path) ? path : (bust && PIXI.Assets.cache.has(bust) ? bust : null);
    if (key) {
      const p = Promise.resolve(PIXI.Assets.unload(key)).catch(() => {}).finally(() => {
        if (inFlightUnloads.get(path) === p) inFlightUnloads.delete(path);
        if (key !== path && inFlightUnloads.get(key) === p) inFlightUnloads.delete(key);
      });
      inFlightUnloads.set(path, p);
      if (key !== path) inFlightUnloads.set(key, p);
    }
  } catch { /* noop */ }
}

const deferredReleasePacks = new Set(); // packs whose source/top release ran during rebuildInProgress

/** True while an active bake job (or rebuild) still needs an overlay image URL. */
function isTopUrlInUse(url, excludeCfgId = null) {
  if (rebuildInProgress) return true;
  for (const id of [...pendingSheets.keys(), ...variantJobs.keys(), ...overlayRetryJobs.keys(), ...stagedTextures.keys()]) {
    if (id === excludeCfgId) continue;
    const src = sheetSources.get(id);
    if (!src) continue;
    if (sourceImgPath(id) === url) return true;
    if (src.rects.some(r => r.isTop && r.imageOverride === url)) return true;
  }
  return false;
}

/** True when a standalone overlay image recently failed and is still inside its retry TTL. */
function isTopImageFailed(url) {
  if (!url) return false;
  const failedAt = failedTopImages.get(url);
  if (failedAt === undefined) return false;
  if (Date.now() - failedAt > FAILED_RETRY_MS) {
    failedTopImages.delete(url);
    return false;
  }
  return true;
}

/** Overlay art stored in standalone files (`config.overlays[].image`):
 * loaded on demand for baking and released once no active bake needs it. */
function loadTopImage(url) {
  if (isTopImageFailed(url)) return Promise.resolve(null);
  if (resolvedTopImages.has(url) && !textureUsable(resolvedTopImages.get(url))) {
    resolvedTopImages.delete(url);
    topImageCache.delete(url);
  }
  let job = topImageCache.get(url);
  if (!job) {
    job = Promise.resolve().then(async () => {
      try {
        await waitForInFlightUnload(url);
        const tex = await foundry.canvas.loadTexture(url);
        if (topImageCache.get(url) !== job) {
          if (textureUsable(tex) && !isTopUrlInUse(url)) unloadTextureByPath(url);
          return null;
        }
        if (!textureUsable(tex)) throw new Error("invalid texture");
        failedTopImages.delete(url);
        resolvedTopImages.set(url, tex);
        return tex;
      } catch (e) {
        console.warn(`${MODULE_ID} | top-layer image "${url}" failed to load — overlay skipped`, e);
        if (topImageCache.get(url) === job) {
          failedTopImages.set(url, Date.now());
          topImageCache.delete(url); // allow a later retry after TTL
        }
        return null;
      }
    });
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

/** Release standalone overlay images referenced by a pack once no active bake needs them. */
function releasePackTopImages(cfgId) {
  if (rebuildInProgress) {
    deferredReleasePacks.add(cfgId);
    return;
  }
  const src = sheetSources.get(cfgId);
  if (!src) return;
  const urls = new Set();
  for (const r of src.rects) {
    if (r.isTop && r.imageOverride) urls.add(r.imageOverride);
  }
  for (const url of urls) {
    if (isTopUrlInUse(url, cfgId)) continue;
    if (!booted && worldConfigId && url === sourceImgPath(worldConfigId)) continue;
    resolvedTopImages.delete(url);
    topImageCache.delete(url);
    unloadTextureByPath(url);
  }
}

/** Resolved texture for an override image, or null while loading / on failure. */
function topImageTexture(url) {
  const tex = resolvedTopImages.get(url);
  return textureUsable(tex) ? tex : null;
}

/**
 * Source image of a pack, loaded on demand for baking and released right after
 * pixels are blitted into the combined atlas (browser HTTP cache keeps re-bakes fast).
 */
async function loadSourceTexture(cfgId) {
  const held = stagedTextures.get(cfgId);
  if (textureUsable(held)) return held;
  const path = sourceImgPath(cfgId);
  if (!path) throw new Error(`pack "${cfgId}" is not indexed`);
  await waitForInFlightUnload(path);
  const tex = await foundry.canvas.loadTexture(path);
  if (!textureUsable(tex)) throw new Error(`image load failed: ${path}`);
  if (stagedTextures.has(cfgId)) stagedTextures.set(cfgId, tex);
  return tex;
}

/** Free a pack's source image once no active bake job shares it. */
function releaseSourceTexture(cfgId) {
  // Keep the world ring's original source texture intact until boot succeeds:
  // PIXI.Assets.unload() destroys the shared native TokenRing.baseTexture, which
  // would break fallback native rings if activateFlow() aborts before booting.
  if (!booted && cfgId === worldConfigId) return;
  if (rebuildInProgress) {
    deferredReleasePacks.add(cfgId);
    return;
  }
  const path = sourceImgPath(cfgId);
  if (!path) return;
  for (const id of [...pendingSheets.keys(), ...variantJobs.keys(), ...overlayRetryJobs.keys(), ...stagedTextures.keys()]) {
    if (id !== cfgId && sourceImgPath(id) === path) return;
  }
  if (resolvedTopImages.has(path) || topImageCache.has(path)) {
    if (isTopUrlInUse(path, cfgId)) return;
    resolvedTopImages.delete(path);
    topImageCache.delete(path);
  }
  unloadTextureByPath(path);
}

function registerAtlasSlot(r, x, y, dw, dh, defer) {
  const extra = Object.fromEntries(Object.entries(r.data).filter(([k]) => META_KEYS.includes(k)));
  atlasSheet.data.frames[r.key] = frameEntry({ x, y }, dw, dh, extra);
  const frameTex = new PIXI.Texture(atlasBaseTexture, new PIXI.Rectangle(x, y, dw, dh));
  if (defer) {
    // Mid-rebuild: keep the previous generation's cache entries alive so
    // live draws keep rendering the old rings; commitAtlas() swaps them
    deferredFrameTextures.set(r.key, frameTex);
  } else {
    setPixiFrameCache(r.key, frameTex);
  }
}

function recordPackSlots(cfgId, slots, { append = false, defer = false } = {}) {
  if (defer) pendingSlots.set(cfgId, append ? [...(pendingSlots.get(cfgId) ?? []), ...slots] : slots);
  else {
    sheetSlots.set(cfgId, append ? [...(sheetSlots.get(cfgId) ?? []), ...slots] : slots);
    bakedVariantsCache.delete(cfgId);
  }
}

/**
 * Core atomic slot-packer and blitter shared by spritesheet bakes, retired-atlas
 * blits, and pre-cropped strip bakes. All main and top-layer inputs are validated
 * before mutating the shelf cursor or drawing any pixels.
 *  - `resolveMain(r, dw, dh)` -> `{ src, sx, sy, sw, sh }` or null (abort)
 *  - `resolveTop(r, slot)` -> `{ src, sx, sy, sw, sh }`, null (skip overlay), or false (abort)
 */
function bakePlannedRects(cfgId, rects, resolveMain, resolveTop, {
  append = false,
  defer = false,
  warnOnOverflow = true,
  plannedRects: planRects = null
} = {}) {
  if (!atlasCtx) return false;
  const scale = packScale(cfgId);
  const mRects = mainRects(rects);
  if (!mRects.length) return true;

  const st = { ...pack };
  const planned = [];
  const mByKey = planRects ? new Map(mRects.map(r => [r.key, r])) : null;
  const layoutRects = planRects ? mainRects(planRects) : mRects;
  for (const lr of layoutRects) {
    const { w, h } = scaledFrameSize(lr.data.frame, scale);
    const activeR = mByKey ? mByKey.get(lr.key) : lr;
    if (!activeR) {
      // Reserve shelf slot for a dropped planned variant so subsequent packs
      // keep their exact simulated coordinates (shelf packing is non-monotonic).
      shelfPlace(st, w, h, atlasW);
      continue;
    }
    const srcRect = resolveMain(activeR, w, h);
    if (!srcRect) return false;
    const pos = shelfPlace(st, w, h, atlasW);
    if (pos.x + w > atlasW || pos.y + h > atlasH) {
      if (warnOnOverflow) warnCapacityOnce();
      return false;
    }
    planned.push({ r: activeR, srcRect, x: pos.x, y: pos.y, w, h });
  }

  const plannedTop = [];
  if (topAtlasCtx) {
    const existingSlots = defer ? (pendingSlots.get(cfgId) ?? []) : (sheetSlots.get(cfgId) ?? []);
    for (const r of rects) {
      if (!r.isTop) continue;
      const slot = planned.find(p => p.r.key === r.variant) ?? existingSlots.find(s => s.key === r.variant);
      const topRect = resolveTop(r, slot);
      if (topRect === false) return false;
      if (!topRect || !slot) continue;
      if (slot.y + slot.h > topAtlasCanvas.height) {
        if (warnOnOverflow) warnCapacityOnce();
        return false;
      }
      plannedTop.push({ variant: r.variant, topRect, slot });
    }
  }

  Object.assign(pack, st);
  const slots = [];
  for (const { r, srcRect, x, y, w: dw, h: dh } of planned) {
    atlasCtx.drawImage(srcRect.src, srcRect.sx, srcRect.sy, srcRect.sw, srcRect.sh, x, y, dw, dh);
    registerAtlasSlot(r, x, y, dw, dh, defer);
    slots.push({ key: r.key, x, y, w: dw, h: dh });
  }
  recordPackSlots(cfgId, slots, { append, defer });

  if (plannedTop.length) {
    const topSet = defer ? pendingTopVariants : bakedTopVariants;
    for (const { variant, topRect, slot } of plannedTop) {
      topAtlasCtx.drawImage(topRect.src, topRect.sx, topRect.sy, topRect.sw, topRect.sh,
        slot.x, slot.y, slot.w, slot.h);
      topSet.add(variant);
    }
  }
  return true;
}

/** Draw a pack's given frames from its full spritesheet texture into the atlas. */
function bakeSheetPixels(cfgId, tex, rects, { append = false, defer = false, plannedRects: planRects = null } = {}) {
  if (!sheetSources.get(cfgId) || !textureUsable(tex)) return false;
  const source = tex.baseTexture.resource.source;
  return bakePlannedRects(
    cfgId,
    rects,
    (r) => {
      const fr = r.data.frame;
      return { src: source, sx: fr.x, sy: fr.y, sw: fr.w, sh: fr.h };
    },
    (r) => {
      const overlayTex = r.imageOverride ? topImageTexture(r.imageOverride) : null;
      if (r.imageOverride && !overlayTex) return null;
      const fr = r.data.frame;
      return { src: (overlayTex ?? tex).baseTexture.resource.source, sx: fr.x, sy: fr.y, sw: fr.w, sh: fr.h };
    },
    { append, defer, plannedRects: planRects }
  );
}

/**
 * Fast rebuild path: copy an already-baked pack's pixels straight from
 * `retiredAtlas.canvas` (and `retiredAtlas.topCanvas`) in ~0.1ms without
 * re-decoding its spritesheet. Refuses on missing frames, upscaling, or missing overlays.
 */
function blitPackFromRetired(cfgId, rects, { defer = false, plannedRects: planRects = null } = {}) {
  if (!retiredAtlas?.canvas || !mainRects(rects).length) return false;
  const oldSlots = retiredAtlas.slots?.get(cfgId);
  if (!oldSlots?.length) return false;
  const oldByKey = new Map(oldSlots.map(s => [s.key, s]));

  return bakePlannedRects(
    cfgId,
    rects,
    (r, dw, dh) => {
      const old = oldByKey.get(r.key);
      if (!old || old.w < dw || old.h < dh) return null;
      return { src: retiredAtlas.canvas, sx: old.x, sy: old.y, sw: old.w, sh: old.h };
    },
    (r, slot) => {
      if (!retiredAtlas.topCanvas) return false;
      if (!retiredAtlas.bakedTopVariants?.has(r.variant)) {
        // Standalone overlay image still inside its failure TTL: keep skipping it
        // during unrelated rebuilds instead of forcing a full-sheet re-decode.
        return (r.imageOverride && isTopImageFailed(r.imageOverride)) ? null : false;
      }
      const oldTop = oldByKey.get(r.variant);
      if (!oldTop || oldTop.y + oldTop.h > retiredAtlas.topCanvas.height) return false;
      if (!slot || slot.y + slot.h > topAtlasCanvas.height) return false;
      return { src: retiredAtlas.topCanvas, sx: oldTop.x, sy: oldTop.y, sw: oldTop.w, sh: oldTop.h };
    },
    { append: false, defer, warnOnOverflow: false, plannedRects: planRects }
  );
}

/** Build the deterministic ring-cache key for one size variant of a pack. */
function variantCacheKeyFor(cfgId, variantKey) {
  const src = sheetSources.get(cfgId);
  if (!src || !variantKey) return null;
  const imgUrl = sourceImgPath(cfgId);
  return buildVariantCacheKey(cfgId, variantKey, imgUrl, src.rects);
}

/** Save a pack's med-size variant strip into the background IndexedDB cache. */
function cachePackMedStripFromImages(cfgId, mainSource, topSourceLookup = null) {
  const src = sheetSources.get(cfgId);
  if (!src || !mainSource) return false;
  const medVariant = resolveVariantKey(cfgId, 1);
  if (!medVariant) return false;
  const cacheKey = variantCacheKeyFor(cfgId, medVariant);
  if (!cacheKey) return false;
  const vRects = src.rects.filter(r => r.variant === medVariant);
  return cacheVariantStripFromSources(cacheKey, vRects, mainSource, topSourceLookup);
}

/** Save a pack's med-size variant strip from already-loaded PIXI textures. */
function cachePackMedStripFromTextures(cfgId, tex) {
  if (!textureUsable(tex)) return false;
  const mainSource = tex.baseTexture?.resource?.source;
  if (!mainSource) return false;
  return cachePackMedStripFromImages(cfgId, mainSource, (r) => {
    const ov = r.imageOverride ? topImageTexture(r.imageOverride) : null;
    return ov?.baseTexture?.resource?.source ?? null;
  });
}

/**
 * Attempt to load pre-cropped lossless PNG strips for every size variant in
 * `rects`. Returns null on any miss (or oversized gargantuan variant) so
 * callers seamlessly fall back to loading the full spritesheet.
 */
async function loadCachedStripsForRects(cfgId, rects) {
  if (!rects?.length) return null;
  const variants = [...new Set(rects.map(r => r.variant).filter(Boolean))];
  if (!variants.length) return null;

  const keyed = [];
  for (const v of variants) {
    const key = variantCacheKeyFor(cfgId, v);
    if (!key) return null;
    keyed.push({ variant: v, key });
  }

  const loaded = await Promise.all(keyed.map(k => takeCachedVariantStrip(k.key)));
  const stripsByVariant = new Map();
  let allHit = true;
  for (let i = 0; i < keyed.length; i++) {
    if (loaded[i]) stripsByVariant.set(keyed[i].variant, loaded[i]);
    else allHit = false;
  }
  const closeAll = () => {
    for (const s of stripsByVariant.values()) s?.close?.();
    stripsByVariant.clear();
  };
  if (!allHit) {
    closeAll();
    return null;
  }
  return { stripsByVariant, closeAll };
}

/** Draw a pack's frames into the atlas from pre-cropped variant strip bitmaps (ring-cache.mjs). */
function bakeSheetPixelsFromStrips(cfgId, stripsByVariant, rects, { append = false, defer = false, plannedRects: planRects = null } = {}) {
  if (!stripsByVariant?.size || !mainRects(rects).length) return false;
  return bakePlannedRects(
    cfgId,
    rects,
    (r) => {
      const strip = stripsByVariant.get(r.variant);
      const sl = strip?.slots?.[r.key];
      return (strip?.source && sl) ? { src: strip.source, sx: sl.x, sy: sl.y, sw: sl.w, sh: sl.h } : null;
    },
    (r) => {
      const strip = stripsByVariant.get(r.variant);
      const sl = strip?.slots?.[`top:${r.variant}`];
      return (strip?.source && sl) ? { src: strip.source, sx: sl.x, sy: sl.y, sw: sl.w, sh: sl.h } : false;
    },
    { append, defer, warnOnOverflow: false, plannedRects: planRects }
  );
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
    setPixiFrameCache(key, tex);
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
        if (!oldFrames[key]) clearPixiFrameCache(key);
      }
      installSheetCache(old.sheet);
      ensureSheetFramesCached(old.sheet, old.baseTexture);
      pendingGenerationSwap = true;
      const unused = rollbackUncommittedAtlas({ destroy: false });
      topLayerClasses?.setTopAtlas(topAtlasBaseTexture, computeTopScaleY(atlasBaseTexture, topAtlasBaseTexture));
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
      for (const key of deferredKeys) clearPixiFrameCache(key);
      deferredFrameTextures.clear();
      pendingSlots.clear();
      pendingTopVariants.clear();
      pendingScaleReport = null;
    }
    return false;
  }

  topLayerClasses?.setTopAtlas(topAtlasBaseTexture, computeTopScaleY(atlasBaseTexture, topAtlasBaseTexture));
  flushReportedScales(pendingScaleReport);
  pendingScaleReport = null;
  deferredFrameTextures.clear();
  // Frames that didn't make it into the new generation (evicted packs,
  // size variants no token resolves to) — drop their stale cache entries
  for (const keys of sheetFrameIds.values()) {
    for (const key of keys) {
      if (!atlasSheet.data.frames[key]) clearPixiFrameCache(key);
    }
  }
  sheetSlots.clear();
  bakedVariantsCache.clear();
  for (const [cfgId, slots] of pendingSlots) sheetSlots.set(cfgId, slots);
  pendingSlots.clear();
  bakedTopVariants.clear();
  for (const k of pendingTopVariants) bakedTopVariants.add(k);
  pendingTopVariants.clear();

  if (newlyBaked) {
    for (const cfgId of newlyBaked) {
      materialized.add(cfgId);
      failedSheets.delete(cfgId);
      stagedTextures.delete(cfgId);
      lastUsed.set(cfgId, Date.now());
      warnedNoWearers.delete(cfgId);
      if (!appliedScaleCaps.has(cfgId)) appliedScaleCaps.set(cfgId, packScaleCap(cfgId));
    }
  }
  if (unstage) {
    for (const cfgId of unstage) {
      stagedTextures.delete(cfgId);
      stagedStrips.delete(cfgId);
      scaleAssignments.delete(cfgId);
      appliedScaleCaps.delete(cfgId);
    }
  }
  if (fail) {
    for (const cfgId of fail) markFailed(cfgId);
  }
  if (finalizeUnload?.size) {
    for (const cfgId of finalizeUnload) {
      materialized.delete(cfgId);
      stagedTextures.delete(cfgId);
      stagedStrips.delete(cfgId);
      scaleAssignments.delete(cfgId);
      appliedScaleCaps.delete(cfgId);
      reportedScales.delete(cfgId);
      lastUsed.delete(cfgId);
      sheetSlots.delete(cfgId);
      bakedVariantsCache.delete(cfgId);
      pendingSlots.delete(cfgId);
    }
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
async function bakeWhenRoom(cfgId, getRects, bake, { allowReplan = true, reason = "", warnOnFail = true } = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    while (rebuildInProgress) await rebuildPromise;
    // ---- synchronous from here until the next await ----
    if (isFailed(cfgId)) return false;
    const rects = getRects();
    if (!rects.length) return "deferred";
    if (packFitsAtlas(cfgId, packScale(cfgId), rects)) return bake(rects);
    if (!allowReplan) break;
    await rebuildWithNewPlan(reason || `make room for "${cfgId}"`);
  }
  if (warnOnFail) warnCapacityOnce();
  return false;
}

/**
 * Bake frames for `cfgId`, trying the lossless IndexedDB/hover strip cache first
 * and falling back to loading the full spritesheet on miss or newly arrived variants.
 */
async function bakeWithStripFallback(cfgId, initialRects, {
  getRects,
  appendMode = false,
  markMaterialized = false,
  allowReplan = true,
  reason = ""
} = {}) {
  const cachedStrips = await loadCachedStripsForRects(cfgId, initialRects);
  let result;
  let stripMiss = false;
  try {
    if (cachedStrips) {
      stagedStrips.set(cfgId, cachedStrips);
      result = await bakeWhenRoom(cfgId, getRects, (rects) => {
        const append = appendMode || materialized.has(cfgId);
        if (!bakeSheetPixelsFromStrips(cfgId, cachedStrips.stripsByVariant, rects, { append })) {
          stripMiss = true;
          return false;
        }
        if (markMaterialized) {
          materialized.add(cfgId);
          failedSheets.delete(cfgId);
          if (!appliedScaleCaps.has(cfgId)) appliedScaleCaps.set(cfgId, packScaleCap(cfgId));
        }
        return true;
      }, { allowReplan, reason, warnOnFail: false });
      stagedStrips.delete(cfgId);
    }

    if (!cachedStrips || stripMiss) {
      const [tex] = await Promise.all([loadSourceTexture(cfgId), ensureTopImages(cfgId)]);
      stagedTextures.set(cfgId, tex);
      result = await bakeWhenRoom(cfgId, getRects, (rects) => {
        const append = appendMode || materialized.has(cfgId);
        if (!bakeSheetPixels(cfgId, tex, rects, { append })) return false;
        if (markMaterialized) {
          materialized.add(cfgId);
          failedSheets.delete(cfgId);
          stagedTextures.delete(cfgId);
          if (!appliedScaleCaps.has(cfgId)) appliedScaleCaps.set(cfgId, packScaleCap(cfgId));
        }
        return true;
      }, { allowReplan, reason });
      cachePackMedStripFromTextures(cfgId, tex);
      stagedTextures.delete(cfgId);
    }
  } finally {
    stagedStrips.delete(cfgId);
    cachedStrips?.closeAll?.();
  }
  return result;
}

function updateLiveAtlasTextures() {
  if (pendingGenerationSwap) return;
  activeAtlasBaseTexture()?.update();
  activeTopAtlasBaseTexture()?.update();
}

async function materializeSheet(cfgId, { allowReplan = true } = {}) {
  if (materialized.has(cfgId)) return true;
  if (isFailed(cfgId)) return false;
  if (pendingSheets.has(cfgId)) return pendingSheets.get(cfgId);

  const src = sheetSources.get(cfgId);
  if (!src || !atlasCtx) {
    console.warn(`${MODULE_ID} | cannot bake "${cfgId}": ${!src ? "pack is not indexed (its sheet failed to load at startup)" : "atlas is not created yet"}`);
    markFailed(cfgId);
    return false;
  }

  const initialRects = bakeRects(cfgId);
  if (!initialRects.length) {
    if (!warnedNoWearers.has(cfgId)) {
      warnedNoWearers.add(cfgId);
      console.log(`${MODULE_ID} | "${cfgId}" has no wearers yet — bake deferred until a token (or open preview) wears it`);
    }
    return "deferred";
  }

  // Defer job start by one microtask so `pendingSheets.set(cfgId, job)` is
  // always committed before `finally` can run (prevents a synchronous return or
  // throw from stranding `cfgId` in `pendingSheets` forever).
  const job = Promise.resolve().then(async () => {
    try {
      const result = await bakeWithStripFallback(cfgId, initialRects, {
        getRects: () => (materialized.has(cfgId) ? missingRects(cfgId) : bakeRects(cfgId)),
        markMaterialized: true,
        allowReplan,
        reason: `make room for "${cfgId}"`
      });
      if (result === "deferred") {
        if (materialized.has(cfgId) && !missingRects(cfgId).length) {
          failedSheets.delete(cfgId);
          stagedTextures.delete(cfgId);
          if (pendingSheets.get(cfgId) === job) pendingSheets.delete(cfgId);
          warnedNoWearers.delete(cfgId);
          console.log(`${MODULE_ID} | baked ring sheet "${cfgId}" (${sheetSlots.get(cfgId)?.length ?? 0} frames)`);
          return true;
        }
        stagedTextures.delete(cfgId);
        if (pendingSheets.get(cfgId) === job) pendingSheets.delete(cfgId);
        return "deferred";
      }
      if (result !== true) {
        stagedTextures.delete(cfgId);
        if (pendingSheets.get(cfgId) === job) pendingSheets.delete(cfgId);
        if (materialized.has(cfgId)) return true;
        markFailed(cfgId);
        return false;
      }

      failedSheets.delete(cfgId);
      stagedTextures.delete(cfgId);
      if (pendingSheets.get(cfgId) === job) pendingSheets.delete(cfgId);
      lastUsed.set(cfgId, Date.now());
      updateLiveAtlasTextures();
      if (booted) {
        refreshUVs();
        // Frames just landed: every placed wearer that drew against the
        // world default while this bake was in flight must redraw onto them
        refreshPackWearers(cfgId);
      }
      warnedNoWearers.delete(cfgId);
      console.log(`${MODULE_ID} | baked ring sheet "${cfgId}" (${sheetSlots.get(cfgId)?.length ?? 0} frames)`);
      return true;
    } catch (e) {
      console.warn(`${MODULE_ID} | failed to bake ring sheet "${cfgId}"`, e);
      stagedTextures.delete(cfgId);
      if (pendingSheets.get(cfgId) === job) pendingSheets.delete(cfgId);
      if (materialized.has(cfgId)) return true;
      markFailed(cfgId);
      return false;
    } finally {
      stagedTextures.delete(cfgId);
      if (pendingSheets.get(cfgId) === job) pendingSheets.delete(cfgId);
      if (!variantJobs.has(cfgId) && !overlayRetryJobs.has(cfgId)) {
        releasePackTopImages(cfgId);
        releaseSourceTexture(cfgId);
        if (booted && ((cfgId !== worldConfigId && (!packHasWearers(cfgId) || isFailed(cfgId))
          && (materialized.has(cfgId) || plannedOrder.includes(cfgId)))
          || (appliedScaleCaps.has(cfgId) && appliedScaleCaps.get(cfgId) > packScaleCap(cfgId) + 1e-6)
          || hasUnusedVariants(cfgId))) {
          scheduleEviction("wearer left during bake");
        }
      }
    }
  });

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
  const job = Promise.resolve().then(async () => {
    let bakedAny = false;
    for (let pass = 0; pass < 3; pass++) {
      await waitForIdleAtlas();
      if (!materialized.has(cfgId)) {
        if (variantJobs.get(cfgId) === job) variantJobs.delete(cfgId);
        return materializeSheet(cfgId); // evicted meanwhile
      }
      // A larger token arrived: the pack's density cap rose above what the
      // current atlas was planned with — re-plan so its frames re-bake higher.
      // Compared against the cap recorded at plan time (not the assigned
      // scale) so budget degradation below the cap can't loop the rebuild.
      const capNow = packScaleCap(cfgId);
      if (capNow > (appliedScaleCaps.get(cfgId) ?? 1) + 1e-6) {
        const rebuilt = await rebuildWithNewPlan(`higher resolution needed for "${cfgId}"`);
        if (!rebuilt) return false;
        bakedAny = true;
        if (!materialized.has(cfgId)) continue;
        if (packScaleCap(cfgId) <= (appliedScaleCaps.get(cfgId) ?? 1) + 1e-6
          && !missingRects(cfgId).length) {
          return true;
        }
        continue;
      }
      const needRects = missingRects(cfgId);
      if (!needRects.length) return bakedAny ? true : "noop";
      const result = await bakeWithStripFallback(cfgId, needRects, {
        getRects: () => (materialized.has(cfgId) ? missingRects(cfgId) : []),
        appendMode: true,
        reason: `make room for new ring size on "${cfgId}"`
      });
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
      updateLiveAtlasTextures();
      refreshUVs();
      refreshPackWearers(cfgId);
      console.log(`${MODULE_ID} | baked new ring frame(s) for "${cfgId}"`);
      if (packScaleCap(cfgId) <= (appliedScaleCaps.get(cfgId) ?? 1) + 1e-6
        && !missingRects(cfgId).length) {
        return true;
      }
    }
    return !missingRects(cfgId).length;
  }).catch(e => {
    console.warn(`${MODULE_ID} | failed to bake new ring size for "${cfgId}"`, e);
    return false;
  }).finally(() => {
    if (variantJobs.get(cfgId) === job) variantJobs.delete(cfgId);
    if (!pendingSheets.has(cfgId)) stagedTextures.delete(cfgId);
    if (!pendingSheets.has(cfgId) && !overlayRetryJobs.has(cfgId)) {
      releasePackTopImages(cfgId);
      releaseSourceTexture(cfgId);
      if (booted && ((cfgId !== worldConfigId && !packHasWearers(cfgId))
        || (appliedScaleCaps.has(cfgId) && appliedScaleCaps.get(cfgId) > packScaleCap(cfgId) + 1e-6)
        || hasUnusedVariants(cfgId))) {
        scheduleEviction("wearer left during variant bake");
      }
    }
  });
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
function tokensWearingCount(cfgId, wearers = sceneRingWearers()) {
  let n = 0;
  const seen = new Set();
  for (const t of wearers) {
    if (!ringShown(t) || effectivePackOf(t) !== cfgId) continue;
    const doc = tokenDocOf(t);
    const key = doc?.id || doc?.uuid || doc || t;
    if (seen.has(key)) continue;
    seen.add(key);
    n++;
  }
  return n;
}

/** Release an uncommitted first-generation atlas if activateFlow() aborts before booting. */
function cleanupUnbootedAtlas() {
  if (booted) return;
  topLayerClasses?.setTopAtlas(null);
  for (const key of megaSheetKeys()) {
    try { foundry.canvas?.TextureLoader?.unpinSource?.(key); } catch { /* noop */ }
  }
  const old = (atlasBaseTexture || topAtlasBaseTexture || atlasSheet || atlasCanvas || topAtlasCanvas)
    ? {
      canvas: atlasCanvas,
      topCanvas: topAtlasCanvas,
      sheet: atlasSheet,
      baseTexture: atlasBaseTexture,
      top: topAtlasBaseTexture
    }
    : null;
  if (atlasSheet?.data?.frames) {
    for (const key of Object.keys(atlasSheet.data.frames)) clearPixiFrameCache(key);
  }
  for (const key of megaSheetKeys()) {
    try { PIXI.Assets.cache.remove(key); } catch { /* noop */ }
    try {
      const pc = PIXI.Assets.loader?.promiseCache;
      if (pc && key in pc) delete pc[key];
    } catch { /* noop */ }
  }
  megaPromiseEntry = null;
  megaPromiseSheet = null;
  atlasCanvas = null;
  atlasCtx = null;
  atlasBaseTexture = null;
  atlasSheet = null;
  topAtlasCanvas = null;
  topAtlasCtx = null;
  topAtlasBaseTexture = null;
  topAtlasH = 0;
  materialized.clear();
  sheetSlots.clear();
  bakedVariantsCache.clear();
  bakedTopVariants.clear();
  if (old) destroyRetiredTextures(old, { immediate: true });
}

/** Restore the previous atlas generation if a rebuild aborts before commit. */
function rollbackUncommittedAtlas({ destroy = true } = {}) {
  pendingSlots.clear();
  pendingTopVariants.clear();
  deferredFrameTextures.clear();
  pendingScaleReport = null;
  if (!pendingGenerationSwap || !retiredAtlas) {
    pendingGenerationSwap = false;
    return null;
  }
  const unused = {
    sheet: atlasSheet,
    baseTexture: atlasBaseTexture,
    top: topAtlasBaseTexture,
    canvas: atlasCanvas,
    topCanvas: topAtlasCanvas
  };
  atlasCanvas = retiredAtlas.canvas;
  atlasCtx = retiredAtlas.ctx;
  atlasBaseTexture = retiredAtlas.baseTexture;
  atlasSheet = retiredAtlas.sheet;
  topAtlasCanvas = retiredAtlas.topCanvas;
  topAtlasCtx = retiredAtlas.topCtx;
  topAtlasBaseTexture = retiredAtlas.top;
  topAtlasH = retiredAtlas.topH ?? topAtlasCanvas?.height ?? 0;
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
  const touchedPacks = new Set();
  const job = (async () => {
    try {
      atlasSheet.data.frames = {};
      pendingSlots.clear();
      pendingTopVariants.clear();
      deferredFrameTextures.clear();
      const newlyBaked = new Set();
      const toUnload = new Set();
      const toUnstage = new Set();
      const toFail = new Set();
      if (evict) {
        for (const id of evict) {
          if (materialized.has(id)) {
            toUnload.add(id);
            touchedPacks.add(id);
          }
        }
      }

      // Advance the shelf cursor past a planned pack's simulated main rects
      // when that pack is skipped or fails mid-rebuild, preventing non-monotonic
      // shelf reflow from pushing later packs past `topAtlasH` or `atlasH`.
      const reservePlannedPack = (cfgId) => {
        const pRects = plannedRects.get(cfgId);
        if (!pRects?.length) return;
        const scale = packScale(cfgId);
        for (const r of mainRects(pRects)) {
          const { w, h } = scaledFrameSize(r.data.frame, scale);
          shelfPlace(pack, w, h, atlasW);
        }
      };

      // Walk only `plannedOrder` so dropped planned packs still reserve their
      // simulated shelf slots; unplanned packs staged mid-rebuild stay outside
      // this pass and are placed/replanned cleanly by `bakeWhenRoom` after commit.
      const isReadyPack = id => !toUnload.has(id)
        && !isFailed(id)
        && (materialized.has(id) || stagedTextures.has(id) || stagedStrips.has(id));
      const order = [...plannedOrder];

      for (const cfgId of order) {
        if (!isReadyPack(cfgId)) {
          reservePlannedPack(cfgId);
          continue;
        }
        const wasMaterialized = materialized.has(cfgId);
        if (!wasMaterialized && !stagedTextures.has(cfgId) && !stagedStrips.has(cfgId)) {
          reservePlannedPack(cfgId);
          continue;
        }
        if (!sheetSources.has(cfgId)) {
          touchedPacks.add(cfgId);
          if (wasMaterialized) toUnload.add(cfgId);
          else toUnstage.add(cfgId);
          reservePlannedPack(cfgId);
          continue;
        }
        const liveRects = bakeRects(cfgId);
        // A non-world pack whose last wearer disappeared while the rebuild was
        // loading textures has nothing left to bake — defer eviction to commit
        // instead of mutating live state mid-rebuild.
        if (!liveRects.length && cfgId !== worldConfigId) {
          touchedPacks.add(cfgId);
          if (materialized.has(cfgId)) toUnload.add(cfgId);
          else toUnstage.add(cfgId);
          reservePlannedPack(cfgId);
          continue;
        }
        // Bake at most the variants createAtlas() planned for (filtering out
        // variants no longer needed), so a larger token placed mid-rebuild
        // cannot overflow the planned canvas; any newly arrived variants are
        // topped up after commitAtlas().
        const planned = plannedRects.get(cfgId);
        let rects = liveRects;
        if (planned) {
          const liveVariants = new Set(liveRects.map(r => r.variant));
          const intersection = planned.filter(r => liveVariants.has(r.variant));
          rects = intersection.length ? intersection : (wasMaterialized ? planned : []);
        }
        if (!rects.length) {
          if (cfgId !== worldConfigId) {
            touchedPacks.add(cfgId);
            if (wasMaterialized) toUnload.add(cfgId);
            else toUnstage.add(cfgId);
          }
          reservePlannedPack(cfgId);
          continue;
        }
        const planOpt = planned ?? null;

        // 1. Ultra-fast path (~0.1ms): copy already-baked slots straight from
        // retiredAtlas without touching network, IDB, or WebP decoders.
        if (wasMaterialized && blitPackFromRetired(cfgId, rects, { defer: true, plannedRects: planOpt })) {
          continue;
        }

        // 2. Fast path (~0.2ms): pack was staged with pre-cropped strips by
        // materializeSheet / ensureVariantsFor.
        const stagedStrip = stagedStrips.get(cfgId);
        if (stagedStrip && bakeSheetPixelsFromStrips(cfgId, stagedStrip.stripsByVariant, rects, { defer: true, plannedRects: planOpt })) {
          if (!materialized.has(cfgId)) newlyBaked.add(cfgId);
          continue;
        }

        // 3. Cached strip path (~4-12ms): load lossless PNG strip from IDB.
        const cachedStrip = await loadCachedStripsForRects(cfgId, rects);
        if (cachedStrip) {
          try {
            if (!materialized.has(cfgId) && !stagedTextures.has(cfgId) && !stagedStrips.has(cfgId)) {
              reservePlannedPack(cfgId);
              continue;
            }
            if (bakeSheetPixelsFromStrips(cfgId, cachedStrip.stripsByVariant, rects, { defer: true, plannedRects: planOpt })) {
              if (!materialized.has(cfgId)) newlyBaked.add(cfgId);
              continue;
            }
          } finally {
            cachedStrip.closeAll();
          }
        }

        // 4. Full spritesheet fallback (upscale or cold uncached pack).
        touchedPacks.add(cfgId);
        let tex;
        try {
          const [loadedTex] = await Promise.all([loadSourceTexture(cfgId), ensureTopImages(cfgId)]);
          tex = loadedTex;
        } catch (e) {
          console.warn(`${MODULE_ID} | rebuild: cannot reload "${cfgId}", dropping`, e);
          if (cfgId !== worldConfigId) {
            toFail.add(cfgId);
            if (wasMaterialized) toUnload.add(cfgId);
            else toUnstage.add(cfgId);
          }
          reservePlannedPack(cfgId);
          continue;
        }
        if (!materialized.has(cfgId) && !stagedTextures.has(cfgId) && !stagedStrips.has(cfgId)) {
          reservePlannedPack(cfgId);
          continue;
        }
        if (!bakeSheetPixels(cfgId, tex, rects, { defer: true, plannedRects: planOpt })) {
          if (cfgId !== worldConfigId) {
            toFail.add(cfgId);
            if (materialized.has(cfgId)) toUnload.add(cfgId);
            else toUnstage.add(cfgId);
          }
          reservePlannedPack(cfgId);
          continue;
        }
        cachePackMedStripFromTextures(cfgId, tex);
        if (!materialized.has(cfgId)) newlyBaked.add(cfgId);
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
    const toRelease = new Set([...touchedPacks, ...deferredReleasePacks]);
    deferredReleasePacks.clear();
    for (const cfgId of toRelease) {
      if (!pendingSheets.has(cfgId) && !variantJobs.has(cfgId) && !overlayRetryJobs.has(cfgId) && !stagedTextures.has(cfgId)) {
        releasePackTopImages(cfgId);
        releaseSourceTexture(cfgId);
      }
    }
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
    && !overlayRetryJobs.has(id)
    && !packHasWearers(id, wearers));
  // Demand can also shrink without a pack leaving: a token got smaller (or a
  // larger wearer left while a smaller one still wears the pack), so its
  // needed size variants or density cap dropped below what was baked
  const victimSet = new Set(victims);
  const overshot = [...materialized.keys()].filter(id =>
    !victimSet.has(id)
    && !pendingSheets.has(id)
    && !variantJobs.has(id)
    && !overlayRetryJobs.has(id)
    && ((appliedScaleCaps.has(id) && appliedScaleCaps.get(id) > packScaleCap(id, undefined, wearers) + 1e-6)
      || hasUnusedVariants(id, wearers)));
  // A pack that triggered a wider/taller plan while pending and then lost its
  // wearers before materializing leaves empty space reserved in `plannedOrder`.
  const stalePlanned = plannedOrder.filter(id =>
    id !== worldConfigId
    && !materialized.has(id)
    && !pendingSheets.has(id)
    && !variantJobs.has(id)
    && !overlayRetryJobs.has(id)
    && (!packHasWearers(id, wearers) || isFailed(id)));
  if (!victims.length && !overshot.length && !stalePlanned.length) return;
  // Re-plan instead of plain rebuild: freed budget steps remaining packs
  // back up toward their start quality and shrinks the atlas. Victims stay
  // live in the current atlas until commitAtlas() succeeds so a failed
  // createAtlas() or rolled-back rebuild cannot corrupt live caches.
  const reasonParts = [];
  if (victims.length) reasonParts.push(`evicted ${victims.join(", ")}`);
  if (overshot.length) reasonParts.push(`demand shrank for ${overshot.join(", ")}`);
  if (stalePlanned.length) reasonParts.push(`compacted unused plan for ${stalePlanned.join(", ")}`);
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

function cachedSourceTexture(cfgId) {
  const staged = stagedTextures.get(cfgId);
  if (textureUsable(staged)) return staged;
  const path = sheetSources.get(cfgId)?.imgPath;
  if (!path) return null;
  try {
    const bust = foundry.utils.getCacheBustURL?.(path);
    const cached = PIXI.Assets.cache.has(path)
      ? PIXI.Assets.cache.get(path)
      : (bust && PIXI.Assets.cache.has(bust) ? PIXI.Assets.cache.get(bust) : null);
    return textureUsable(cached) ? cached : null;
  } catch {
    return null;
  }
}

/** Snapshot of module internals as plain data (safe to call at any time). */
function buildStatus() {
  const atlasPx = atlasW * atlasH;
  const overlayPx = topAtlasCtx ? (atlasW * topAtlasH) : 0;
  let slotPx = 0, slotCount = 0;
  for (const slots of sheetSlots.values()) {
    slotCount += slots.length;
    for (const s of slots) slotPx += s.w * s.h;
  }
  const wearers = sceneRingWearers();
  const rawInUse = planningSet();
  const rectsById = new Map(rawInUse.map(id => [id, bakeRects(id)]));
  const inUse = bakeOrder(rawInUse, rectsById);
  const capById = new Map([...sheetFrameIds.keys()].map(id => [id, packScaleCap(id, undefined, wearers)]));
  const plannedPx = atlasCtx ? simulateLayout(atlasW, inUse, id => scaleAssignments.get(id) ?? capById.get(id) ?? 1, rectsById).height : 0;
  const fullQualityPx = atlasCtx ? simulateLayout(atlasW, inUse, id => capById.get(id) ?? 1, rectsById).height : 0;

  const packList = [...sheetFrameIds.keys()].map(cfgId => {
    const tex = cachedSourceTexture(cfgId);
    const startScale = capById.get(cfgId) ?? 1;
    const scale = scaleAssignments.get(cfgId) ?? startScale;
    return {
      id: cfgId,
      label: packLabel(cfgId),
      state: packState(cfgId),
      scale: +scale.toFixed(2),
      startScale: +startScale.toFixed(2),
      planned: scaleAssignments.has(cfgId),
      frames: sheetFrameIds.get(cfgId)?.size ?? 0,
      topFrames: [...(sheetFrameIds.get(cfgId) ?? [])].filter(k => k.endsWith("-top")).length,
      bakedSlots: sheetSlots.get(cfgId)?.length ?? 0,
      variants: variantLabel(cfgId),
      variantsAll: sheetSources.get(cfgId)?.variantCount ?? 0,
      cap: Math.round(100 * startScale),
      tokens: tokensWearingCount(cfgId, wearers),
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
      overlayAtlasH: topAtlasCtx ? topAtlasH : 0,
      gpuMaxTextureSize: getMaxTextureSize(),
      sizeLimit: atlasMaxSide(),
      megabytes: +((atlasPx + overlayPx) * 4 / (1024 * 1024)).toFixed(1),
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
  console.log(`atlas: ${s.atlas.w}x${s.atlas.h}px${s.atlas.overlayAtlas ? ` + overlay ${s.atlas.w}x${s.atlas.overlayAtlasH}px` : ""} = ${s.atlas.megabytes} MB, ` +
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

/** Standalone overlay rects (`imageOverride`) whose main variant is baked in
 * the active atlas but whose top-layer pixels are missing from `bakedTopVariants`. */
function missingOverlayRects(cfgId) {
  if (!topAtlasCtx || !materialized.has(cfgId)) return [];
  const src = sheetSources.get(cfgId);
  if (!src) return [];
  const bakedKeys = new Set((sheetSlots.get(cfgId) ?? []).map(s => s.key));
  return src.rects.filter(r =>
    r.isTop && r.imageOverride && bakedKeys.has(r.variant) && !bakedTopVariants.has(r.variant)
  );
}

/** Retry loading and baking missing standalone overlay images for an already-materialized pack. */
async function retryPackOverlays(cfgId) {
  if (overlayRetryJobs.has(cfgId)) return overlayRetryJobs.get(cfgId);

  const job = Promise.resolve().then(async () => {
    if (pendingSheets.has(cfgId)) await pendingSheets.get(cfgId).catch(() => {});
    if (variantJobs.has(cfgId)) await variantJobs.get(cfgId).catch(() => {});
    if (!missingOverlayRects(cfgId).length) return materialized.has(cfgId);
    await ensureTopImages(cfgId);
    while (rebuildInProgress) await rebuildPromise;
    if (!topAtlasCtx || !materialized.has(cfgId)) return false;
    const missing = missingOverlayRects(cfgId);
    if (!missing.length) return true;
    const slotByKey = new Map((sheetSlots.get(cfgId) ?? []).map(s => [s.key, s]));
    let drew = false;
    let allBaked = true;
    for (const r of missing) {
      const slot = slotByKey.get(r.variant);
      const ov = topImageTexture(r.imageOverride);
      if (!slot || !ov || slot.y + slot.h > topAtlasCanvas.height) {
        allBaked = false;
        continue;
      }
      const fr = r.data.frame;
      topAtlasCtx.drawImage(ov.baseTexture.resource.source, fr.x, fr.y, fr.w, fr.h,
        slot.x, slot.y, slot.w, slot.h);
      bakedTopVariants.add(r.variant);
      drew = true;
    }
    if (drew) {
      updateLiveAtlasTextures();
      if (booted) refreshPackWearers(cfgId);
    }
    return allBaked;
  }).finally(() => {
    if (overlayRetryJobs.get(cfgId) === job) overlayRetryJobs.delete(cfgId);
    if (!pendingSheets.has(cfgId) && !variantJobs.has(cfgId)) {
      stagedTextures.delete(cfgId);
      releasePackTopImages(cfgId);
      releaseSourceTexture(cfgId);
      if (booted && ((cfgId !== worldConfigId && !packHasWearers(cfgId))
        || (appliedScaleCaps.has(cfgId) && appliedScaleCaps.get(cfgId) > packScaleCap(cfgId) + 1e-6)
        || hasUnusedVariants(cfgId))) {
        scheduleEviction("wearer left during overlay retry");
      }
    }
  });
  overlayRetryJobs.set(cfgId, job);
  return job;
}

/** Forget packs that failed to bake and try them again (no reload needed). */
async function retryFailed({ quiet = false, allowReplan = true } = {}) {
  if (!atlasCtx) {
    if (!quiet) console.warn(`${MODULE_ID} | atlas not created yet`);
    return {};
  }
  const ids = [...failedSheets.keys()].filter(id => sheetSources.has(id));
  failedTopImages.clear();
  const overlayIds = [...materialized].filter(id => !ids.includes(id) && missingOverlayRects(id).length > 0);
  if (!ids.length && !overlayIds.length) {
    if (!quiet) console.log(`${MODULE_ID} | no failed packs to retry`);
    return {};
  }
  for (const id of ids) failedSheets.delete(id);
  capacityWarned = false;
  const results = {};
  for (const id of ids) results[id] = await materializeSheet(id, { allowReplan });
  for (const id of overlayIds) results[id] = await retryPackOverlays(id);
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

function resolvePackSource(cfgId, src = sheetSources.get(cfgId)) {
  const cfg = src?.config;
  const explicit = cfg?.source ?? cfg?.group;
  if (typeof explicit === "string" && explicit.trim()) return explicit.trim();

  const sheetSrc = String(src?.sheetSrc ?? globalThis.CONFIG?.Token?.ring?.getConfig?.(cfgId)?.spritesheet ?? "");
  const modMatch = sheetSrc.match(/(?:^|\/)modules\/([^/]+)\//);
  if (modMatch) {
    return game.modules?.get?.(modMatch[1])?.title || modMatch[1];
  }
  const sysMatch = sheetSrc.match(/(?:^|\/)systems\/([^/]+)\//);
  if (sysMatch) {
    return game.system?.id === sysMatch[1] ? (game.system.title || sysMatch[1]) : sysMatch[1];
  }
  if (sheetSrc.startsWith("canvas/tokens/") || cfgId === "coreSteel" || cfgId === "coreBronze") {
    return "Foundry VTT";
  }
  if (/^https?:\/\//i.test(sheetSrc)) {
    try {
      const host = new URL(sheetSrc).hostname.toLowerCase();
      if (host.includes("empyrea")) return "Empyrea";
      return host.replace(/^www\./, "");
    } catch { /* noop */ }
  }
  return game.i18n?.localize?.("MRINGS.GroupOther") || "Other";
}

/** Pick representative med/smallest variant rects for thumbnail generation. */
function pickThumbnailRects(cfgId) {
  const src = sheetSources.get(cfgId);
  if (!src?.rects?.length) return null;
  const baseKey = resolveVariantKey(cfgId, 1)
    ?? src.rects.find(r => !r.isTop && !r.key.endsWith("-bkg") && !r.key.endsWith("-msk") && !r.key.endsWith("-top"))?.key
    ?? null;
  if (!baseKey) return null;
  const ringR = src.rects.find(r => r.key === baseKey);
  if (!ringR) return null;
  const bkgR = src.rects.find(r => r.key === `${baseKey}-bkg`) ?? null;
  const topR = src.rects.find(r => r.isTop && r.variant === baseKey) ?? null;
  const imgUrl = src.imgPath ?? resolveSheetURL(src.metaImage, src.sheetSrc);
  return {
    baseKey,
    imgUrl,
    ringRect: ringR.data.frame,
    bkgRect: bkgR?.data?.frame ?? null,
    topRect: topR?.data?.frame ?? null,
    topImgUrl: topR?.imageOverride ?? null
  };
}

/**
 * Draw a baked pack's thumbnail directly from the active atlas canvases (zero
 * network fetch or source decoding). Calling with only `cfgId` checks whether
 * a baked thumbnail is available without allocating a canvas.
 */
function drawBakedRingThumb(cfgId, targetCtx = null, size = 0) {
  const srcCanvas = pendingGenerationSwap ? retiredAtlas?.canvas : atlasCanvas;
  const slots = (pendingGenerationSwap ? retiredAtlas?.slots : sheetSlots)?.get(cfgId);
  if (!srcCanvas || !materialized.has(cfgId) || !slots?.length) return false;

  const baseKey = resolveVariantKey(cfgId, 1);
  // Only sample the exact med (`baseKey`) variant when known so a non-medium
  // baked slot (e.g. 2x2 large) is never cached in IDB under `med`'s thumb key.
  const ringSlot = baseKey
    ? slots.find(s => s.key === baseKey)
    : slots.find(s => !s.key.endsWith("-bkg") && !s.key.endsWith("-msk") && !s.key.endsWith("-top"));
  if (!ringSlot) return false;
  if (size > 0 && (ringSlot.w < size || ringSlot.h < size)) return false;

  const srcTop = pendingGenerationSwap ? retiredAtlas?.topCanvas : topAtlasCanvas;
  const srcTopH = pendingGenerationSwap ? (retiredAtlas?.topH ?? 0) : topAtlasH;
  const topSet = pendingGenerationSwap ? retiredAtlas?.bakedTopVariants : bakedTopVariants;
  const expectsTop = Boolean(sheetSources.get(cfgId)?.rects?.some(r => r.isTop && r.variant === ringSlot.key));
  if (expectsTop && (!srcTop || !(srcTopH > 0) || ringSlot.y + ringSlot.h > srcTop.height || !topSet?.has(ringSlot.key))) {
    // Refuse incomplete overlay thumbnails so IndexedDB never caches a ring missing its top layer.
    return false;
  }
  if (!targetCtx) return true;

  const bkgSlot = slots.find(s => s.key === `${ringSlot.key}-bkg`) ?? null;

  targetCtx.clearRect(0, 0, size, size);
  const { offset, drawSize } = computeThumbDrawBox(size, sheetScale.get(cfgId));
  if (bkgSlot) {
    targetCtx.drawImage(srcCanvas, bkgSlot.x, bkgSlot.y, bkgSlot.w, bkgSlot.h, offset, offset, drawSize, drawSize);
  }
  targetCtx.drawImage(srcCanvas, ringSlot.x, ringSlot.y, ringSlot.w, ringSlot.h, offset, offset, drawSize, drawSize);

  if (expectsTop) {
    targetCtx.drawImage(srcTop, ringSlot.x, ringSlot.y, ringSlot.w, ringSlot.h, offset, offset, drawSize, drawSize);
  }
  return true;
}

/** Build structured pack descriptors for the visual Ring Gallery & grouped select. */
function getGalleryEntries() {
  const choices = getRingChoices({ indexedOnly: true });
  const entries = [];
  for (const [id, label] of Object.entries(choices)) {
    const src = sheetSources.get(id);
    const thumb = pickThumbnailRects(id);
    const medVariant = resolveVariantKey(id, 1);
    entries.push({
      id,
      label,
      source: resolvePackSource(id, src),
      hasOverlay: hasOverlayRects(src?.rects ?? []),
      scale: sheetScale.get(id) ?? 1,
      medCacheKey: variantCacheKeyFor(id, medVariant),
      onSourceDecoded: (mainImg, topImg) => cachePackMedStripFromImages(
        id,
        mainImg,
        (r) => {
          if (topImg) return topImg;
          if (r.imageOverride && r.imageOverride === sourceImgPath(id)) return mainImg;
          return null;
        }
      ),
      thumb
    });
  }
  entries.sort((a, b) => a.label.localeCompare(b.label, game.i18n?.lang || undefined));
  return entries;
}

/** Ring pack that takes effect when a token or prototype leaves its own flag on Default (""). */
function resolveDefaultPackId(doc) {
  const isPlacedToken = doc?.documentName === "Token" && !doc.isPrototype;
  if (isPlacedToken) {
    const protoDoc = actorOf(previewOrigDoc(doc) ?? doc)?.prototypeToken ?? null;
    const protoId = protoDoc ? getOwnRingId(protoDoc) : null;
    if (protoId && sheetFrameIds.has(protoId)) return protoId;
  }
  return worldConfigId ?? null;
}

function registerApi() {
  const api = {
    status: printStatus,
    packs: () => buildStatus().packList,
    retryFailed: () => retryFailed(),
    evictNow: () => evictUnplaced("manual"),
    replan: () => (booted && atlasCtx ? replanAndRefresh("manual", { retryFailures: true }) : undefined),
    openGallery: (opts = {}) => {
      const standalone = !opts.ownerApp && !("onSelect" in opts);
      const nextOpts = {
        ...opts,
        getEntries: getGalleryEntries,
        drawBakedThumb: drawBakedRingThumb
      };
      if (standalone) {
        const controlled = globalThis.canvas?.tokens?.controlled ?? [];
        if (!("selectedId" in opts) && controlled.length) {
          const vals = new Set(controlled.map(t => normalizeRingValue(t.document?.getFlag?.(MODULE_ID, "ringAppearance")) || ""));
          if (vals.size === 1) nextOpts.selectedId = [...vals][0];
        }
        if (!("defaultPackId" in opts)) {
          const defVals = controlled.length
            ? new Set(controlled.map(t => resolveDefaultPackId(t.document) || ""))
            : null;
          nextOpts.defaultPackId = (defVals && defVals.size === 1 ? [...defVals][0] : null) || worldConfigId || null;
        }
        nextOpts.onSelect = (ringId) => {
          const byScene = new Map();
          for (const t of globalThis.canvas?.tokens?.controlled ?? []) {
            const doc = t.document;
            if (!doc?.isOwner || !doc.parent || !doc.id) continue;
            let list = byScene.get(doc.parent);
            if (!list) { list = []; byScene.set(doc.parent, list); }
            list.push({ _id: doc.id, [FLAG_PATH]: ringId ?? "" });
          }
          for (const [scene, updates] of byScene) {
            scene.updateEmbeddedDocuments("Token", updates).catch(err =>
              console.warn(`${MODULE_ID} | failed to apply ring from gallery:`, err)
            );
          }
        };
      }
      return openRingGallery(nextOpts);
    }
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
    moduleContext.allowed = null;
    moduleContext.renderPack = null;
  }
}

function docRenderKey(token) {
  const doc = tokenDocOf(token);
  return doc?.uuid || doc?.id || null;
}

function recordRenderedPack(token, packId) {
  if (!token || !packId) return;
  lastRenderedPackOf.set(token, packId);
  // Config/drag previews must not overwrite the real token's fallback pack.
  if (token._previewType === "config" || token.isPreview) return;
  const key = docRenderKey(token);
  if (key) {
    if (lastRenderedPackByDoc.size > 500 && !lastRenderedPackByDoc.has(key)) {
      lastRenderedPackByDoc.clear();
    }
    lastRenderedPackByDoc.set(key, packId);
  }
}

function getLastRenderedPack(token) {
  if (!token) return null;
  const direct = lastRenderedPackOf.get(token);
  if (direct) return direct;
  const key = docRenderKey(token);
  return key ? (lastRenderedPackByDoc.get(key) ?? null) : null;
}

/** Render with the world pack's baked frames (fallback while the token's own
 * pack is unavailable). */
function useWorldFallback() {
  const worldBaked = worldConfigId ? bakedVariantsOf(worldConfigId) : null;
  if (worldBaked?.size) {
    moduleContext.allowed = worldBaked;
    moduleContext.renderPack = worldConfigId;
  } else {
    moduleContext.allowed = null;
    moduleContext.renderPack = null;
  }
}

/**
 * While a newly selected ring pack is still baking asynchronously, keep
 * displaying the token's previously rendered baked ring instead of flashing
 * the world default ring for a few frames. Falls back to the world pack for
 * unknown/failed packs or when the previous pack is no longer baked.
 */
function usePendingOrWorldFallback(token, requestedId) {
  if (requestedId && sheetFrameIds.has(requestedId) && !isFailed(requestedId)) {
    const prevId = getLastRenderedPack(token);
    if (prevId && prevId !== requestedId && materialized.has(prevId)) {
      const prevBaked = bakedVariantsOf(prevId);
      if (prevBaked.size) {
        const tData = foundry.canvas?.placeables?.tokens?.TokenRing?.texturesData;
        let drawable = !tData;
        if (tData) {
          for (const k of prevBaked) {
            if (tData[k]) { drawable = true; break; }
          }
        }
        if (drawable) {
          moduleContext.allowed = prevBaked;
          moduleContext.renderPack = prevId;
          return;
        }
      }
    }
  }
  useWorldFallback();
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
      moduleContext.allowed = have;
      moduleContext.renderPack = packId;
      recordRenderedPack(token, packId);
    } else {
      usePendingOrWorldFallback(token, rid);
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
    usePendingOrWorldFallback(token, rid);
    // Kick off lazy baking; this token redraws once the frames land. ALWAYS
    // attach — even when another wearer's bake is already pending or a
    // rebuild is running (materializeSheet waits behind both and dedupes
    // via pendingSheets). Skipping the attach here is what left tokens stuck
    // on the world default: only the token that happened to kick the bake
    // off ever redrawed when it completed.
    if (rid && booted && !isFailed(rid)) {
      if (!sheetFrameIds.has(rid)) {
        if (!warnedUnknownPacks.has(rid)) {
          warnedUnknownPacks.add(rid);
          console.warn(`${MODULE_ID} | token "${token?.name ?? "?"}" requests unknown ring pack "${rid}" — using world default`);
        }
        // Unregistered/removed packs cannot be baked and must not pollute failedSheets.
        if (!CONFIG.Token.ring?.getConfig?.(rid)) return;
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

const ringsInConfigure = new WeakSet();

/** Mirror Foundry v14's TokenRing##adjustScaleByFitMode multiplier for tokens without an explicit subject. */
function computeFitScaleRatio(token, fit, tw, th) {
  const longSide = Math.max(tw, th);
  const shortSide = Math.min(tw, th);
  if (!(longSide > 0 && shortSide > 0)) return 1;
  if (fit === "fill") return longSide / shortSide;
  const size = token?.document?.getSize?.();
  const baseWidth = Number(size?.width);
  const baseHeight = Number(size?.height);
  if (!(baseWidth > 0 && baseHeight > 0)) return 1;
  let meshScale;
  switch (fit) {
    case "cover": meshScale = Math.max(baseWidth / tw, baseHeight / th); break;
    case "width": meshScale = baseWidth / tw; break;
    case "height": meshScale = baseHeight / th; break;
    case "contain":
    default: meshScale = Math.min(baseWidth / tw, baseHeight / th); break;
  }
  const meshDiameter = longSide * meshScale;
  const ringDiameter = Math.min(baseWidth, baseHeight);
  const ratio = meshDiameter / ringDiameter;
  return (Number.isFinite(ratio) && ratio > 0) ? ratio : 1;
}

/** Fix Foundry v14's TokenRing#configureSize padding math when c0 < 1:
 * core computes `scalePadding = (1 - c0) * maxSideLength` in world grid
 * pixels instead of `((1 / effectiveC) - 1) * (longSide / 2)` in texture pixels,
 * clipping enlarged rings into a square box and mis-scaling them whenever
 * the texture resolution differs from the grid pixel size. Preserves core's
 * `#adjustScaleByFitMode` multiplier when `!hasDistinctSubjectTexture`. */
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

  const explicitSubject = Boolean(ring.token?.document?.hasDistinctSubjectTexture);
  const fit = opts?.fit ?? ring.token?.document?.texture?.fit ?? "contain";
  const fitRatio = explicitSubject ? 1 : computeFitScaleRatio(ring.token, fit, tw, th);
  const effectiveC = c0 * fitRatio;

  const padding = (longSide - shortSide) / 2;
  const paddingX = (tw < th) ? padding : 0;
  const paddingY = (tw > th) ? padding : 0;

  let scalePadding = 0;
  let scaleAdjustment = 1;
  if (effectiveC < 1) {
    scalePadding = ((1 / effectiveC) - 1) * (longSide / 2);
    ring.scaleCorrection = 1;
    scaleAdjustment = effectiveC;
  } else {
    ring.scaleCorrection = effectiveC;
  }

  mesh.paddingX = paddingX + scalePadding;
  mesh.paddingY = paddingY + scalePadding;

  const aspectRatioAdjustment = (shortSide / longSide) * scaleAdjustment;
  ring.scaleAdjustmentX = paddingX ? aspectRatioAdjustment : scaleAdjustment;
  ring.scaleAdjustmentY = paddingY ? aspectRatioAdjustment : scaleAdjustment;

  const TokenRing = ring.constructor;
  const nullUvs = CONFIG.Token?.ring?.shaderClass?.nullUvs;
  ring.ringUVs = TokenRing.getTextureUVs(ring.ringName, ring.scaleCorrection) ?? nullUvs;
  ring.bkgUVs = TokenRing.getTextureUVs(ring.bkgName, ring.scaleCorrection) ?? nullUvs;
  ring.maskUVs = TokenRing.getTextureUVs(ring.maskName, ring.scaleCorrection) ?? nullUvs;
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
    // default ring/background colors in sync right here too, skipping when
    // already inside TokenRing#configure (which calls configureVisuals next).
    syncTopLayerBit(ring);
    if (!ringsInConfigure.has(ring)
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
  const picked = pickRingData(moduleContext.allowed, Number.isFinite(size) ? size : 1);
  if (picked) return { ...picked.ring, colorBand: foundry.utils.deepClone(picked.ring.colorBand) };
  return base;
}

/** NaN scaleCorrection (e.g. a config-preview clone whose subject texture
 * has not loaded yet) would scale UVs into NaN — a mesh that renders
 * nothing. Clamp to identity instead; it heals on the next draw. */
function safeScaleCorrection(scaleCorrection) {
  return Number.isFinite(scaleCorrection) ? scaleCorrection : 1;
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
        ringsInConfigure.add(this);
        try {
          applyDerivedSubjectVideo(this.token?.document, { origDoc: previewOrigDoc(this.token) });
          const result = wrapped(mesh);
          applySubjectVideo(this, mesh);
          return result;
        } finally {
          ringsInConfigure.delete(this);
        }
      }, "WRAPPER");

      reg(`${base}.prototype.clear`, function (wrapped, ...args) {
        destroySubjectVideo(this.token);
        return wrapped(...args);
      }, "WRAPPER");
    }

    if (foundry.documents?.TokenDocument?.prototype) {
      reg("foundry.documents.TokenDocument.prototype.hasDistinctSubjectTexture", function (wrapped) {
        const base = wrapped();
        const origDoc = previewOrigDoc(this);
        if ((this.hidden || origDoc?.hidden) && !game.user?.isGM) return base;
        const sv = getEffectiveSubjectVideo(this, { aeActor: origDoc ? actorOf(origDoc) : undefined });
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
        const docName = documentClass?.documentName;
        if (operation?.pack && (docName === "Actor" || docName === "Scene")) {
          return preloadCompendiumUpdateDocs(documentClass, operation)
            .catch(() => {})
            .then(() => {
              rewriteSubjectVideoOperation(documentClass, operation, "updates");
              return wrapped(documentClass, operation, user);
            });
        }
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

function syncDerivedSubjectVideosNow() {
  try {
    for (const a of game.actors ?? []) {
      if (a?.prototypeToken) applyDerivedSubjectVideo(a.prototypeToken);
    }
    for (const s of game.scenes ?? []) {
      for (const t of s?.tokens ?? []) applyDerivedSubjectVideo(t);
    }
  } catch { /* noop */ }
}

function installEarlyVideoPatches() {
  if (earlyVideoPatchesInstalled) return;
  if (typeof globalThis.libWrapper?.register !== "function") return;
  try {
    installEarlyVideoLibWrapperPatches();
    earlyVideoPatchesInstalled = true;
    // If patches registered after Game#initializeDocuments() (setup/ready fallback),
    // backfill derived subjectVideo on already-initialized actors & scene tokens.
    if (game?.actors?.size || game?.scenes?.size) syncDerivedSubjectVideosNow();
    console.log(`${MODULE_ID} | early video patches installed via libWrapper`);
  } catch (e) {
    console.error(`${MODULE_ID} | early video libWrapper registration failed`, e);
  }
}

Hooks.once("init", installEarlyVideoPatches);
Hooks.once("setup", installEarlyVideoPatches);
Hooks.once("ready", installEarlyVideoPatches);

function stripEmptyRingFlagOnCreate(doc, prefix = "") {
  const container = prefix ? doc?._source?.[prefix] : doc?._source;
  const ownRing = foundry.utils.getProperty(container, FLAG_PATH);
  if (ownRing === undefined || normalizeRingValue(ownRing) !== "") return;
  const ForcedDeletion = globalThis.foundry?.data?.operators?.ForcedDeletion;
  if (typeof ForcedDeletion !== "function") return;
  const modObj = container?.flags?.[MODULE_ID];
  const onlyRingKey = Boolean(
    modObj && typeof modObj === "object"
    && Object.keys(modObj).every(k => k === "ringAppearance")
  );
  const delPath = onlyRingKey
    ? (prefix ? `${prefix}.flags.${MODULE_ID}` : `flags.${MODULE_ID}`)
    : (prefix ? `${prefix}.${FLAG_PATH}` : FLAG_PATH);
  doc.updateSource({ [delPath]: new ForcedDeletion() });
}

// Backstop for other modules mutating `ring.subject.texture` inside preUpdate/preCreate hooks
Hooks.on("preUpdateToken", (doc, changes, options) => {
  const nonRecursive = options?.recursive === false;
  rewriteSubjectVideoInPayload(changes, { doc, isCreate: nonRecursive, preserveExistingFlags: nonRecursive && Boolean(doc) });
  rewriteEmptyRingAppearanceInPayload(changes, { doc, isCreate: nonRecursive, preserveRoot: nonRecursive });
});
Hooks.on("preUpdateActor", (actor, changes, options) => {
  const proto = actor?.prototypeToken ?? null;
  const nonRecursive = options?.recursive === false;
  rewriteSubjectVideoInPayload(changes, { prefix: "prototypeToken", doc: proto, isCreate: nonRecursive });
  rewriteEmptyRingAppearanceInPayload(changes, { prefix: "prototypeToken", doc: proto, isCreate: nonRecursive, preserveRoot: nonRecursive });
});
Hooks.on("preUpdateScene", (scene, changes, options) => {
  const { tokens: rawTokens, replaced } = extractSceneTokensUpdate(changes);
  const tokensReplaced = options?.recursive === false || replaced;
  if (!Array.isArray(rawTokens)) return;
  for (const tok of rawTokens) {
    if (!tok || typeof tok !== "object") continue;
    const existingDoc = (!tokensReplaced && tok?._id) ? (scene?.tokens?.get?.(tok._id) ?? null) : null;
    const tokCreate = tokensReplaced || !existingDoc;
    rewriteSubjectVideoInPayload(tok, { doc: existingDoc, isCreate: tokCreate });
    rewriteEmptyRingAppearanceInPayload(tok, { doc: existingDoc, isCreate: tokCreate });
  }
});
Hooks.on("preCreateScene", (scene) => {
  for (const tokDoc of scene?.tokens ?? []) {
    if (typeof tokDoc?.updateSource !== "function") continue;
    const srcVal = tokDoc._source?.ring?.subject?.texture;
    if (typeof srcVal === "string" && hasVideoExtension(srcVal)) {
      tokDoc.updateSource({ "ring.subject.texture": null, [SUBJECT_VIDEO_FLAG_PATH]: srcVal.trim() });
    }
    stripEmptyRingFlagOnCreate(tokDoc);
  }
});
Hooks.on("preCreateToken", (doc, data) => {
  const srcVal = doc?._source?.ring?.subject?.texture;
  if (typeof srcVal === "string" && hasVideoExtension(srcVal)) {
    doc.updateSource({ "ring.subject.texture": null, [SUBJECT_VIDEO_FLAG_PATH]: srcVal.trim() });
  } else if (srcVal == null) {
    const found = findPayloadPath(data, ["ring", "subject", "texture"], { unwrapReplacement: true });
    const rawVal = found ? unwrapOperatorValue(found.value) : undefined;
    if (typeof rawVal === "string" && hasVideoExtension(rawVal)) {
      doc.updateSource({ "ring.subject.texture": null, [SUBJECT_VIDEO_FLAG_PATH]: rawVal.trim() });
    }
  }
  stripEmptyRingFlagOnCreate(doc);
});
Hooks.on("preCreateActor", (actor, data) => {
  const srcVal = actor?._source?.prototypeToken?.ring?.subject?.texture;
  if (typeof srcVal === "string" && hasVideoExtension(srcVal)) {
    actor.updateSource({ "prototypeToken.ring.subject.texture": null, [`prototypeToken.${SUBJECT_VIDEO_FLAG_PATH}`]: srcVal.trim() });
  } else if (srcVal == null) {
    const found = findPayloadPath(data, ["prototypeToken", "ring", "subject", "texture"], { unwrapReplacement: true });
    const rawVal = found ? unwrapOperatorValue(found.value) : undefined;
    if (typeof rawVal === "string" && hasVideoExtension(rawVal)) {
      actor.updateSource({ "prototypeToken.ring.subject.texture": null, [`prototypeToken.${SUBJECT_VIDEO_FLAG_PATH}`]: rawVal.trim() });
    }
  }
  stripEmptyRingFlagOnCreate(actor, "prototypeToken");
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
    if (atlasSheet?.data?.frames) {
      for (const key of Object.keys(atlasSheet.data.frames)) clearPixiFrameCache(key);
    }
    failedSheets.delete(worldConfigId);
    failedTopImages.clear();
    materialized.clear();
    sheetSlots.clear();
    bakedVariantsCache.clear();
    bakedTopVariants.clear();
    pendingSlots.clear();
    pendingTopVariants.clear();
    deferredFrameTextures.clear();
    stagedTextures.clear();
    stagedStrips.clear();

    createAtlas();

    // Bake the world-default sheet first — everything falls back to it
    const worldBaked = await materializeSheet(worldConfigId);
    if (worldBaked !== true) {
      ui.notifications.warn(game.i18n.localize("MRINGS.WarnBuildFailed"));
      return; // stay on native config
    }

    installPatches();
    if (!featureOK || !wrappersInstalled) {
      if (featureOK && !wrappersInstalled) {
        ui.notifications.warn(game.i18n.localize("MRINGS.WarnBuildFailed"));
      }
      return;
    }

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
    if (!pendingSheets.has(worldConfigId) && !variantJobs.has(worldConfigId) && !overlayRetryJobs.has(worldConfigId)) {
      releasePackTopImages(worldConfigId);
      releaseSourceTexture(worldConfigId);
    }
    registerDaeIntegration(); // belt & braces if dae.ready raced ahead of us
    // Inject the ring picker into any TokenConfig / PrototypeTokenConfig opened
    // while activation was still in flight.
    for (const app of foundry.applications?.instances?.values?.() ?? []) {
      if (app?.element?.querySelector?.('[name="ring.subject.texture"]')) {
        retryInject(app, app.element);
      }
    }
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
    if (!booted) {
      cleanupUnbootedAtlas();
      if (featureOK) activationStarted = false;
    }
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
  return containerHasMatchingEffect(actor, effectTouchesRing);
}

/**
 * True when `actor` itself OR any dependent unlinked token's `ActorDelta` on the
 * active scene (across all levels) carries an effect matching `pred`. Inspects
 * `_source.delta` when `doc.isLazyDelta` so lazy deltas are never eagerly materialized.
 */
function actorOrDependentsHasEffect(actor, pred) {
  if (!actor) return false;
  if (containerHasMatchingEffect(actor, pred)) return true;
  if (actor.isToken) return false;
  const sceneDocs = typeof canvas !== "undefined" ? canvas?.scene?.tokens : null;
  const docs = sceneDocs
    ? [...sceneDocs].filter(d => d && d.actorId === actor.id && !d.actorLink)
    : tokensOfActor(actor).map(t => tokenDocOf(t)).filter(d => d && !d.actorLink);
  for (const doc of docs) {
    const deltaContainer = doc.isLazyDelta
      ? doc._source?.delta
      : (doc.delta?.syntheticActor ?? doc.delta ?? doc._source?.delta);
    if (containerHasMatchingEffect(deltaContainer, pred)) return true;
  }
  return false;
}

/** Sync subjectVideo on open TokenConfig preview clones matching `matchFn(clone)`. */
function syncConfigPreviewSubjectVideos(matchFn) {
  for (const clone of canvas.tokens?._configPreview?.children ?? []) {
    if (clone?._previewType !== "config" || clone.destroyed) continue;
    if (!matchFn(clone)) continue;
    if (clone.hasDynamicRing && clone.ring && clone.mesh && !clone.mesh.destroyed) {
      const cdoc = clone.document;
      const origDoc = previewOrigDoc(clone);
      const aeActor = origDoc ? actorOf(origDoc) : undefined;
      if (getEffectiveSubjectVideo(cdoc, { aeActor }) || clone.isVideo || hasSubjectVideoState(clone)
        || hasVideoExtension(cdoc?.ring?.subject?.texture)) {
        applySubjectVideo(clone.ring, clone.mesh);
      }
    }
  }
}

/** Check every placed token on the scene for an effective-pack change (e.g.
 * when a temporary ActiveEffect expires on combat/time advance). */
function syncSceneTokenRings(reason) {
  if (!canvas.scene) return;
  const isEffectCheck = reason === "effect duration check";
  if (!booted) {
    if (!isEffectCheck) return;
    for (const t of canvas.tokens?.placeables ?? []) {
      const doc = tokenDocOf(t);
      if (t.hasDynamicRing && t.ring && t.mesh && !t.mesh.destroyed
        && (hasSubjectVideoState(t) || getEffectiveSubjectVideo(doc) || hasVideoExtension(doc?.ring?.subject?.texture))) {
        applySubjectVideo(t.ring, t.mesh);
      }
    }
    syncConfigPreviewSubjectVideos(() => true);
    return;
  }
  let changed = false;
  for (const t of canvas.tokens?.placeables ?? []) {
    if (!ringShown(t) && !lastPackOf.has(t)) continue;
    if (isEffectCheck) {
      const doc = tokenDocOf(t);
      if (t.hasDynamicRing && t.ring && t.mesh && !t.mesh.destroyed
        && (hasSubjectVideoState(t) || getEffectiveSubjectVideo(doc) || hasVideoExtension(doc?.ring?.subject?.texture))) {
        applySubjectVideo(t.ring, t.mesh);
      }
      // Skip tokens that have no ring-modifying effects and aren't currently showing an effect override
      const actor = actorOf(doc);
      if (!actorHasAnyRingEffect(actor)) {
        const stored = storedRingValue(doc) || worldConfigId;
        if (lastPackOf.has(t) && lastPackOf.get(t) === stored) continue;
      }
    }
    if (lastPackOf.has(t) && lastPackOf.get(t) === effectivePackOf(t)) continue;
    changed = true;
    scheduleTokenRefresh(t, { force: true });
  }
  if (isEffectCheck) syncConfigPreviewSubjectVideos(() => true);
  if (changed) scheduleEviction(reason);
}

Hooks.on("updateToken", (doc, changed, options) => {
  if (!changed || !canvas.scene || (doc?.parent && doc.parent !== canvas.scene)) return;
  const videoFlagTouched = diffTouchesModuleFlag(changed.flags, "subjectVideo");
  const hiddenChanged = "hidden" in changed;
  const t = canvas.tokens?.get(doc.id);

  // Handle player visibility toggle for video decoders even if the combined atlas is not booted
  if (hiddenChanged && !game.user?.isGM) {
    if (t && t.hasDynamicRing && t.ring && t.mesh && !t.mesh.destroyed
      && (getEffectiveSubjectVideo(doc) || t.isVideo || hasSubjectVideoState(t) || hasVideoExtension(doc?.ring?.subject?.texture))) {
      applySubjectVideo(t.ring, t.mesh);
    }
    syncConfigPreviewSubjectVideos(c => c._original === t || c.document?.id === doc.id);
  }

  const ringToggled = foundry.utils.hasProperty(changed, "ring.enabled")
    || isForcedReplacement(changed?.ring)
    || isForcedDeletion(changed?.ring);
  const actorSwapped = "actorId" in changed || "actorLink" in changed;
  const deltaTouched = "delta" in changed;
  if (t && ringToggled && t.hasDynamicRing !== Boolean(doc.ring?.enabled)) {
    // Core Token#_onUpdate checks `"enabled" in changed.ring`, which is false for
    // ForcedReplacement({}) / ForcedDeletion resetting ring.enabled true -> false.
    t.renderFlags?.set?.({ redraw: true });
  }

  if (!booted) {
    if (videoFlagTouched || ringToggled || actorSwapped || deltaTouched) {
      if (t && (videoFlagTouched || ringToggled || deltaTouched)) syncSubjectVideoOnTokenUpdate(t, options);
      syncConfigPreviewSubjectVideos(c => c._original === t || c.document?.id === doc.id);
    }
    return;
  }

  const resized = "width" in changed || "height" in changed;
  const ringFlagTouched = diffTouchesModuleFlag(changed.flags, "ringAppearance");
  if (!resized && !ringFlagTouched && !videoFlagTouched && !ringToggled && !actorSwapped && !deltaTouched) return;

  // Video-only flag change does not affect the ring atlas budget at all
  if (videoFlagTouched && !resized && !ringFlagTouched && !ringToggled && !actorSwapped && !deltaTouched) {
    if (t) syncSubjectVideoOnTokenUpdate(t, options);
    syncConfigPreviewSubjectVideos(c => c._original === t || c.document?.id === doc.id);
    return;
  }

  // Resize in either direction changes the budget: growth may need new
  // variants, shrink frees the frames and density the token no longer needs
  scheduleEviction("token ring changed");
  if (resized && t) {
    // Core animates width/height over 1000ms (past EVICT_DEBOUNCE_MS); re-run
    // eviction once the animation settles so intermediate variants are reclaimed.
    t.movementAnimationPromise?.finally?.(() => scheduleEviction("token resize finished"));
  }
  // Core redraws on size/ring toggles itself; a changed ring choice is
  // invisible to core and needs an explicit redraw
  if (videoFlagTouched || deltaTouched || ringToggled || actorSwapped) {
    if (t && (videoFlagTouched || deltaTouched || ringToggled)) syncSubjectVideoOnTokenUpdate(t, options);
    syncConfigPreviewSubjectVideos(c => c._original === t || c.document?.id === doc.id);
  }
  if (t) {
    scheduleTokenRefresh(t, { force: ringFlagTouched || actorSwapped || deltaTouched });
  }
});

Hooks.on("updateActor", (actor, changed) => {
  const protoChanged = changed?.prototypeToken;
  const fullReplace = isForcedReplacement(protoChanged) || isForcedDeletion(protoChanged);
  // Core's Actor#_onUpdate runs PrototypeTokenConfig#_previewChanges recursively,
  // leaving omitted module flags on open app._preview + DOM after Assign Token or
  // any non-recursive prototypeToken replacement on local or remote clients.
  if (fullReplace) syncPrototypeConfigWindows(actor);
  // Direct Actor / ActorDelta updates to embedded `effects` or `items` (including
  // `_tombstone` removals and ForcedReplacement) fire `updateActor` without
  // `*ActiveEffect` or `*Item` hooks.
  const embeddedChanged = Boolean(changed && (
    "effects" in changed || "items" in changed
    || "==effects" in changed || "-=effects" in changed
    || "==items" in changed || "-=items" in changed
  ));
  if (embeddedChanged) {
    scheduleActorEffectSync(actor, {
      ringReason: booted ? "actor effects updated" : null,
      syncVideo: true
    });
  } else if (changed && Object.keys(changed).some(k => k !== "_id" && k !== "prototypeToken")) {
    // Actor state updates (e.g. HP crossing a dnd5e 6.x FiltersField threshold)
    // can flip effect-level or per-change conditions on the actor or on dependent
    // unlinked tokens' ActorDeltas without firing updateActiveEffect.
    const hasRingFx = booted && actorOrDependentsHasEffect(actor, effectTouchesRing);
    const hasVideoFx = actorOrDependentsHasEffect(actor, effectTouchesSubjectVideo);
    if (hasRingFx || hasVideoFx) {
      scheduleActorEffectSync(actor, {
        ringReason: hasRingFx ? "actor state updated" : null,
        syncVideo: hasVideoFx
      });
    }
  }
  if (!booted) return;
  const ringTouched = fullReplace
    || diffTouchesModuleFlag(protoChanged?.flags, "ringAppearance");
  if (!ringTouched) return;
  refreshActorTokens(actor, "prototype ring changed");
});

Hooks.on("deleteActor", (actor) => {
  if (!actor || actor.pack) return;
  refreshActorSubjectVideos(actor);
  if (booted) refreshActorTokens(actor, "actor deleted");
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
  pendingActorEffectSync.clear();
  lastRenderedPackByDoc.clear();
  destroyAllSubjectVideos();
});
Hooks.on("canvasInit", () => {
  preloadSceneSubjectVideos();
  if (!booted) return;
  // A new scene or level is a natural point to retry previously failed packs —
  // clear before TokensLayer#_draw() so tokens on the new level can bake them.
  for (const id of [...failedSheets.keys()]) if (sheetSources.has(id)) failedSheets.delete(id);
  failedTopImages.clear();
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
  flushPendingRetiredDestroys();
  // Guard against any token whose ring UVs were captured before a mid-draw
  // atlas commit swapped the base texture generation.
  syncStaleTokenRings();
  scheduleEviction("scene ready");
});
// A closed config window takes its preview clone (and the pack it previewed) along
Hooks.on("closeTokenConfig", (app) => {
  stopRetryInject(app);
  closeRingGalleryForApp(app);
  scheduleEviction("token config closed");
});
Hooks.on("closePrototypeTokenConfig", (app) => {
  stopRetryInject(app);
  closeRingGalleryForApp(app);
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

function refreshActorSubjectVideos(actor) {
  for (const t of tokensOfActor(actor)) {
    if (t && !t.destroyed && t.hasDynamicRing && t.ring && t.mesh && !t.mesh.destroyed) {
      if (getEffectiveSubjectVideo(t.document) || t.isVideo || hasSubjectVideoState(t)
        || hasVideoExtension(t.document?.ring?.subject?.texture)) {
        applySubjectVideo(t.ring, t.mesh);
      }
    }
  }
  syncConfigPreviewSubjectVideos(c => {
    const mdoc = previewOrigDoc(c) ?? c.document;
    const mactor = c._original?.actor ?? c.actor;
    return actor?.isToken
      ? mdoc?.id === actor.token?.id
      : (actor?.id && mdoc?.actorId === actor.id) || mactor === actor;
  });
}

// Defer effect/item token refreshes by one microtask because Foundry v14 fires
// `create|update|deleteActiveEffect|Item` hooks BEFORE `_dispatchDescendantDocumentEvents`
// updates materialized unlinked tokens' `syntheticActor` via `delta.updateSyntheticActor()`.
const pendingActorEffectSync = new Map(); // Actor -> { ringReason, syncVideo }
let actorEffectSyncQueued = false;

function scheduleActorEffectSync(actor, { ringReason = null, syncVideo = false } = {}) {
  if (!actor || (!ringReason && !syncVideo)) return;
  let entry = pendingActorEffectSync.get(actor);
  if (!entry) {
    entry = { ringReason: null, syncVideo: false };
    pendingActorEffectSync.set(actor, entry);
  }
  if (ringReason) entry.ringReason = ringReason;
  if (syncVideo) entry.syncVideo = true;
  if (actorEffectSyncQueued) return;
  actorEffectSyncQueued = true;
  queueMicrotask(() => {
    actorEffectSyncQueued = false;
    const batch = [...pendingActorEffectSync.entries()];
    pendingActorEffectSync.clear();
    if (!canvas.scene || canvas.loading) return;
    for (const [act, req] of batch) {
      if (req.syncVideo) refreshActorSubjectVideos(act);
      if (booted && req.ringReason) refreshActorTokens(act, req.ringReason);
    }
  });
}

for (const hook of ["createActiveEffect", "deleteActiveEffect"]) {
  Hooks.on(hook, (effect) => {
    const actor = effectActor(effect);
    if (!actor) return;
    // Unrelated status/effect changes (e.g. bloodied/poisoned/antimagic/dependentOrigin)
    // can flip conditional or suppressed ring/video effects on the actor or dependent deltas.
    const syncVideo = effectTouchesSubjectVideo(effect)
      || actorOrDependentsHasEffect(actor, effectTouchesSubjectVideo);
    const ringReason = (booted && (effectTouchesRing(effect)
      || actorOrDependentsHasEffect(actor, effectTouchesRing)))
      ? (hook === "createActiveEffect" ? "effect added" : "effect removed")
      : null;
    scheduleActorEffectSync(actor, { ringReason, syncVideo });
  });
}

Hooks.on("updateActiveEffect", (effect, changes) => {
  const actor = effectActor(effect);
  if (!actor) return;
  const changesTouched = foundry.utils.hasProperty(changes ?? {}, "system.changes")
    || isForcedReplacement(changes?.system)
    || isForcedDeletion(changes?.system);
  const syncVideo = effectTouchesSubjectVideo(effect)
    || changesTouched
    || actorOrDependentsHasEffect(actor, effectTouchesSubjectVideo);
  const ringReason = (booted && (effectTouchesRing(effect)
    || changesTouched
    || actorOrDependentsHasEffect(actor, effectTouchesRing)))
    ? "effect updated"
    : null;
  scheduleActorEffectSync(actor, { ringReason, syncVideo });
});

// Item-transferred effects: adding/removing the item, or a system toggling
// suppression through item data (e.g. equipping), changes the ring
function itemCarriesRingEffect(item) {
  for (const effect of item?.effects ?? []) if (effectTouchesRing(effect)) return true;
  return false;
}

function itemCarriesSubjectVideoEffect(item) {
  for (const effect of item?.effects ?? []) if (effectTouchesSubjectVideo(effect)) return true;
  return false;
}

for (const hook of ["createItem", "updateItem", "deleteItem"]) {
  Hooks.on(hook, (item, changed) => {
    const actor = item?.parent;
    if (actor?.documentName !== "Actor") return;
    // Direct `item.update({ effects: ... })` (incl. non-recursive or `==`/`-=`)
    // mutates embedded effects without firing `*ActiveEffect` or `updateActor`.
    const effectsChanged = hook === "updateItem" && Boolean(changed && (
      "effects" in changed || "==effects" in changed || "-=effects" in changed
    ));
    const syncVideo = effectsChanged
      || itemCarriesSubjectVideoEffect(item)
      || actorOrDependentsHasEffect(actor, effectTouchesSubjectVideo);
    const ringReason = (booted && (effectsChanged
      || itemCarriesRingEffect(item)
      || actorOrDependentsHasEffect(actor, effectTouchesRing)))
      ? `item ${hook.replace("Item", "").toLowerCase()}d`
      : null;
    scheduleActorEffectSync(actor, { ringReason, syncVideo });
  });
}

// ActorDelta#restore() / #delete() dispatches `deleteActorDelta` (not
// `deleteActiveEffect` / `updateToken`), reverting an unlinked token's synthetic
// actor back to its base actor. Defer by one microtask so tokenDoc & delta reset first.
Hooks.on("deleteActorDelta", (delta) => {
  const tokenDoc = delta?.parent;
  if (!tokenDoc || tokenDoc.documentName !== "Token") return;
  if (!canvas.scene || (tokenDoc.parent && tokenDoc.parent !== canvas.scene)) return;
  const t = canvas.tokens?.get(tokenDoc.id);
  queueMicrotask(() => {
    if (!canvas.scene || canvas.loading) return;
    if (t && !t.destroyed) {
      if (t.hasDynamicRing && t.ring && t.mesh && !t.mesh.destroyed) {
        if (getEffectiveSubjectVideo(t.document) || t.isVideo || hasSubjectVideoState(t)
          || hasVideoExtension(t.document?.ring?.subject?.texture)) {
          applySubjectVideo(t.ring, t.mesh);
        }
      }
      if (booted) scheduleTokenRefresh(t, { force: true });
    }
    syncConfigPreviewSubjectVideos(c => c._original === t || c.document?.id === tokenDoc.id);
    // Always schedule eviction (even when the token lives on an inactive level
    // of a multi-level scene and has no live placeable on the viewed level).
    if (booted) scheduleEviction("actor delta deleted");
  });
});

// Temporary ActiveEffects expire when combat or world time advances without
// firing updateActiveEffect
for (const hook of ["updateCombat", "deleteCombat", "updateWorldTime"]) {
  Hooks.on(hook, () => syncSceneTokenRings("effect duration check"));
}

/* ------------------------------------------------------------------ */
/* DAE integration                                                    */
/* ------------------------------------------------------------------ */

let daeRegistered = false;
let daeOptionsWrapped = false;

/**
 * Register `flags.multiple-rings.ringAppearance` and
 * `token.flags.multiple-rings.ringAppearance` as first-class DAE change keys:
 * - appear in DAE's field browser;
 * - value renders as a <select> of all registered ring packs via
 *   `DAE.systemClass.getOptionsForSpec` (DAE v14's actual options hook);
 * - change mode is forced to "override" (a ring choice is a replacement).
 */
function registerDaeIntegration() {
  if (daeRegistered) return true;
  const api = globalThis.DAE ?? game.modules.get("dae")?.api;
  const ValidSpec = api?.ValidSpec;
  const actorSpecs = ValidSpec?.actorSpecs;
  if (!actorSpecs) return false;

  const label = game.i18n.localize("MRINGS.SelectLabel");
  const description = game.i18n.localize("MRINGS.DAEDescription");
  const fieldType = new foundry.data.fields.StringField();
  const keys = [FLAG_PATH, TOKEN_FLAG_PATH];

  const getOptions = () => ({
    "": game.i18n.localize("MRINGS.WorldDefault"),
    ...getRingChoices()
  });

  const specEntries = keys.map((key) => {
    // Match DAE v14 convention (`DAESystem.js`): `token.*` specs use "final", Actor `flags.*` use "initial".
    const phase = key === TOKEN_FLAG_PATH ? "final" : "initial";
    const specEntry = typeof ValidSpec === "function"
      ? new ValidSpec(key, fieldType, "override", label, description, phase)
      : { fieldSpec: key, fieldType, forcedMode: "override", label, description, phase };
    Object.defineProperty(specEntry, "options", {
      configurable: true,
      enumerable: true,
      get: getOptions,
      set() {}
    });
    return { key, specEntry };
  });

  let touched = 0;
  for (const specMap of Object.values(actorSpecs)) {
    if (!specMap?.allSpecsObj) continue;
    for (const { key, specEntry } of specEntries) {
      specMap.allSpecsObj[key] = specEntry;
      if (Array.isArray(specMap.allSpecs) && !specMap.allSpecs.includes(specEntry)) {
        specMap.allSpecs.push(specEntry);
      }
      if (specMap.derivedSpecsObj) {
        specMap.derivedSpecsObj[key] = specEntry;
      }
      if (Array.isArray(specMap.derivedSpecs) && !specMap.derivedSpecs.includes(specEntry)) {
        specMap.derivedSpecs.push(specEntry);
      }
    }
    touched++;
  }

  // DAE v14 populates dropdown options from `daeSystemClass.getOptionsForSpec`
  // (never reading `ValidSpec#options`), so wrap it via libWrapper.
  if (!daeOptionsWrapped
    && typeof globalThis.libWrapper?.register === "function"
    && typeof globalThis.DAE?.systemClass?.getOptionsForSpec === "function") {
    try {
      libWrapper.register(
        MODULE_ID,
        "DAE.systemClass.getOptionsForSpec",
        function (wrapped, spec) {
          if (spec?.key && isRingEffectKey(spec.key)) return getOptions();
          return wrapped(spec);
        },
        "MIXED"
      );
      daeOptionsWrapped = true;
    } catch (e) {
      console.warn(`${MODULE_ID} | failed to wrap DAE.systemClass.getOptionsForSpec`, e);
    }
  }

  try {
    api.addAutoFields?.(keys.map(name => ({ name, type: fieldType })));
    // localizationMap is a plain object in current DAE ({}), not a Map
    const locEntry = { name: label, description };
    for (const key of keys) {
      if (api.localizationMap instanceof Map) api.localizationMap.set(key, locEntry);
      else if (api.localizationMap) api.localizationMap[key] = locEntry;
    }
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
  doc ??= app?.document ?? null;
  if (doc?.documentName === "Actor") doc = doc.prototypeToken ?? null;
  return doc;
}

function configActor(app, doc) {
  try {
    // Prefer `actorOf(previewOrigDoc(doc) ?? doc)` for TokenDocuments so our
    // orphaned-syntheticActor guard and live ActorDelta match canvas resolution.
    if (doc?.documentName === "Token") return actorOf(previewOrigDoc(doc) ?? doc);
    return app?.actor ?? actorOf(doc);
  } catch {
    return actorOf(previewOrigDoc(doc) ?? doc);
  }
}

function injectRingSelect(app, element) {
  try {
    enhanceSubjectVideoPicker(app, element, configDocument);
    if (!booted || !featureOK) return false;
    const root = element instanceof HTMLElement ? element : app?.element ?? null;
    if (!root?.querySelector) return false;
    const existingSelect = root.querySelector(`select[name="${FLAG_PATH}"]`);
    if (existingSelect) {
      // Match DocumentSheetV2._onRender: only force-disable on partial renders
      // when readOnly becomes true (never unlock already-disabled controls).
      if (app?.isEditable === false) {
        existingSelect.disabled = true;
        const existingBtn = existingSelect.closest?.(".form-fields")?.querySelector?.("button.icon");
        if (existingBtn) existingBtn.disabled = true;
        closeRingGalleryForApp(app);
      }
      return true;
    }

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

    const entries = getGalleryEntries();
    const choices = Object.fromEntries(entries.map(e => [e.id, e.label]));
    const select = document.createElement("select");
    select.id = selectId;
    select.name = FLAG_PATH;

    const blank = document.createElement("option");
    blank.value = "";
    blank.textContent = game.i18n.localize("MRINGS.WorldDefault");
    select.appendChild(blank);

    const appendOption = (parent, id, labelText) => {
      const opt = document.createElement("option");
      opt.value = id;
      opt.textContent = labelText;
      if (id === currentValue) opt.selected = true;
      parent.appendChild(opt);
    };

    const bySource = new Map();
    for (const e of entries) {
      let arr = bySource.get(e.source);
      if (!arr) { arr = []; bySource.set(e.source, arr); }
      arr.push(e);
    }
    const sortedSources = sortPackSources(bySource.keys());

    for (const sourceLabel of sortedSources) {
      const group = document.createElement("optgroup");
      group.label = sourceLabel;
      for (const e of bySource.get(sourceLabel)) appendOption(group, e.id, e.label);
      select.appendChild(group);
    }

    if (currentValue && !choices[currentValue]) {
      appendOption(select, currentValue, currentValue);
    }

    const readOnly = app?.isEditable === false;
    select.disabled = readOnly;
    if (readOnly) closeRingGalleryForApp(app);

    const isConfigClosing = () => {
      const states = globalThis.foundry?.applications?.api?.ApplicationV2?.RENDER_STATES;
      if (states && Number.isFinite(app?.state)) return app.state < states.RENDERING;
      return app?.rendered === false;
    };

    const galleryBtn = document.createElement("button");
    galleryBtn.type = "button";
    galleryBtn.className = "fa-solid fa-table-cells-large fa-fw icon";
    const galleryTip = game.i18n.localize("MRINGS.Gallery.OpenTooltip");
    galleryBtn.dataset.tooltip = galleryTip;
    galleryBtn.setAttribute("aria-label", galleryTip);
    galleryBtn.disabled = readOnly;
    galleryBtn.addEventListener("click", () => {
      if (galleryBtn.disabled || app?.isEditable === false || isConfigClosing()) return;
      openRingGallery({
        ownerApp: app,
        selectedId: select.value,
        defaultPackId: resolveDefaultPackId(configDocument(app)),
        getEntries: getGalleryEntries,
        drawBakedThumb: drawBakedRingThumb,
        onSelect: (pickedId) => {
          if (isConfigClosing() || app?.isEditable === false) {
            closeRingGalleryForApp(app);
            return;
          }
          const liveSelect = select.isConnected
            ? select
            : app?.element?.querySelector?.(`select[name="${FLAG_PATH}"]`);
          if (!liveSelect || liveSelect.disabled) return;
          if (liveSelect.value !== pickedId) {
            liveSelect.value = pickedId;
            liveSelect.dispatchEvent(new Event("change", { bubbles: true }));
          }
        }
      });
    });

    fields.append(select, galleryBtn);
    // Pre-bake the chosen pack while the form is still open (the preview
    // clone counts as a wearer, so its size variant is covered), then let the
    // live preview show the new ring immediately — core does not redraw the
    // preview for a flag change on its own. Unapplied choices get reclaimed
    // by the eviction sweep once the window closes.
    select.addEventListener("change", () => {
      if (select.disabled || isConfigClosing() || app?.isEditable === false) return;
      const pickedId = select.value;
      syncRingGallerySelection(app, pickedId);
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
    // PrototypeTokenConfig's "Assign Token" updates `actor.prototypeToken` as a
    // non-recursive ForcedReplacement; `updateActor` calls `syncPrototypeConfigWindows`
    // to sync `app._preview`, form controls, and placed tokens on all clients.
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
    syncRingGallerySelection(app, currentValue);
    return true;
  } catch (e) {
    console.warn(`${MODULE_ID} | ring select inject failed`, e);
    return false;
  }
}

function syncPrototypeConfigWindows(actor) {
  if (!actor) return;
  const proto = actor.prototypeToken;
  const nextRing = getOwnRingId(proto) ?? "";
  const nextVideo = getOwnSubjectVideo(proto);
  const rawStaticSubject = proto?._source?.ring?.subject?.texture;
  const nextStaticSubject = typeof rawStaticSubject === "string" ? rawStaticSubject.trim() : "";
  const nextSubject = nextStaticSubject || nextVideo;
  for (const app of foundry.applications?.instances?.values?.() ?? []) {
    if (app?.actor !== actor || !app?.isPrototype) continue;
    // Sync app._preview so subsequent `render({ parts: ["appearance"] })` (e.g.
    // toggling randomImg or cycling wildcard art) does not revert to pre-Assign flags.
    if (app._preview && typeof app._preview.updateSource === "function") {
      try {
        const ForcedDeletion = globalThis.foundry?.data?.operators?.ForcedDeletion;
        const previewPatch = {
          "ring.subject.texture": proto?._source?.ring?.subject?.texture ?? null
        };
        if (nextRing) {
          previewPatch[FLAG_PATH] = nextRing;
        } else if (hasStoredModuleFlag(app._preview, "ringAppearance") && typeof ForcedDeletion === "function") {
          previewPatch[FLAG_PATH] = new ForcedDeletion();
        }
        if (nextVideo) {
          previewPatch[SUBJECT_VIDEO_FLAG_PATH] = nextVideo;
        } else if (hasStoredModuleFlag(app._preview, "subjectVideo") && typeof ForcedDeletion === "function") {
          previewPatch[SUBJECT_VIDEO_FLAG_PATH] = new ForcedDeletion();
        }
        app._preview.updateSource(previewPatch);
      } catch { /* noop */ }
    }
    const root = app.element;
    const sel = root?.querySelector?.(`select[name="${FLAG_PATH}"]`);
    if (sel) {
      if (nextRing && !Array.from(sel.options).some(o => o.value === nextRing)) {
        const opt = document.createElement("option");
        opt.value = nextRing;
        opt.textContent = nextRing;
        sel.appendChild(opt);
      }
      sel.value = nextRing;
      syncRingGallerySelection(app, nextRing);
    }
    const picker = root?.querySelector?.('[name="ring.subject.texture"]');
    if (picker) {
      try {
        if (typeof picker._setValue === "function") {
          picker._setValue(nextSubject);
          picker._refresh?.();
        } else {
          picker.setAttribute("value", nextSubject);
          if ("_value" in picker) picker._value = nextSubject;
          const inner = picker.querySelector?.("input");
          if (inner) inner.value = nextSubject;
        }
      } catch { /* noop */ }
    }
    const ringEnabled = Boolean(proto?._source?.ring?.enabled ?? proto?.ring?.enabled);
    root?.querySelector?.(".texture-src-warning")?.toggleAttribute("hidden", !(ringEnabled && nextSubject));
  }
}

// Keyed by Application instance (not app.element, which ApplicationV2#_tearDown
// clears to null BEFORE firing closeTokenConfig / closePrototypeTokenConfig).
const injectCleanups = new WeakMap(); // (app || root) -> { root, stop }

function stopRetryInject(target) {
  if (!target) return;
  const entry = injectCleanups.get(target);
  if (entry) entry.stop();
}

function retryInject(app, element) {
  const root = element instanceof HTMLElement ? element : app?.element;
  const key = app ?? root;
  const done = () => (booted && featureOK)
    ? injectRingSelect(app, element)
    : enhanceSubjectVideoPicker(app, element, configDocument);
  if (done()) {
    stopRetryInject(key);
    return;
  }
  try {
    // One observer + timer chain per window instance, however often it re-renders
    if (!root?.querySelector || !key) return;
    const prev = injectCleanups.get(key);
    if (prev) {
      if (prev.root === root) return;
      prev.stop();
    }
    let rafId = null;
    let retryTimer = null;
    let stopTimer = null;
    const stop = () => {
      if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
      if (retryTimer !== null) { clearTimeout(retryTimer); retryTimer = null; }
      if (stopTimer !== null) { clearTimeout(stopTimer); stopTimer = null; }
      obs.disconnect();
      if (injectCleanups.get(key)?.stop === stop) injectCleanups.delete(key);
    };
    const obs = new MutationObserver(() => {
      const ok = (booted && featureOK)
        ? injectRingSelect(app, root)
        : enhanceSubjectVideoPicker(app, root, configDocument);
      if (ok) stop();
    });
    injectCleanups.set(key, { root, stop });
    obs.observe(root, { childList: true, subtree: true });
    stopTimer = setTimeout(stop, 4000);
    rafId = requestAnimationFrame(() => {
      rafId = null;
      if (app?.rendered === false) { stop(); return; }
      if (done()) { stop(); return; }
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (app?.rendered === false || done()) stop();
      }, 250);
    });
  } catch { /* noop */ }
}

function enhanceWorldRingSetting(app, element) {
  try {
    if (!booted || !featureOK) return false;
    const root = element instanceof HTMLElement ? element : app?.element ?? null;
    if (!root?.querySelector) return false;
    const select = root.querySelector('select[name="core.dynamicTokenRing"]');
    if (!select) return false;
    const fields = select.parentElement;
    if (!fields) return false;

    const existingBtn = fields.querySelector('button[data-mrings-gallery="1"]');
    if (existingBtn) {
      existingBtn.disabled = Boolean(select.disabled);
      if (select.disabled) closeRingGalleryForApp(app);
      return true;
    }

    const currentValue = select.value;
    const existingLabels = new Map();
    for (const opt of Array.from(select.options)) {
      if (opt.value && opt.value !== MEGA_ID) existingLabels.set(opt.value, opt.textContent);
    }

    const entries = getGalleryEntries().filter(e => existingLabels.has(e.id));
    if (entries.length) {
      const bySource = new Map();
      const placed = new Set();
      for (const e of entries) {
        let arr = bySource.get(e.source);
        if (!arr) { arr = []; bySource.set(e.source, arr); }
        arr.push(e);
        placed.add(e.id);
      }
      select.replaceChildren();
      const appendOpt = (parent, id, labelText) => {
        const opt = document.createElement("option");
        opt.value = id;
        opt.textContent = labelText;
        if (id === currentValue) opt.selected = true;
        parent.appendChild(opt);
      };
      for (const sourceLabel of sortPackSources(bySource.keys())) {
        const group = document.createElement("optgroup");
        group.label = sourceLabel;
        for (const e of bySource.get(sourceLabel)) appendOpt(group, e.id, e.label);
        select.appendChild(group);
      }
      for (const [id, labelText] of existingLabels) {
        if (!placed.has(id)) appendOpt(select, id, labelText);
      }
      if (currentValue) select.value = currentValue;
    }

    const isConfigClosing = () => {
      const states = globalThis.foundry?.applications?.api?.ApplicationV2?.RENDER_STATES;
      if (states && Number.isFinite(app?.state)) return app.state < states.RENDERING;
      return app?.rendered === false;
    };

    const galleryBtn = document.createElement("button");
    galleryBtn.type = "button";
    galleryBtn.className = "fa-solid fa-table-cells-large fa-fw icon";
    galleryBtn.dataset.mringsGallery = "1";
    const galleryTip = game.i18n.localize("MRINGS.Gallery.OpenTooltip");
    galleryBtn.dataset.tooltip = galleryTip;
    galleryBtn.setAttribute("aria-label", galleryTip);
    galleryBtn.disabled = Boolean(select.disabled);
    galleryBtn.addEventListener("click", () => {
      if (galleryBtn.disabled || select.disabled || isConfigClosing()) return;
      openRingGallery({
        ownerApp: app,
        selectedId: select.value,
        showDefault: false,
        getEntries: getGalleryEntries,
        drawBakedThumb: drawBakedRingThumb,
        onSelect: (pickedId) => {
          if (isConfigClosing()) {
            closeRingGalleryForApp(app);
            return;
          }
          if (!pickedId) return;
          const liveSelect = select.isConnected
            ? select
            : app?.element?.querySelector?.('select[name="core.dynamicTokenRing"]');
          if (!liveSelect || liveSelect.disabled) return;
          if (!Array.from(liveSelect.options).some(o => o.value === pickedId)) return;
          if (liveSelect.value !== pickedId) {
            liveSelect.value = pickedId;
            liveSelect.dispatchEvent(new Event("change", { bubbles: true }));
          }
        }
      });
    });

    select.addEventListener("change", () => {
      syncRingGallerySelection(app, select.value);
    });

    select.after(galleryBtn);
    syncRingGallerySelection(app, select.value);
    return true;
  } catch (e) {
    console.warn(`${MODULE_ID} | world ring setting gallery inject failed`, e);
    return false;
  }
}

Hooks.on("renderTokenConfig", retryInject);
Hooks.on("renderPrototypeTokenConfig", retryInject);
Hooks.on("renderSettingsConfig", (app, html) => {
  enhanceWorldRingSetting(app, html);
});
Hooks.on("closeSettingsConfig", (app) => {
  closeRingGalleryForApp(app);
});
