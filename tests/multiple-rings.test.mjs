import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  actorOf,
  previewOrigDoc,
  containerHasMatchingEffect,
  diffTouchesModuleFlag,
  hasVideoExtension,
  preloadCompendiumUpdateDocs,
  rewriteEmptyRingAppearanceInPayload,
  rewriteSubjectVideoInPayload,
  rewriteSubjectVideoOperation,
  resolveEffectOverride
} from "../scripts/payload-rewrite.mjs";
import {
  applyDerivedSubjectVideo,
  getEffectiveSubjectVideo,
  waitForVideoFrameReady
} from "../scripts/subject-video.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mainSrc = fs.readFileSync(path.join(__dirname, "../scripts/main.js"), "utf8");
const subjectVideoSrc = fs.readFileSync(path.join(__dirname, "../scripts/subject-video.mjs"), "utf8");

test("multiple-rings: waitForVideoFrameReady cancels rVFC and guards settled", () => {
  assert.match(subjectVideoSrc, /let rvfcId = null;/);
  assert.match(subjectVideoSrc, /vid\.cancelVideoFrameCallback\(rvfcId\)/);
  assert.match(subjectVideoSrc, /if \(!settled && vid\.readyState >= 2 && !vid\.seeking\) done\(\);/);
});

test("multiple-rings: applySubjectVideo clears loadingSrc on early bail and guards invalid cloneTexture", () => {
  // Invalid cloneTexture must not assign null/destroyed texture or mark owned=true
  assert.match(subjectVideoSrc, /if \(textureUsable\(finalTex\)\) \{\s*owned = true;\s*\} else \{\s*if \(finalTex\) releaseVideoTexture\(finalTex\);\s*finalTex = baseTex;\s*\}/);

  // Unified bail helper clears loadingSrc on matching generation and releases owned textures
  assert.match(subjectVideoSrc, /const bail = \(\{ restoreMesh = false \} = \{\}\) => \{\s*if \(st\.generation === gen\) \{\s*st\.loadingSrc = null;\s*if \(restoreMesh\) restoreCachedBaseIfStranded\(\);\s*\}\s*if \(owned\) releaseVideoTexture\(finalTex\);\s*\};/);
  assert.ok((subjectVideoSrc.match(/return bail\(/g) ?? []).length >= 3);

  // Commit path reads current st.owned / st.texture after awaits (not stale pre-await locals)
  assert.match(subjectVideoSrc, /const curOwned = st\.owned;\s*const curTex = st\.texture;/);

  // releaseSubjectVideoForStatic also clears loadingSrc on matching generation
  assert.match(subjectVideoSrc, /Promise\.resolve\(loadFn\(targetSrc\)\)\.then\(\(staticTex\) => \{\s*if \(st\.generation !== gen\) return;\s*st\.loadingSrc = null;/);

  // _processFormData uses ForcedDeletion via writeForcedDeletionFlag (no v13 -=subjectVideo)
  assert.doesNotMatch(subjectVideoSrc, /-=subjectVideo/);
  assert.match(subjectVideoSrc, /writeForcedDeletionFlag\(submitData, \[\], "subjectVideo", false\)/);

  // Returning to an already-loaded video cancels any in-flight static load (prevents race)
  assert.match(subjectVideoSrc, /if \(st\.src === videoPath && textureUsable\(st\.texture\)\) \{\s*if \(st\.loadingSrc\) \{\s*st\.generation = \(st\.generation \?\? 0\) \+ 1;\s*st\.loadingSrc = null;\s*\}/);
});

test("multiple-rings: evictUnplaced reuses a single sceneRingWearers snapshot and avoids Set spread", () => {
  const evictStart = mainSrc.indexOf("async function evictUnplaced");
  const evictEnd = mainSrc.indexOf("function scheduleEviction");
  assert.ok(evictStart > 0 && evictEnd > evictStart);
  const evictBody = mainSrc.slice(evictStart, evictEnd);
  assert.equal((evictBody.match(/sceneRingWearers\(\)/g) ?? []).length, 1);
  assert.match(evictBody, /packHasWearers\(id, wearers\)/);
  assert.match(evictBody, /packScaleCap\(id, undefined, wearers\)/);
  assert.match(evictBody, /hasUnusedVariants\(id, wearers\)/);
  assert.match(evictBody, /const victimSet = new Set\(victims\);/);

  // syncStaleTokenRings uses loop instead of [...wantVariants].some(...)
  const syncStart = mainSrc.indexOf("function syncStaleTokenRings");
  const syncEnd = mainSrc.indexOf("function resolveSheetURL");
  const syncBody = mainSrc.slice(syncStart, syncEnd);
  assert.doesNotMatch(syncBody, /\[\.\.\.wantVariants\]/);

  // buildStatus captures a single sceneRingWearers snapshot
  const statusStart = mainSrc.indexOf("function buildStatus");
  const statusEnd = mainSrc.indexOf("function printStatus");
  assert.ok(statusStart > 0 && statusEnd > statusStart);
  assert.equal((mainSrc.slice(statusStart, statusEnd).match(/sceneRingWearers\(\)/g) ?? []).length, 1);
});

test("multiple-rings: retryInject cancels rAF and both timers on stop()", () => {
  const start = mainSrc.indexOf("function retryInject");
  const end = mainSrc.indexOf('Hooks.on("renderTokenConfig"');
  const body = mainSrc.slice(start, end);
  assert.match(body, /cancelAnimationFrame\(rafId\)/);
  assert.match(body, /clearTimeout\(stopTimer\)/);
  assert.match(body, /clearTimeout\(retryTimer\)/);
  assert.match(body, /if \(app\?\.rendered === false\) \{ stop\(\); return; \}/);
});

/* ---- behavioural: run real waitForVideoFrameReady against a fake <video> ---- */
async function withMockVideoEnv(video, run) {
  const prevGame = globalThis.game;
  const prevSetTimeout = globalThis.setTimeout;
  const prevClearTimeout = globalThis.clearTimeout;
  const timers = [];
  globalThis.game = { video: { getVideoSource: () => video } };
  globalThis.setTimeout = (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; };
  globalThis.clearTimeout = (t) => { if (t) t.cleared = true; };
  try {
    await run(timers);
  } finally {
    globalThis.game = prevGame;
    globalThis.setTimeout = prevSetTimeout;
    globalThis.clearTimeout = prevClearTimeout;
  }
}

function fakeVideo({ withRvfc = true } = {}) {
  const listeners = new Map();
  const v = {
    readyState: 0, seeking: true, cancelled: [], rvfcCallbacks: [], nextId: 1,
    addEventListener(type, fn) { (listeners.get(type) ?? listeners.set(type, new Set()).get(type)).add(fn); },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    emit(type) { for (const fn of [...(listeners.get(type) ?? [])]) fn(); },
    listenerCount() { let n = 0; for (const s of listeners.values()) n += s.size; return n; }
  };
  if (withRvfc) {
    v.requestVideoFrameCallback = (cb) => { const id = v.nextId++; v.rvfcCallbacks.push({ id, cb }); return id; };
    v.cancelVideoFrameCallback = (id) => { v.cancelled.push(id); };
  }
  return v;
}

test("waitForVideoFrameReady (behaviour): ready event cancels pending rVFC, removes listeners, clears timer", async () => {
  const video = fakeVideo();
  await withMockVideoEnv(video, async (timers) => {
    const p = waitForVideoFrameReady({}, 500);
    assert.equal(video.rvfcCallbacks.length, 1);
    assert.ok(video.listenerCount() >= 4);
    video.readyState = 2; video.seeking = false;
    video.emit("canplay");
    await p;
    assert.deepEqual(video.cancelled, [video.rvfcCallbacks[0].id]);
    assert.equal(video.listenerCount(), 0);
    assert.equal(timers.every(t => t.cleared), true);
  });
});

test("waitForVideoFrameReady (behaviour): late rVFC after settle is a no-op (resolves once)", async () => {
  const video = fakeVideo();
  await withMockVideoEnv(video, async () => {
    let resolved = 0;
    const p = waitForVideoFrameReady({}, 500).then(() => { resolved++; });
    video.readyState = 2; video.seeking = false;
    video.emit("seeked");
    await p;
    video.rvfcCallbacks[0].cb();
    video.emit("canplay");
    await Promise.resolve();
    assert.equal(resolved, 1);
    assert.equal(video.cancelled.length, 1, "cancel is issued exactly once");
    assert.equal(video.listenerCount(), 0);
  });
});

test("waitForVideoFrameReady (behaviour): timeout path cancels rVFC and removes listeners", async () => {
  const video = fakeVideo();
  await withMockVideoEnv(video, async (timers) => {
    const p = waitForVideoFrameReady({}, 500);
    const timeout = timers.find(t => t.ms === 500);
    assert.ok(timeout);
    timeout.fn();
    await p;
    assert.deepEqual(video.cancelled, [video.rvfcCallbacks[0].id]);
    assert.equal(video.listenerCount(), 0);
  });
});

test("waitForVideoFrameReady (behaviour): already-ready video resolves immediately without listeners; no rVFC support is fine", async () => {
  const ready = fakeVideo();
  ready.readyState = 4; ready.seeking = false;
  await withMockVideoEnv(ready, async () => {
    await waitForVideoFrameReady({}, 500);
    assert.equal(ready.rvfcCallbacks.length, 0);
    assert.equal(ready.listenerCount(), 0);
  });

  const noRvfc = fakeVideo({ withRvfc: false });
  await withMockVideoEnv(noRvfc, async () => {
    const p = waitForVideoFrameReady({}, 500);
    noRvfc.readyState = 3; noRvfc.seeking = false;
    noRvfc.emit("loadeddata");
    await p;
    assert.equal(noRvfc.listenerCount(), 0);
  });
});

/* ---- behavioural: source release, compact topAtlas, planScales, payload rewrites ---- */

test("multiple-rings: materialized is a Set and source/top images are not pinned forever", () => {
  assert.match(mainSrc, /const materialized = new Set\(\);/);
  const topStart = mainSrc.indexOf("function loadTopImage(");
  const topEnd = mainSrc.indexOf("function ensureTopImages(");
  assert.ok(topStart > 0 && topEnd > topStart);
  assert.doesNotMatch(mainSrc.slice(topStart, topEnd), /pinSource/);

  const srcStart = mainSrc.indexOf("async function loadSourceTexture(");
  const srcEnd = mainSrc.indexOf("function releaseSourceTexture(");
  assert.ok(srcStart > 0 && srcEnd > srcStart);
  assert.doesNotMatch(mainSrc.slice(srcStart, srcEnd), /pinSource/);

  // Guard against unindexed packs or zero-wearer deferred bakes getting stuck in pendingSheets forever
  const matStart = mainSrc.indexOf("async function materializeSheet(");
  const matJobIdx = mainSrc.indexOf("const job = Promise.resolve().then(async () => {", matStart);
  const matSrcCheckIdx = mainSrc.indexOf("if (!src || !atlasCtx)", matStart);
  const matRectsCheckIdx = mainSrc.indexOf("if (!initialRects.length)", matStart);
  assert.ok(matSrcCheckIdx > matStart && matSrcCheckIdx < matJobIdx, "missing src/atlasCtx bails before registering pendingSheets");
  assert.ok(matRectsCheckIdx > matSrcCheckIdx && matRectsCheckIdx < matJobIdx, "empty initialRects bails before registering pendingSheets (no sync-finally deadlock)");
});

test("payload-rewrite (behaviour): strips empty ringAppearance and routes/cleans subjectVideo cleanly", () => {
  const prevFoundry = globalThis.foundry;
  const prevConst = globalThis.CONST;
  class FakeForcedDeletion {}
  globalThis.foundry = {
    utils: {
      setProperty(obj, pathStr, val) {
        const parts = pathStr.split(".");
        let cur = obj;
        for (let i = 0; i < parts.length - 1; i++) {
          cur[parts[i]] ??= {};
          cur = cur[parts[i]];
        }
        cur[parts[parts.length - 1]] = val;
      }
    }
  };
  globalThis.CONST = { VIDEO_FILE_EXTENSIONS: { webm: "video/webm" } };

  try {
    // 1. Flat update on token without stored flag: empty write stripped, no deletion noise
    const flatUntouched = { name: "Goblin", "flags.multiple-rings.ringAppearance": "" };
    rewriteEmptyRingAppearanceInPayload(flatUntouched, { doc: { _source: { flags: {} } }, isCreate: false });
    assert.deepEqual(flatUntouched, { name: "Goblin" });

    // 2. Nested update on token without stored flag: empty nested wrapper removed
    const nestedUntouched = { name: "Goblin", flags: { "multiple-rings": { ringAppearance: "" } } };
    rewriteEmptyRingAppearanceInPayload(nestedUntouched, { doc: { _source: { flags: {} } }, isCreate: false });
    assert.deepEqual(nestedUntouched, { name: "Goblin" });

    // 3. Flat update on token WITH stored flag (without ForcedDeletion operator): fallback -=key
    const flatReset = { "flags.multiple-rings.ringAppearance": "" };
    rewriteEmptyRingAppearanceInPayload(flatReset, {
      doc: { _source: { flags: { "multiple-rings": { ringAppearance: "coreBronze" } } } },
      isCreate: false
    });
    assert.deepEqual(flatReset, { "flags.multiple-rings.-=ringAppearance": null });

    // 3b. Foundry v14 ForcedDeletion path for both ringAppearance and subjectVideo
    globalThis.foundry.data = { operators: { ForcedDeletion: FakeForcedDeletion } };
    const flatResetV14 = { "flags.multiple-rings.ringAppearance": "" };
    rewriteEmptyRingAppearanceInPayload(flatResetV14, {
      doc: { _source: { flags: { "multiple-rings": { ringAppearance: "coreBronze" } } } },
      isCreate: false
    });
    assert.ok(flatResetV14["flags.multiple-rings.ringAppearance"] instanceof FakeForcedDeletion);

    const videoToStatic = { "ring.subject.texture": "portrait.webp" };
    rewriteSubjectVideoInPayload(videoToStatic, {
      doc: { _source: { flags: { "multiple-rings": { subjectVideo: "idle.webm" } } } },
      isCreate: false
    });
    assert.ok(videoToStatic["flags.multiple-rings.subjectVideo"] instanceof FakeForcedDeletion);
    delete globalThis.foundry.data;

    // 4. Nested update on token WITH stored flag + another module flag kept intact
    const nestedReset = { flags: { "multiple-rings": { ringAppearance: "", subjectVideo: "a.webm" } } };
    rewriteEmptyRingAppearanceInPayload(nestedReset, {
      doc: { _source: { flags: { "multiple-rings": { ringAppearance: "coreBronze" } } } },
      isCreate: false
    });
    assert.deepEqual(nestedReset, { flags: { "multiple-rings": { subjectVideo: "a.webm", "-=ringAppearance": null } } });

    // 5. Non-empty ring choice stays untouched
    const keepNonEmpty = { "flags.multiple-rings.ringAppearance": "coreSteel" };
    rewriteEmptyRingAppearanceInPayload(keepNonEmpty, {
      doc: { _source: { flags: { "multiple-rings": { ringAppearance: "coreBronze" } } } },
      isCreate: false
    });
    assert.deepEqual(keepNonEmpty, { "flags.multiple-rings.ringAppearance": "coreSteel" });

    // 6. Create payload with empty ringAppearance drops it; video subject routes to flag
    const createPayload = { name: "Orc", "flags.multiple-rings.ringAppearance": "", "ring.subject.texture": "orc.webm" };
    rewriteEmptyRingAppearanceInPayload(createPayload, { doc: null, isCreate: true });
    rewriteSubjectVideoInPayload(createPayload, { doc: null, isCreate: true });
    assert.deepEqual(createPayload, { name: "Orc", "ring.subject.texture": null, "flags.multiple-rings.subjectVideo": "orc.webm" });
  } finally {
    globalThis.foundry = prevFoundry;
    globalThis.CONST = prevConst;
  }
});

test("planScales & bakeOrder (behaviour): intermediate widths, overlay-first packing, compact topHeight", () => {
  const mkPackRects = (id, withOverlay = false, frameSide = 512) => {
    const baseKey = `${id}:med`;
    const rects = [
      { key: baseKey, variant: baseKey, data: { frame: { x: 0, y: 0, w: frameSide, h: frameSide } } },
      { key: `${baseKey}-bkg`, variant: baseKey, data: { frame: { x: 0, y: 0, w: frameSide, h: frameSide } } },
      { key: `${baseKey}-msk`, variant: baseKey, data: { frame: { x: 0, y: 0, w: frameSide, h: frameSide } } }
    ];
    if (withOverlay) {
      rects.push({ key: `${baseKey}-top`, variant: baseKey, isTop: true, data: { frame: { x: 0, y: 0, w: frameSide, h: frameSide } } });
    }
    return rects;
  };

  // Case A: 1 overlay pack + 12 plain packs -> overlay pack packed first, topHeight strictly < height
  const packsA = new Map();
  packsA.set("world", mkPackRects("world", false));
  for (let i = 1; i <= 11; i++) packsA.set(`plain${i}`, mkPackRects(`plain${i}`, false));
  packsA.set("fancyTop", mkPackRects("fancyTop", true));

  const buildPlannerSandbox = (packsMap) => {
    const sb = {
      SCALE_STEPS: [1, 0.9, 0.8, 0.7, 0.6, 0.5, 0.4, 0.3, 0.2, 0.1],
      WORLD_MIN_SCALE: 0.5,
      SLOT_PAD: 4,
      ATLAS_HEADROOM_MIN: 520,
      ATLAS_HEADROOM_MAX: 1024,
      ATLAS_HEADROOM_RATIO: 0.25,
      worldConfigId: "world",
      topLayerClasses: { setTopAtlas() {} },
      materialized: new Set(packsMap.keys()),
      lastUsed: new Map([...packsMap.keys()].map((k, idx) => [k, idx + 1])),
      sheetSources: new Map([...packsMap.entries()].map(([k, rects]) => [k, { rects }])),
      planningSet: () => [...packsMap.keys()],
      bakeRects: (id) => packsMap.get(id) ?? [],
      packScaleCap: () => 1,
      atlasCtx: {},
      topAtlasCtx: {},
      currentPlanNeedTop: true,
      atlasW: 2048,
      atlasH: 4096,
      topAtlasH: 520,
      pack: { x: 0, y: 1200, rowH: 0 }
    };
    const helpersMarker = mainSrc.indexOf("/* Helpers");
    const code = [
      mainSrc.slice(mainSrc.indexOf("function nextStepBelow("), mainSrc.indexOf("function packScale(")),
      mainSrc.slice(mainSrc.indexOf("function scaledFrameSize("), helpersMarker),
      mainSrc.slice(mainSrc.indexOf("function bakeOrder("), mainSrc.indexOf("function variantBaseKey(")),
      mainSrc.slice(mainSrc.indexOf("function mainRects("), mainSrc.indexOf("function flushReportedScales(")),
      mainSrc.slice(mainSrc.indexOf("function computeTopScaleY("), mainSrc.indexOf("function installGeneration(")),
      mainSrc.slice(mainSrc.indexOf("function packFitsAtlas("), mainSrc.indexOf("function frameEntry("))
    ].join("\n");
    vm.runInNewContext(code, sb);
    return sb;
  };

  const sbA = buildPlannerSandbox(packsA);
  const planA = sbA.planScales(16384);
  assert.equal(planA.order[0], "fancyTop", "overlay pack is packed into the top rows first");
  assert.equal(planA.needTop, true);
  assert.ok(planA.topHeight > 0 && planA.topHeight < planA.height, `compact topHeight (${planA.topHeight}) should be strictly less than atlas height (${planA.height})`);
  assert.ok(planA.topHeight <= 520, `single 512px overlay pack should keep topHeight <= 520 (got ${planA.topHeight})`);
  const scaleY = sbA.computeTopScaleY({ height: planA.height }, { height: planA.topHeight });
  assert.ok(Math.abs(scaleY - planA.height / planA.topHeight) < 1e-9);

  // packFitsAtlas: plain pack fits below topAtlasH, new overlay pack below topAtlasH forces replan
  assert.equal(sbA.packFitsAtlas("newPlain", 1, mkPackRects("newPlain", false)), true);
  assert.equal(sbA.packFitsAtlas("newTop", 1, mkPackRects("newTop", true)), false);

  // Case B: overflowing 2048 width with maxSide=8192 picks intermediate 4096 (not jumping straight to 8192)
  const packsB = new Map();
  packsB.set("world", mkPackRects("world", false, 512));
  for (let i = 1; i <= 25; i++) packsB.set(`p${i}`, mkPackRects(`p${i}`, false, 512));
  const sbB = buildPlannerSandbox(packsB);
  const planB = sbB.planScales(8192);
  assert.equal(planB.width, 4096, `expected intermediate 4096 width instead of jumping straight to 8192 (got ${planB.width})`);
  assert.equal(Math.min(...planB.assign.values()), 1, "preserves 100% scale at 4096 width");
});

test("releaseSourceTexture & releasePackTopImages (behaviour): unloads after bake and respects shared active jobs", async () => {
  const unloaded = [];
  const unpinned = [];
  const cacheMap = new Map([
    ["rings/a.webp", { id: "a" }],
    ["rings/top.webp", { id: "top" }],
    ["rings/shared.webp", { id: "shared" }]
  ]);
  const sb = {
    booted: true,
    worldConfigId: "world",
    rebuildInProgress: false,
    pendingSheets: new Map(),
    variantJobs: new Map(),
    overlayRetryJobs: new Map(),
    stagedTextures: new Map(),
    inFlightUnloads: new Map(),
    failedTopImages: new Map(),
    FAILED_RETRY_MS: 60_000,
    resolvedTopImages: new Map([["rings/top.webp", { id: "top" }]]),
    topImageCache: new Map([["rings/top.webp", Promise.resolve({ id: "top" })]]),
    resolveSheetURL: (img) => img,
    sheetSources: new Map([
      ["packA", { imgPath: "rings/a.webp", rects: [{ isTop: true, imageOverride: "rings/top.webp" }] }],
      ["packB", { imgPath: "rings/shared.webp", rects: [] }],
      ["packC", { imgPath: null, metaImage: "rings/shared.webp", sheetSrc: "rings/c.json", rects: [] }]
    ]),
    foundry: {
      canvas: { TextureLoader: { unpinSource: (p) => unpinned.push(p) } },
      utils: { getCacheBustURL: (p) => p }
    },
    PIXI: {
      Assets: {
        cache: { has: (k) => cacheMap.has(k) },
        unload: (k) => { unloaded.push(k); cacheMap.delete(k); return Promise.resolve(); }
      }
    }
  };
  const code = mainSrc.slice(mainSrc.indexOf("function sourceImgPath("), mainSrc.indexOf("function registerAtlasSlot("));
  vm.runInNewContext(code, sb);

  // Release packA (no active jobs): both overlay image and sheet image unload
  sb.releasePackTopImages("packA");
  sb.releaseSourceTexture("packA");
  assert.deepEqual(unloaded, ["rings/top.webp", "rings/a.webp"]);
  assert.equal(sb.resolvedTopImages.size, 0);
  assert.equal(sb.topImageCache.size, 0);

  // Shared sheet image while packC is pending even with uninitialized imgPath: must NOT unload
  sb.pendingSheets.set("packC", Promise.resolve(true));
  sb.releaseSourceTexture("packB");
  assert.equal(cacheMap.has("rings/shared.webp"), true, "shared image stays loaded while packC is baking");

  // Once packC finishes, release unloads it
  sb.pendingSheets.delete("packC");
  sb.releaseSourceTexture("packC");
  assert.equal(cacheMap.has("rings/shared.webp"), false, "shared image unloads once no active job needs it");
  await Promise.resolve();
});

test("ring-gallery: filtering, source sorting, scale draw box, thumbnail cache keys, and ru/en i18n parity", async () => {
  const gallery = await import("../scripts/ring-gallery.mjs");
  const entries = [
    { id: "coreSteel", label: "Стальное кольцо", source: "Foundry VTT", hasOverlay: false, scale: 1 },
    { id: "csRingsHighNoon", label: "Ковбой", source: "Empyrea", hasOverlay: true, scale: 1.0274 },
    { id: "empyreaAmethyst", label: "Аметист", source: "Empyrea", hasOverlay: false, scale: 1.009 }
  ];

  assert.deepEqual(gallery.sortPackSources(["Zeta", "Foundry VTT", "Empyrea"], "en"),
    ["Foundry VTT", "Empyrea", "Zeta"]);

  // Unfiltered + source + search query
  assert.deepEqual(entries.filter(e => gallery.matchesGalleryFilter(e, {})).map(e => e.id),
    ["coreSteel", "csRingsHighNoon", "empyreaAmethyst"]);
  assert.deepEqual(entries.filter(e => gallery.matchesGalleryFilter(e, { source: "Empyrea", query: "амет" })).map(e => e.id),
    ["empyreaAmethyst"]);
  assert.deepEqual(entries.filter(e => gallery.matchesGalleryFilter(e, { query: "Foundry" })).map(e => e.id),
    ["coreSteel"]);

  // Scale-adjusted thumbnail draw box (e.g. 2x rings multiplied by config.scale)
  const box1 = gallery.computeThumbDrawBox(128, 1);
  const box2 = gallery.computeThumbDrawBox(128, 2.25);
  const boxInvalid = gallery.computeThumbDrawBox(128, NaN);
  assert.ok(Math.abs(box2.drawSize - box1.drawSize * 2.25) < 1e-6, "drawSize scales linearly by pack scale");
  assert.ok(box2.offset < 0, "oversized pack centers negative offset so ring core aligns");
  assert.deepEqual(boxInvalid, box1, "invalid scale falls back to 1");

  // Cache key stability and invalidation on frame/url/scale change
  const baseEntry = {
    id: "packA",
    scale: 1,
    thumb: {
      imgUrl: "https://example.com/a.webp",
      ringRect: { x: 0, y: 0, w: 512, h: 512 },
      bkgRect: { x: 512, y: 0, w: 512, h: 512 },
      topRect: { x: 0, y: 512, w: 512, h: 512 },
      topImgUrl: null
    }
  };
  const k1 = gallery.buildThumbCacheKey(baseEntry);
  const k2 = gallery.buildThumbCacheKey({ ...baseEntry, thumb: { ...baseEntry.thumb, imgUrl: "https://example.com/b.webp" } });
  const k3 = gallery.buildThumbCacheKey({ ...baseEntry, scale: 2.2467 });
  assert.ok(k1 && k2 && k1 !== k2, "cache key changes when sheet image URL changes");
  assert.ok(k3 && k3 !== k1, "cache key changes when pack scale changes");

  // i18n parity between ru.json and en.json
  const ru = JSON.parse(fs.readFileSync(path.join(__dirname, "../lang/ru.json"), "utf8"));
  const en = JSON.parse(fs.readFileSync(path.join(__dirname, "../lang/en.json"), "utf8"));
  assert.deepEqual(Object.keys(ru).sort(), Object.keys(en).sort(), "ru.json and en.json have identical keys");
});

test("ring-cache: variant cache keys, oversize rejection, and hover LRU ownership/eviction", async () => {
  const rc = await import("../scripts/ring-cache.mjs");
  const rects = [
    { key: "p:med", variant: "p:med", data: { frame: { x: 0, y: 0, w: 512, h: 512 } } },
    { key: "p:med-bkg", variant: "p:med", data: { frame: { x: 512, y: 0, w: 512, h: 512 } } },
    { key: "p:med-top", variant: "p:med", isTop: true, imageOverride: "top.webp", data: { frame: { x: 0, y: 0, w: 512, h: 512 } } }
  ];
  const k1 = rc.buildVariantCacheKey("p", "p:med", "https://ex/a.webp", rects);
  const k2 = rc.buildVariantCacheKey("p", "p:med", "https://ex/b.webp", rects);
  assert.ok(k1 && k2 && k1 !== k2, "variant cache key invalidates on sheet URL change");

  // Gargantuan 2048px frames are intentionally excluded from compact strip cache
  const hugeRects = [{ key: "p:gnt", variant: "p:gnt", data: { frame: { x: 0, y: 0, w: 2048, h: 2048 } } }];
  assert.equal(rc.buildVariantCacheKey("p", "p:gnt", "https://ex/a.webp", hugeRects), null);

  // Hover LRU: holds up to 4 bitmaps, closes evicted entries, transfers ownership on take()
  rc.clearPrefetchCache();
  const mkBmp = (name) => ({ name, width: 512, height: 512, closed: 0, close() { this.closed++; this.width = 0; } });
  const bmps = [mkBmp("b1"), mkBmp("b2"), mkBmp("b3"), mkBmp("b4"), mkBmp("b5")];
  for (let i = 0; i < bmps.length; i++) {
    rc._testHoverCache.store(`k${i + 1}`, bmps[i], { "p:med": { x: 0, y: 0, w: 512, h: 512 } });
  }
  assert.equal(rc._testHoverCache.size(), 4, "hover LRU caps at 4 entries");
  assert.equal(bmps[0].closed, 1, "oldest hovered bitmap is closed immediately on eviction");
  assert.equal(rc._testHoverCache.has("k1"), false);

  const taken = await rc.takeCachedVariantStrip("k2");
  assert.ok(taken && taken.source === bmps[1], "takeCachedVariantStrip hits hover LRU in 0ms");
  assert.equal(rc._testHoverCache.has("k2"), false, "entry detached so caller owns bitmap lifecycle");
  taken.close();
  assert.equal(bmps[1].closed, 1);

  rc.clearPrefetchCache();
  assert.equal(rc._testHoverCache.size(), 0);
  assert.equal(bmps[2].closed, 1);
  assert.equal(bmps[3].closed, 1);
  assert.equal(bmps[4].closed, 1);
});

test("blitPackFromRetired & bakeSheetPixelsFromStrips (behaviour): fast blit, no-upscale guard, overlay guard", () => {
  const drawsMain = [];
  const drawsTop = [];
  const mkCtx = (log) => ({ drawImage: (...args) => log.push(args) });
  const mkSand = () => {
    const sb = {
      META_KEYS: ["ringColor", "backgroundColor", "colorBand", "gridTarget", "ringThickness"],
      SLOT_PAD: 4,
      atlasW: 2048,
      atlasH: 2048,
      atlasCtx: mkCtx(drawsMain),
      topAtlasCtx: mkCtx(drawsTop),
      topAtlasCanvas: { height: 1024 },
      atlasBaseTexture: { id: "newBT" },
      atlasSheet: { data: { frames: {} } },
      deferredFrameTextures: new Map(),
      pendingSlots: new Map(),
      sheetSlots: new Map(),
      bakedVariantsCache: new Map(),
      bakedTopVariants: new Set(),
      pendingTopVariants: new Set(),
      pack: { x: 0, y: 0, rowH: 0 },
      scaleAssignments: new Map([["packA", 1]]),
      packScaleCap: () => 1,
      retiredAtlas: {
        canvas: { id: "oldMain" },
        topCanvas: { id: "oldTop", height: 520 },
        slots: new Map([["packA", [
          { key: "packA:med", x: 0, y: 0, w: 512, h: 512 },
          { key: "packA:med-bkg", x: 516, y: 0, w: 512, h: 512 }
        ]]]),
        bakedTopVariants: new Set(["packA:med"])
      },
      warnCapacityOnce() {},
      PIXI: {
        Rectangle: class { constructor(x, y, w, h) { Object.assign(this, { x, y, w, h }); } },
        Texture: class {
          constructor(bt, rect) { this.bt = bt; this.rect = rect; }
          static removeFromCache() {}
        },
        BaseTexture: { removeFromCache() {} },
        Assets: { cache: new Map() }
      }
    };
    const code = [
      mainSrc.slice(mainSrc.indexOf("function packScale("), mainSrc.indexOf("/* Helpers")),
      mainSrc.slice(mainSrc.indexOf("function mainRects("), mainSrc.indexOf("function flushReportedScales(")),
      mainSrc.slice(mainSrc.indexOf("function clearPixiFrameCache("), mainSrc.indexOf("function ensureSheetFramesCached(")),
      mainSrc.slice(mainSrc.indexOf("function frameEntry("), mainSrc.indexOf("const META_KEYS")),
      mainSrc.slice(mainSrc.indexOf("function registerAtlasSlot("), mainSrc.indexOf("function variantCacheKeyFor(")),
      mainSrc.slice(mainSrc.indexOf("function bakeSheetPixelsFromStrips("), mainSrc.indexOf("function commitAtlas("))
    ].join("\n");
    vm.runInNewContext(code, sb);
    return sb;
  };

  const rects = [
    { key: "packA:med", variant: "packA:med", data: { frame: { x: 0, y: 0, w: 512, h: 512 } } },
    { key: "packA:med-bkg", variant: "packA:med", data: { frame: { x: 512, y: 0, w: 512, h: 512 } } },
    { key: "packA:med-top", variant: "packA:med", isTop: true, data: { frame: { x: 0, y: 0, w: 512, h: 512 } } }
  ];

  // 1. 1:1 blit succeeds and copies both main + top without loading full sheet
  const sb1 = mkSand();
  assert.equal(sb1.blitPackFromRetired("packA", rects, { defer: true }), true);
  assert.equal(drawsMain.length, 2);
  assert.equal(drawsTop.length, 1);
  assert.equal(sb1.pendingTopVariants.has("packA:med"), true);

  // 2. Upscale guard: old slot 256px cannot blit to 512px -> returns false cleanly
  const sb2 = mkSand();
  sb2.retiredAtlas.slots.get("packA")[0].w = 256;
  sb2.retiredAtlas.slots.get("packA")[0].h = 256;
  assert.equal(sb2.blitPackFromRetired("packA", rects, { defer: true }), false);
  assert.deepEqual(sb2.pack, { x: 0, y: 0, rowH: 0 }, "failed blit leaves pack cursor untouched");

  // 3. Missing top overlay in retiredAtlas -> returns false cleanly
  const sb3 = mkSand();
  sb3.retiredAtlas.bakedTopVariants.clear();
  assert.equal(sb3.blitPackFromRetired("packA", rects, { defer: true }), false);

  // 4. bakeSheetPixelsFromStrips draws main + top atomically from strip bitmap
  drawsMain.length = 0; drawsTop.length = 0;
  const sb4 = mkSand();
  const strips = new Map([["packA:med", {
    source: { id: "stripBmp" },
    slots: {
      "packA:med": { x: 0, y: 0, w: 512, h: 512 },
      "packA:med-bkg": { x: 512, y: 0, w: 512, h: 512 },
      "top:packA:med": { x: 1024, y: 0, w: 512, h: 512 }
    }
  }]]);
  assert.equal(sb4.bakeSheetPixelsFromStrips("packA", strips, rects, { defer: true }), true);
  assert.equal(drawsMain.length, 2);
  assert.equal(drawsTop.length, 1);
  assert.equal(drawsTop[0][1], 1024, "overlay sampled from its top: slot X offset in strip");
});

test("drawBakedRingThumb (behaviour): reads retiredAtlas during pendingGenerationSwap and supports readiness probe", async () => {
  const { computeThumbDrawBox } = await import("../scripts/ring-gallery.mjs");
  const drawn = [];
  const targetCtx = { clearRect() {}, drawImage: (...args) => drawn.push(args) };
  const sb = {
    pendingGenerationSwap: true,
    atlasCanvas: { id: "emptyNewMain" },
    topAtlasCanvas: { id: "emptyNewTop", height: 520 },
    topAtlasH: 520,
    sheetSlots: new Map(),
    retiredAtlas: {
      canvas: { id: "liveOldMain" },
      topCanvas: { id: "liveOldTop", height: 520 },
      topH: 520,
      slots: new Map([["packA", [{ key: "packA:med", x: 0, y: 0, w: 512, h: 512 }]]]),
      bakedTopVariants: new Set(["packA:med"])
    },
    bakedTopVariants: new Set(),
    materialized: new Set(["packA"]),
    sheetScale: new Map([["packA", 1]]),
    sheetSources: new Map([["packA", { rects: [{ isTop: true, variant: "packA:med" }] }]]),
    resolveVariantKey: () => "packA:med",
    computeThumbDrawBox
  };
  const code = mainSrc.slice(
    mainSrc.indexOf("function drawBakedRingThumb("),
    mainSrc.indexOf("function getGalleryEntries(")
  );
  vm.runInNewContext(code, sb);

  // Readiness probe without ctx (checks min size to avoid caching degraded blurry slots)
  assert.equal(sb.drawBakedRingThumb("packA", null, 128), true);
  assert.equal(sb.drawBakedRingThumb("packA", null, 1024), false);
  assert.equal(sb.drawBakedRingThumb("unbaked", null, 128), false);

  // Drawing during swap reads retiredAtlas, not emptyNewMain
  assert.equal(sb.drawBakedRingThumb("packA", targetCtx, 128), true);
  assert.equal(drawn.length, 2);
  assert.equal(drawn[0][0].id, "liveOldMain");
  assert.equal(drawn[1][0].id, "liveOldTop");

  // Missing top overlay refuses thumbnail so IndexedDB never caches incomplete art
  drawn.length = 0;
  sb.retiredAtlas.bakedTopVariants.clear();
  assert.equal(sb.drawBakedRingThumb("packA", null, 128), false);
  assert.equal(sb.drawBakedRingThumb("packA", targetCtx, 128), false);
  assert.equal(drawn.length, 0);

  // Plain pack without overlay still renders normally
  sb.sheetSources.set("packA", { rects: [] });
  assert.equal(sb.drawBakedRingThumb("packA", targetCtx, 128), true);
  assert.equal(drawn.length, 1);
});

test("usePendingOrWorldFallback (behaviour): keeps previous baked ring while new pack bakes, falls back to world on unknown/failed", () => {
  const sb = {
    worldConfigId: "coreSteel",
    moduleContext: { allowed: null, renderPack: null },
    lastRenderedPackOf: new WeakMap(),
    lastRenderedPackByDoc: new Map(),
    sheetFrameIds: new Map([["coreSteel", new Set()], ["packA", new Set()], ["packB", new Set()]]),
    materialized: new Set(["coreSteel", "packA"]),
    failed: new Set(),
    isFailed: (id) => sb.failed.has(id),
    tokenDocOf: (t) => t?.document ?? null,
    bakedVariantsOf: (id) => id === "packA"
      ? new Set(["packA:med"])
      : (id === "coreSteel" ? new Set(["coreSteel:med"]) : new Set()),
    foundry: { canvas: { placeables: { tokens: { TokenRing: { texturesData: { "packA:med": {}, "coreSteel:med": {} } } } } } }
  };
  const code = mainSrc.slice(
    mainSrc.indexOf("function docRenderKey("),
    mainSrc.indexOf("function applyRingContextInner(")
  );
  vm.runInNewContext(code, sb);

  const origTok = { document: { id: "tok1" } };
  const previewClone = { document: { id: "tok1" } };
  sb.recordRenderedPack(origTok, "packA");

  // 1. Switching to unbaked valid packB on preview clone holds packA (no flash to coreSteel!)
  sb.usePendingOrWorldFallback(previewClone, "packB");
  assert.equal(sb.moduleContext.renderPack, "packA");
  assert.equal(sb.moduleContext.allowed.has("packA:med"), true);

  // 2. Switching to unknown pack falls back to world default
  sb.usePendingOrWorldFallback(previewClone, "unknownPack");
  assert.equal(sb.moduleContext.renderPack, "coreSteel");

  // 3. Switching to failed pack falls back to world default
  sb.failed.add("packB");
  sb.usePendingOrWorldFallback(previewClone, "packB");
  assert.equal(sb.moduleContext.renderPack, "coreSteel");
});

test("resolveEffectOverride & getEffectiveSubjectVideo (behaviour): AE priority, both key forms, explicit empty reset", () => {
  const prevFoundry = globalThis.foundry;
  globalThis.foundry = {
    utils: {
      getProperty(obj, pathStr) {
        let cur = obj;
        for (const p of pathStr.split(".")) {
          if (cur == null) return undefined;
          cur = cur[p];
        }
        return cur;
      }
    }
  };
  try {
    const mkFx = (active, changes) => ({ active, system: { changes } });
    const actor = {
      documentName: "Actor",
      appliedEffects: [
        mkFx(false, [{ key: "flags.multiple-rings.subjectVideo", value: "disabled.webm", priority: 99 }]),
        mkFx(true, [{ key: "flags.multiple-rings.subjectVideo", value: "low.webm", priority: 40 }]),
        mkFx(true, [{ key: "token.flags.multiple-rings.subjectVideo", value: "high.webm", priority: 60 }])
      ]
    };
    const doc = {
      documentName: "Token",
      actorLink: true,
      actor,
      flags: { "multiple-rings": { subjectVideo: "own.webm" } },
      _source: { flags: { "multiple-rings": { subjectVideo: "own.webm" } } }
    };
    assert.equal(getEffectiveSubjectVideo(doc), "high.webm");

    // Tie priority: later effect wins
    actor.appliedEffects.push(mkFx(true, [{ key: "flags.multiple-rings.subjectVideo", value: "later.webm", priority: 60 }]));
    assert.equal(getEffectiveSubjectVideo(doc), "later.webm");

    // Explicit empty string override disables own video (e.g. petrification effect)
    actor.appliedEffects.push(mkFx(true, [{ key: "flags.multiple-rings.subjectVideo", value: "", priority: 70 }]));
    assert.equal(getEffectiveSubjectVideo(doc), "");

    // Removing overrides restores own stored flag
    actor.appliedEffects.length = 0;
    assert.equal(getEffectiveSubjectVideo(doc), "own.webm");

    // Direct resolveEffectOverride returns undefined when no active effect matches
    assert.equal(resolveEffectOverride(actor, k => k === "flags.multiple-rings.ringAppearance"), undefined);
  } finally {
    globalThis.foundry = prevFoundry;
  }
});

test("materializeSheet (behaviour): zero-wearer deferred call never strands pack in pendingSheets", async () => {
  const sb = {
    MODULE_ID: "multiple-rings",
    materialized: new Set(),
    pendingSheets: new Map(),
    warnedNoWearers: new Set(),
    sheetSources: new Map([["packA", { rects: [] }]]),
    atlasCtx: {},
    isFailed: () => false,
    markFailed() {},
    bakeRects: () => [],
    console: { log() {}, warn() {} }
  };
  const code = mainSrc.slice(
    mainSrc.indexOf("async function materializeSheet("),
    mainSrc.indexOf("function ensureForToken(")
  );
  vm.runInNewContext(code, sb);

  const res1 = await sb.materializeSheet("packA");
  assert.equal(res1, "deferred");
  assert.equal(sb.pendingSheets.has("packA"), false, "pack must not remain stuck in pendingSheets after deferred bail");
});

test("openRingGallery (behaviour): rapid duplicate calls reuse instance; reopen during close animation preserves instances map", async () => {
  const prevFoundry = globalThis.foundry;
  const instances = new Map();
  class FakeAppV2 {
    static DEFAULT_OPTIONS = { id: "mrings-ring-gallery" };
    constructor(opts = {}) {
      this.id = opts.id ?? this.constructor.DEFAULT_OPTIONS.id;
      this.rendered = false;
      this._finishClose = null;
    }
    render() {
      this.rendered = true;
      instances.set(this.id, this);
      return Promise.resolve(this);
    }
    bringToFront() {}
    _tearDown() {}
    close() {
      return new Promise((resolve) => {
        this._finishClose = () => {
          this._tearDown();
          this.rendered = false;
          instances.delete(this.id);
          resolve(this);
        };
      });
    }
  }
  globalThis.foundry = { applications: { api: { ApplicationV2: FakeAppV2 }, instances } };
  try {
    const { openRingGallery, syncRingGallerySelection, closeRingGalleryForApp } = await import("../scripts/ring-gallery.mjs");
    const g1 = openRingGallery({ selectedId: "a", getEntries: () => [] });
    const g2 = openRingGallery({ selectedId: "b", getEntries: () => [] });
    assert.equal(g1, g2, "second synchronous call before render completes must reuse existing gallery");

    // Standalone gallery (no ownerApp) must NOT be hijacked by syncRingGallerySelection(ownerApp)
    syncRingGallerySelection({ id: "otherTokenConfig" }, "hijacked");
    assert.equal(g1._ctx.selectedId, "b");

    // Start async close animation, then reopen before animation completes
    const closePromise = g1.close();
    const g3 = openRingGallery({ selectedId: "c", getEntries: () => [] });
    assert.notEqual(g3, g1);
    assert.notEqual(g3.id, g1.id, "reopening during close animation allocates a distinct id");
    // Finish old window's close animation: must NOT delete g3 from instances!
    g1._finishClose();
    await closePromise;
    assert.equal(instances.get(g3.id), g3, "old close animation must not evict new live gallery from instances");

    const p3 = g3.close();
    g3._finishClose();
    await p3;
    closeRingGalleryForApp(null);
  } finally {
    globalThis.foundry = prevFoundry;
  }
});

test("payload-rewrite & operators (behaviour): ForcedDeletion, ForcedReplacement, null flags, undefined texture, AE type/phase", () => {
  const prevFoundry = globalThis.foundry;
  const prevConst = globalThis.CONST;
  class DataFieldOperator {
    constructor(v) { this.value = v; }
    static get(v) { return v instanceof DataFieldOperator ? v.value : v; }
  }
  class ForcedDeletion extends DataFieldOperator {}
  class ForcedReplacement extends DataFieldOperator {
    static create(v) {
      return new Proxy(new ForcedReplacement(v), {
        ownKeys: (t) => (t.value && typeof t.value === "object" ? Reflect.ownKeys(t.value) : []),
        get: (t, p, r) => (Reflect.has(t, p) ? Reflect.get(t, p, r) : t.value?.[p]),
        getOwnPropertyDescriptor: (t, p) => (t.value && typeof t.value === "object" ? Reflect.getOwnPropertyDescriptor(t.value, p) : undefined)
      });
    }
  }
  globalThis.foundry = {
    data: { operators: { DataFieldOperator, ForcedDeletion, ForcedReplacement } },
    documents: { ActiveEffect: { CHANGE_TYPES: { override: { defaultPriority: 50 }, custom: { defaultPriority: 0 } } } },
    utils: {
      setProperty(obj, pathStr, val) {
        const parts = pathStr.split(".");
        let cur = obj;
        for (let i = 0; i < parts.length - 1; i++) {
          cur[parts[i]] ??= {};
          cur = cur[parts[i]];
        }
        cur[parts[parts.length - 1]] = val;
      }
    }
  };
  globalThis.CONST = { VIDEO_FILE_EXTENSIONS: { webm: "video/webm" } };
  try {
    // 1. diffTouchesModuleFlag detects v14 operators & null
    assert.equal(diffTouchesModuleFlag(new ForcedDeletion(), "ringAppearance"), true);
    assert.equal(diffTouchesModuleFlag(ForcedReplacement.create({}), "ringAppearance"), true);
    assert.equal(diffTouchesModuleFlag({ "multiple-rings": new ForcedDeletion() }, "ringAppearance"), true);
    assert.equal(diffTouchesModuleFlag({ "multiple-rings": ForcedReplacement.create({}) }, "ringAppearance"), true);
    assert.equal(diffTouchesModuleFlag({ "multiple-rings": null }, "ringAppearance"), true);
    assert.equal(diffTouchesModuleFlag({ "other-mod": { a: 1 } }, "ringAppearance"), false);

    // 2. rewriteSubjectVideoInPayload ignores undefined and does not crash on null / operators
    const undefPayload = { "ring.subject.texture": undefined };
    rewriteSubjectVideoInPayload(undefPayload, {
      doc: { _source: { flags: { "multiple-rings": { subjectVideo: "keep.webm" } } } },
      isCreate: false
    });
    assert.deepEqual(undefPayload, { "ring.subject.texture": undefined });

    const nullFlagsPayload = { "ring.subject.texture": "hero.webm", flags: { "multiple-rings": null } };
    assert.doesNotThrow(() => rewriteSubjectVideoInPayload(nullFlagsPayload, { isCreate: false }));
    assert.equal(nullFlagsPayload["ring.subject.texture"], "hero.webm", "never silently wipe video path when flags override blocks persistence");
    assert.equal(nullFlagsPayload.flags["multiple-rings"], null);

    // 3. rewriteEmptyRingAppearanceInPayload does not unwrap/destroy ForcedReplacement
    const repl = ForcedReplacement.create({ ringAppearance: "" });
    const replPayload = { flags: { "multiple-rings": repl } };
    rewriteEmptyRingAppearanceInPayload(replPayload, { isCreate: false });
    assert.equal(replPayload.flags["multiple-rings"], repl);

    // 4. resolveEffectOverride respects change.type and phase ordering (final > aura > initial)
    const actor = {
      appliedEffects: [
        { active: true, system: { changes: [{ key: "flags.multiple-rings.ringAppearance", type: "custom", value: "ignoredCustom", priority: 99, phase: "final" }] } },
        { active: true, system: { changes: [{ key: "flags.multiple-rings.ringAppearance", type: "override", value: "initHigh", priority: 90, phase: "initial" }] } },
        { active: true, system: { changes: [{ key: "flags.multiple-rings.ringAppearance", type: "override", value: "finalLow", priority: 10, phase: "final" }] } }
      ]
    };
    assert.equal(resolveEffectOverride(actor, k => k === "flags.multiple-rings.ringAppearance"), "finalLow");
  } finally {
    globalThis.foundry = prevFoundry;
    globalThis.CONST = prevConst;
  }
});

test("applyDerivedSubjectVideo (behaviour): hides secret token video from non-GM clients", () => {
  const prevGame = globalThis.game;
  const prevFoundry = globalThis.foundry;
  const prevConst = globalThis.CONST;
  globalThis.foundry = {
    utils: {
      getProperty(obj, pathStr) {
        let cur = obj;
        for (const p of pathStr.split(".")) { if (cur == null) return undefined; cur = cur[p]; }
        return cur;
      }
    }
  };
  globalThis.CONST = { VIDEO_FILE_EXTENSIONS: { webm: "video/webm" } };
  try {
    const mkDoc = () => ({
      documentName: "Token",
      hidden: true,
      ring: { enabled: true, subject: { texture: null } },
      _source: { ring: { subject: { texture: null } }, flags: { "multiple-rings": { subjectVideo: "secret.webm" } } }
    });
    // Non-GM must not get derived video texture on hidden token
    globalThis.game = { user: { isGM: false } };
    const docPlayer = mkDoc();
    applyDerivedSubjectVideo(docPlayer);
    assert.equal(docPlayer.ring.subject.texture, null);

    // GM does get derived video texture on hidden token
    globalThis.game = { user: { isGM: true } };
    const docGm = mkDoc();
    applyDerivedSubjectVideo(docGm);
    assert.equal(docGm.ring.subject.texture, "secret.webm");
  } finally {
    globalThis.game = prevGame;
    globalThis.foundry = prevFoundry;
    globalThis.CONST = prevConst;
  }
});

test("fixLowScalePadding (behaviour): preserves fitRatio when !hasDistinctSubjectTexture and c0 < 1", () => {
  const sb = {
    CONFIG: { Token: { ring: { shaderClass: { nullUvs: [0, 0] } } } }
  };
  const code = mainSrc.slice(
    mainSrc.indexOf("function computeFitScaleRatio("),
    mainSrc.indexOf("function runConfigureSize(")
  );
  vm.runInNewContext(code, sb);

  const uvCalls = [];
  const FakeRingCls = {
    getTextureUVs(name, sc) { uvCalls.push({ name, sc }); return [sc]; }
  };
  // 2x1 token with 2:1 portrait, contain fit, no distinct subject -> fitRatio = 2.0
  // At c0 = 0.95 -> effectiveC = 1.9 >= 1 -> no extra scalePadding, scaleCorrection = 1.9 (no 2x jump!)
  const ring = {
    constructor: FakeRingCls,
    ringName: "r", bkgName: "b", maskName: "m",
    scaleCorrection: 1, scaleAdjustmentX: 1, scaleAdjustmentY: 1,
    token: {
      mesh: { texture: { width: 1000, height: 500 }, paddingX: 999, paddingY: 999 },
      document: {
        hasDistinctSubjectTexture: false,
        texture: { fit: "contain" },
        ring: { subject: { scale: 0.95 } },
        getSize: () => ({ width: 200, height: 100 })
      }
    }
  };
  sb.fixLowScalePadding(ring, { fit: "contain", scaleMultiplier: 1 });
  assert.ok(Math.abs(ring.scaleCorrection - 1.9) < 1e-6);
  assert.equal(ring.token.mesh.paddingX, 0);
  assert.equal(ring.token.mesh.paddingY, 250);
  assert.equal(ring.scaleAdjustmentX, 1);
  assert.equal(ring.scaleAdjustmentY, 0.5);

  // At c0 = 0.4 -> effectiveC = 0.8 < 1 -> smooth padding for 0.8
  ring.token.document.ring.subject.scale = 0.4;
  sb.fixLowScalePadding(ring, { fit: "contain", scaleMultiplier: 1 });
  assert.equal(ring.scaleCorrection, 1);
  assert.ok(Math.abs(ring.scaleAdjustmentX - 0.8) < 1e-6);
  assert.ok(Math.abs(ring.scaleAdjustmentY - 0.4) < 1e-6);
});

test("createIdbStore (behaviour): onblocked resolves null without hanging and resets dbPromise", async () => {
  const prevIdb = globalThis.indexedDB;
  let calls = 0;
  globalThis.indexedDB = {
    open() {
      calls++;
      const req = {};
      setTimeout(() => req.onblocked?.(), 0);
      return req;
    }
  };
  try {
    const { createIdbStore } = await import("../scripts/ring-cache.mjs");
    const store = createIdbStore("test-blocked-db", "s");
    const db1 = await store.open();
    assert.equal(db1, null);
    const db2 = await store.open();
    assert.equal(db2, null);
    assert.equal(calls, 2, "dbPromise resets after onblocked so future opens can retry");
  } finally {
    globalThis.indexedDB = prevIdb;
  }
});

test("Round 2 (behaviour): trailing whitespace, exact prototypeToken.flags, ForcedReplacement, and compendium Scene/Actor updates", async () => {
  const prevFoundry = globalThis.foundry;
  const prevConst = globalThis.CONST;
  const prevGame = globalThis.game;
  class DataFieldOperator {
    constructor(v) { this.value = v; }
    static get(v) { return v instanceof DataFieldOperator ? v.value : v; }
  }
  class ForcedDeletion extends DataFieldOperator {}
  class ForcedReplacement extends DataFieldOperator {
    static create(v) {
      return new Proxy(new ForcedReplacement(v), {
        ownKeys: (t) => (t.value && typeof t.value === "object" ? Reflect.ownKeys(t.value) : []),
        get: (t, p, r) => (Reflect.has(t, p) ? Reflect.get(t, p, r) : t.value?.[p]),
        getOwnPropertyDescriptor: (t, p) => (t.value && typeof t.value === "object" ? Reflect.getOwnPropertyDescriptor(t.value, p) : undefined)
      });
    }
  }
  const setProp = (obj, pathStr, val) => {
    const parts = pathStr.split(".");
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) {
      cur[parts[i]] ??= {};
      cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = val;
  };
  globalThis.foundry = {
    data: { operators: { DataFieldOperator, ForcedDeletion, ForcedReplacement } },
    utils: { setProperty: setProp }
  };
  globalThis.CONST = { VIDEO_FILE_EXTENSIONS: { webm: "video/webm" } };

  try {
    // 1. Trailing whitespace video path
    assert.equal(hasVideoExtension("hero.webm "), true);
    const trimPayload = { "ring.subject.texture": "  hero.webm  " };
    rewriteSubjectVideoInPayload(trimPayload, { isCreate: true });
    assert.deepEqual(trimPayload, { "ring.subject.texture": null, "flags.multiple-rings.subjectVideo": "hero.webm" });

    // 2. Exact flat "prototypeToken.flags" key is preserved across expandObject
    const flatFlagsObj = {
      prototypeToken: { "ring.subject.texture": "hero.webm" },
      "prototypeToken.flags": { "multiple-rings": { foo: 1 } }
    };
    rewriteSubjectVideoInPayload(flatFlagsObj, { prefix: "prototypeToken", isCreate: false });
    assert.equal(flatFlagsObj.prototypeToken["ring.subject.texture"], null);
    const expandedFlatFlags = flatFlagsObj["prototypeToken.flags"] ?? flatFlagsObj.prototypeToken.flags;
    assert.deepEqual(expandedFlatFlags, { "multiple-rings": { foo: 1, subjectVideo: "hero.webm" } });

    // 3. ForcedReplacement on ring.subject.texture & on prototypeToken container
    const frLeaf = { "ring.subject.texture": ForcedReplacement.create("leaf.webm") };
    rewriteSubjectVideoInPayload(frLeaf, { isCreate: true });
    assert.equal(frLeaf["ring.subject.texture"], null);
    assert.equal(frLeaf["flags.multiple-rings.subjectVideo"], "leaf.webm");

    const innerProto = { ring: { subject: { texture: "proto.webm" } } };
    const frProto = { prototypeToken: ForcedReplacement.create(innerProto) };
    rewriteSubjectVideoInPayload(frProto, { prefix: "prototypeToken", isCreate: false });
    assert.equal(innerProto.ring.subject.texture, null);
    assert.equal(innerProto.flags["multiple-rings"].subjectVideo, "proto.webm");

    // 4. Compendium Scene & Actor preload + update rewrite emits ForcedDeletion
    const storedScene = {
      _id: "sc1",
      tokens: new Map([["tok1", { _source: { flags: { "multiple-rings": { subjectVideo: "old.webm", ringAppearance: "packA" } } } }]])
    };
    const storedActor = {
      _id: "ac1",
      prototypeToken: { _source: { flags: { "multiple-rings": { subjectVideo: "oldA.webm" } } } }
    };
    const scenePack = new Map();
    scenePack.getDocuments = async ({ _id__in }) => {
      for (const id of _id__in) if (id === "sc1") scenePack.set("sc1", storedScene);
    };
    const actorPack = new Map();
    actorPack.getDocuments = async ({ _id__in }) => {
      for (const id of _id__in) if (id === "ac1") actorPack.set("ac1", storedActor);
    };
    globalThis.game = { packs: new Map([["mod.scenes", scenePack], ["mod.actors", actorPack]]) };

    const sceneOp = {
      pack: "mod.scenes",
      updates: [{ _id: "sc1", tokens: [{ _id: "tok1", "ring.subject.texture": "static.webp", "flags.multiple-rings.ringAppearance": "" }] }]
    };
    await preloadCompendiumUpdateDocs({ documentName: "Scene" }, sceneOp);
    rewriteSubjectVideoOperation({ documentName: "Scene" }, sceneOp, "updates");
    assert.ok(sceneOp.updates[0].tokens[0]["flags.multiple-rings.subjectVideo"] instanceof ForcedDeletion);
    assert.ok(sceneOp.updates[0].tokens[0]["flags.multiple-rings.ringAppearance"] instanceof ForcedDeletion);

    const actorOp = {
      pack: "mod.actors",
      updates: [{ _id: "ac1", "prototypeToken.ring.subject.texture": "static.webp" }]
    };
    await preloadCompendiumUpdateDocs({ documentName: "Actor" }, actorOp);
    rewriteSubjectVideoOperation({ documentName: "Actor" }, actorOp, "updates");
    assert.ok(actorOp.updates[0]["prototypeToken.flags.multiple-rings.subjectVideo"] instanceof ForcedDeletion);
  } finally {
    globalThis.foundry = prevFoundry;
    globalThis.CONST = prevConst;
    globalThis.game = prevGame;
  }
});

test("Round 2 (behaviour): indexSheet handles inline *-top frames, dedupes overlays, and sanitizes NaN/Infinity gridTarget & ringThickness", () => {
  const sb = {
    MODULE_ID: "multiple-rings",
    ringRegistry: [],
    ringRegistryByPack: new Map(),
    sheetFrameIds: new Map(),
    sheetScale: new Map(),
    sheetSources: new Map(),
    console: { warn() {} },
    foundry: { utils: { deepClone: (v) => structuredClone(v) } },
    sheetFrames: (j) => j?.frames ?? null,
    validRect: (fr) => !!fr && fr.w > 0 && fr.h > 0,
    colorToLE: () => 0xffffff,
    resolveSheetURL: (img) => img,
    variantBaseKey: (k) => k.replace(/-(bkg|msk|top)$/, "")
  };
  const code = mainSrc.slice(mainSrc.indexOf("function indexSheet("), mainSrc.indexOf("async function preloadRegistries("));
  vm.runInNewContext(code, sb);

  sb.indexSheet({
    cfgId: "inlinePack",
    cfg: { spritesheet: "rings/inline.json" },
    json: {
      meta: { image: "inline.webp" },
      frames: {
        "ring-med": { frame: { x: 0, y: 0, w: 512, h: 512 }, gridTarget: "medium", ringThickness: -0.6666666 },
        "ring-med-bkg": { frame: { x: 512, y: 0, w: 512, h: 512 } },
        "ring-med-top": { frame: { x: 0, y: 512, w: 512, h: 512 } },
        "orphan-top": { frame: { x: 512, y: 512, w: 512, h: 512 } }
      },
      config: {
        overlays: {
          "ring-med": { frame: { x: 10, y: 512, w: 512, h: 512 }, image: "override-top.webp" }
        }
      }
    }
  });

  const entries = sb.ringRegistryByPack.get("inlinePack");
  assert.equal(entries.length, 1, "inline -top frame must not become a standalone ring variant");
  assert.equal(entries[0].gridTarget, 1, "non-numeric gridTarget falls back to 1");
  assert.ok(Number.isFinite(entries[0].subjectScaleAdjustment) && entries[0].subjectScaleAdjustment > 0, "invalid ringThickness falls back safely");
  assert.equal(entries[0].topName, "inlinePack:ring-med-top");

  const src = sb.sheetSources.get("inlinePack");
  const topRects = src.rects.filter(r => r.key === "inlinePack:ring-med-top");
  assert.equal(topRects.length, 1, "config.overlays replaces inline -top without duplicating keys");
  assert.equal(topRects[0].imageOverride, "override-top.webp");
  assert.equal(src.rects.some(r => r.key.includes("orphan-top")), false, "orphan inline -top is skipped");
});

test("Round 2 (behaviour): planScales prefers relative quality over raw minScale when one pack has a low density cap", () => {
  const mkPack = (id, side) => {
    const base = `${id}:med`;
    return [
      { key: base, variant: base, data: { frame: { x: 0, y: 0, w: side, h: side } } },
      { key: `${base}-bkg`, variant: base, data: { frame: { x: 0, y: 0, w: side, h: side } } }
    ];
  };
  const packs = new Map();
  packs.set("world", mkPack("world", 2048)); // density cap 0.25 -> 512px
  for (let i = 1; i <= 18; i++) packs.set(`p${i}`, mkPack(`p${i}`, 512)); // start 1.0 -> need >2048 width at 100%

  const sb = {
    SCALE_STEPS: [1, 0.9, 0.8, 0.7, 0.6, 0.5, 0.4, 0.3, 0.2, 0.1],
    WORLD_MIN_SCALE: 0.5,
    SLOT_PAD: 4,
    ATLAS_HEADROOM_MIN: 520,
    ATLAS_HEADROOM_MAX: 1024,
    ATLAS_HEADROOM_RATIO: 0.25,
    worldConfigId: "world",
    topLayerClasses: null,
    materialized: new Set(packs.keys()),
    lastUsed: new Map([...packs.keys()].map((k, i) => [k, i + 1])),
    sheetSources: new Map([...packs.entries()].map(([k, rects]) => [k, { rects }])),
    planningSet: () => [...packs.keys()],
    bakeRects: (id) => packs.get(id) ?? [],
    packScaleCap: (id) => (id === "world" ? 0.25 : 1)
  };
  const helpersMarker = mainSrc.indexOf("/* Helpers");
  const code = [
    mainSrc.slice(mainSrc.indexOf("function nextStepBelow("), mainSrc.indexOf("function packScale(")),
    mainSrc.slice(mainSrc.indexOf("function scaledFrameSize("), helpersMarker),
    mainSrc.slice(mainSrc.indexOf("function bakeOrder("), mainSrc.indexOf("function variantBaseKey(")),
    mainSrc.slice(mainSrc.indexOf("function mainRects("), mainSrc.indexOf("function flushReportedScales("))
  ].join("\n");
  vm.runInNewContext(code, sb);

  // maxSide = 4096: width=2048 fits only by degrading p1..p18 below 1.0; width=4096 keeps all packs at 100% relative scale
  const plan = sb.planScales(4096);
  assert.equal(plan.width, 4096);
  assert.equal(plan.assign.get("p1"), 1, "1.0 packs are not degraded just because world pack starts at 0.25");
});

test("Round 2 (behaviour): openRingGallery avoids ID collision before first render completes and resets filters on rebind", async () => {
  const prevFoundry = globalThis.foundry;
  const instances = new Map();
  class DelayedRenderAppV2 {
    static DEFAULT_OPTIONS = { id: "mrings-ring-gallery" };
    constructor(opts = {}) {
      this.id = opts.id ?? this.constructor.DEFAULT_OPTIONS.id;
      this.rendered = false;
      this._finishRender = null;
      this._finishClose = null;
    }
    render() {
      return new Promise((resolve) => {
        this._finishRender = () => {
          this.rendered = true;
          instances.set(this.id, this);
          resolve(this);
        };
      });
    }
    bringToFront() {}
    _tearDown() {}
    close() {
      return new Promise((resolve) => {
        this._finishClose = () => {
          this._tearDown();
          this.rendered = false;
          instances.delete(this.id);
          resolve(this);
        };
      });
    }
  }
  globalThis.foundry = { applications: { api: { ApplicationV2: DelayedRenderAppV2 }, instances } };
  try {
    const { openRingGallery, closeRingGalleryForApp } = await import("../scripts/ring-gallery.mjs?r2test=1");
    const owner1 = { id: "o1" };
    const owner2 = { id: "o2" };

    // Open g1 (render still pending -> NOT in instances yet), immediately close g1 and open g2
    const g1 = openRingGallery({ ownerApp: owner1, selectedId: "a", getEntries: () => [] });
    assert.equal(instances.has(g1.id), false);
    closeRingGalleryForApp(owner1);
    const g2 = openRingGallery({ ownerApp: owner2, selectedId: "b", getEntries: () => [] });
    assert.notEqual(g2.id, g1.id, "must allocate distinct ID while g1 has not finished its first render");

    // rebind resets stale _sourceFilter and _query
    g2._sourceFilter = "Empyrea";
    g2._query = "gold";
    g2.rebind({ ownerApp: owner2, selectedId: "c", getEntries: () => [] });
    assert.equal(g2._sourceFilter, "");
    assert.equal(g2._query, "");

    g1._finishRender?.();
    g2._finishRender?.();
    g1._finishClose?.();
    assert.equal(instances.get(g2.id), g2, "g1 teardown must not evict g2");
    const p2 = g2.close();
    g2._finishClose?.();
    await p2;
  } finally {
    globalThis.foundry = prevFoundry;
  }
});

test("Round 2 (behaviour): stopRetryInject keys by app instance so close hook cleans up even after app.element becomes null", () => {
  let disconnected = 0;
  let clearedTimers = 0;
  let cancelledRaf = 0;
  const sb = {
    booted: false,
    featureOK: true,
    configDocument: () => null,
    injectRingSelect: () => false,
    enhanceSubjectVideoPicker: () => false,
    HTMLElement: class {},
    MutationObserver: class {
      observe() {}
      disconnect() { disconnected++; }
    },
    setTimeout: () => 42,
    clearTimeout: () => { clearedTimers++; },
    requestAnimationFrame: () => 7,
    cancelAnimationFrame: () => { cancelledRaf++; }
  };
  const code = mainSrc.slice(
    mainSrc.indexOf("const injectCleanups = new WeakMap();"),
    mainSrc.indexOf('Hooks.on("renderTokenConfig"')
  );
  vm.runInNewContext(code, sb);

  const root = Object.assign(new sb.HTMLElement(), { querySelector: () => null });
  const app = { element: root, rendered: true };
  sb.retryInject(app, root);
  // ApplicationV2#_tearDown clears app.element before closeTokenConfig fires
  app.element = null;
  sb.stopRetryInject(app);
  assert.equal(disconnected, 1, "MutationObserver disconnected even when app.element is null");
  assert.equal(cancelledRaf, 1, "pending rAF cancelled");
  assert.ok(clearedTimers >= 1, "stopTimer cleared");
});

test("Round 3 (behaviour): ForcedReplacement prototypeToken ringAppearance strip, DAE effectivePhase, drawBakedRingThumb med-only", async () => {
  const prevFoundry = globalThis.foundry;
  const prevDae = globalThis.DAE;
  class DataFieldOperator {
    constructor(v) { this.value = v; }
    static get(v) { return v instanceof DataFieldOperator ? v.value : v; }
  }
  class ForcedDeletion extends DataFieldOperator {}
  class ForcedReplacement extends DataFieldOperator {
    static create(v) {
      return new Proxy(new ForcedReplacement(v), {
        ownKeys: (t) => (t.value && typeof t.value === "object" ? Reflect.ownKeys(t.value) : []),
        get: (t, p, r) => (Reflect.has(t, p) ? Reflect.get(t, p, r) : t.value?.[p]),
        getOwnPropertyDescriptor: (t, p) => (t.value && typeof t.value === "object" ? Reflect.getOwnPropertyDescriptor(t.value, p) : undefined)
      });
    }
  }
  globalThis.foundry = {
    data: { operators: { DataFieldOperator, ForcedDeletion, ForcedReplacement } },
    documents: { ActiveEffect: { CHANGE_TYPES: { override: { defaultPriority: 50 } } } }
  };
  try {
    // 1. rewriteEmptyRingAppearanceInPayload unwraps ForcedReplacement on prototypeToken
    const inner = { ring: { enabled: true }, flags: { "multiple-rings": { ringAppearance: "" } } };
    const payload = { prototypeToken: ForcedReplacement.create(inner) };
    rewriteEmptyRingAppearanceInPayload(payload, { prefix: "prototypeToken", isCreate: false });
    assert.deepEqual(inner, { ring: { enabled: true } });

    // 2. resolveEffectOverride honors DAE unstamped effectivePhase promotion
    globalThis.DAE = {
      ValidSpec: {
        actorSpecs: {
          union: { allSpecsObj: { "flags.multiple-rings.ringAppearance": { phase: "final" } } }
        }
      }
    };
    const actor = {
      appliedEffects: [
        { active: true, flags: { dae: { phaseStamped: true } }, system: { changes: [{ key: "flags.multiple-rings.ringAppearance", type: "override", phase: "final", priority: 50, value: "coreBronze" }] } },
        { active: true, flags: {}, system: { changes: [{ key: "flags.multiple-rings.ringAppearance", type: "override", phase: "initial", priority: 99, value: "coreSteel" }] } }
      ]
    };
    assert.equal(resolveEffectOverride(actor, k => k === "flags.multiple-rings.ringAppearance"), "coreSteel");

    // 3. drawBakedRingThumb refuses non-med baked slot when med baseKey is missing
    const { computeThumbDrawBox } = await import("../scripts/ring-gallery.mjs");
    const sb = {
      pendingGenerationSwap: false,
      atlasCanvas: { id: "main" },
      topAtlasCanvas: null,
      topAtlasH: 0,
      sheetSlots: new Map([["packA", [{ key: "packA:large", x: 0, y: 0, w: 1024, h: 1024 }]]]),
      retiredAtlas: null,
      bakedTopVariants: new Set(),
      materialized: new Set(["packA"]),
      sheetScale: new Map([["packA", 1]]),
      sheetSources: new Map([["packA", { rects: [] }]]),
      resolveVariantKey: () => "packA:med",
      computeThumbDrawBox
    };
    const code = mainSrc.slice(
      mainSrc.indexOf("function drawBakedRingThumb("),
      mainSrc.indexOf("function getGalleryEntries(")
    );
    vm.runInNewContext(code, sb);
    assert.equal(sb.drawBakedRingThumb("packA", null, 128), false, "must not cache large slot under med thumb key");
  } finally {
    globalThis.foundry = prevFoundry;
    globalThis.DAE = prevDae;
  }
});

test("Round 4 (behaviour): applyDerivedSubjectVideo clears stale AE video and payload-rewrite handles legacy == keys", () => {
  const prevFoundry = globalThis.foundry;
  const prevConst = globalThis.CONST;
  const prevGame = globalThis.game;
  const getProp = (obj, pathStr) => {
    let cur = obj;
    for (const p of pathStr.split(".")) { if (cur == null) return undefined; cur = cur[p]; }
    return cur;
  };
  const setProp = (obj, pathStr, val) => {
    const parts = pathStr.split(".");
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) { cur[parts[i]] ??= {}; cur = cur[parts[i]]; }
    cur[parts[parts.length - 1]] = val;
  };
  globalThis.foundry = { utils: { getProperty: getProp, setProperty: setProp } };
  globalThis.CONST = { VIDEO_FILE_EXTENSIONS: { webm: "video/webm" } };
  globalThis.game = { user: { isGM: true } };

  try {
    // 1. Stale derived doc.ring.subject.texture resets to _inferRingSubjectTexture() when AE is removed
    const actor = { documentName: "Actor", appliedEffects: [{ active: true, system: { changes: [{ key: "flags.multiple-rings.subjectVideo", type: "override", value: "aura.webm" }] } }] };
    const doc = {
      documentName: "Token",
      actorLink: true,
      actor,
      hidden: false,
      texture: { src: "hero.png" },
      ring: { enabled: true, subject: { texture: "hero.png" } },
      _source: { ring: { subject: { texture: null } }, flags: {} },
      _inferRingSubjectTexture() { return this.texture.src; }
    };
    applyDerivedSubjectVideo(doc);
    assert.equal(doc.ring.subject.texture, "aura.webm");
    actor.appliedEffects.length = 0;
    applyDerivedSubjectVideo(doc);
    assert.equal(doc.ring.subject.texture, "hero.png", "stale AE video must revert to inferred static texture");

    // 2. Legacy ==subjectVideo removed when writing new subjectVideo; ==ring & ==prototypeToken unwrapped
    const eqFlagObj = { "ring.subject.texture": "new.webm", flags: { "multiple-rings": { "==subjectVideo": "old.webm" } } };
    rewriteSubjectVideoInPayload(eqFlagObj, { isCreate: false });
    assert.equal(eqFlagObj["ring.subject.texture"], null);
    assert.deepEqual(eqFlagObj.flags["multiple-rings"], { subjectVideo: "new.webm" });

    const eqRingObj = { "==ring": { subject: { texture: "ring.webm" } } };
    rewriteSubjectVideoInPayload(eqRingObj, { isCreate: true });
    assert.equal(eqRingObj["==ring"].subject.texture, null);
    assert.equal(eqRingObj.flags["multiple-rings"].subjectVideo, "ring.webm");

    const eqProtoObj = { "==prototypeToken": { ring: { subject: { texture: "proto.webm" } }, flags: { "multiple-rings": { ringAppearance: "" } } } };
    rewriteSubjectVideoInPayload(eqProtoObj, { prefix: "prototypeToken", isCreate: false });
    rewriteEmptyRingAppearanceInPayload(eqProtoObj, { prefix: "prototypeToken", isCreate: false });
    assert.equal(eqProtoObj["==prototypeToken"].ring.subject.texture, null);
    assert.equal(eqProtoObj["==prototypeToken"].flags["multiple-rings"].subjectVideo, "proto.webm");
    assert.equal("ringAppearance" in eqProtoObj["==prototypeToken"].flags["multiple-rings"], false);
  } finally {
    globalThis.foundry = prevFoundry;
    globalThis.CONST = prevConst;
    globalThis.game = prevGame;
  }
});

test("Round 5 (behaviour): flat prototypeToken.* keys are not wiped by nested prototypeToken write; Scene ==tokens rewritten; shared overlay/source releases cleanly", () => {
  const prevFoundry = globalThis.foundry;
  const prevConst = globalThis.CONST;
  const setProp = (obj, pathStr, val) => {
    const parts = pathStr.split(".");
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) { cur[parts[i]] ??= {}; cur = cur[parts[i]]; }
    cur[parts[parts.length - 1]] = val;
  };
  // Mirrors Foundry v14 expandObjectInPlace({ shallow: true }) key-order semantics
  const expandShallow = (obj) => {
    const copy = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k.includes(".")) setProp(copy, k, v);
      else copy[k] = v;
    }
    return copy;
  };
  globalThis.foundry = { utils: { setProperty: setProp } };
  globalThis.CONST = { VIDEO_FILE_EXTENSIONS: { webm: "video/webm" } };

  try {
    // 1. Flat "prototypeToken.ring" payload must write flat flag key so expandObjectInPlace preserves ring.enabled/colors
    const flatProtoRing = {
      "prototypeToken.name": "Hero",
      "prototypeToken.ring": { enabled: true, colors: { ring: "#ff0000" }, subject: { texture: "hero.webm", scale: 1.5 } }
    };
    rewriteSubjectVideoInPayload(flatProtoRing, { prefix: "prototypeToken", isCreate: false });
    assert.equal("prototypeToken" in flatProtoRing, false, "must not create nested prototypeToken alongside flat prototypeToken.* keys");
    const expanded = expandShallow(flatProtoRing);
    assert.equal(expanded.prototypeToken.name, "Hero");
    assert.equal(expanded.prototypeToken.ring.enabled, true);
    assert.equal(expanded.prototypeToken.ring.colors.ring, "#ff0000");
    assert.equal(expanded.prototypeToken.ring.subject.texture, null);
    assert.equal(expanded.prototypeToken.flags["multiple-rings"].subjectVideo, "hero.webm");

    // 2. Scene "==tokens" legacy key rewritten cleanly
    const sceneCreateOp = {
      data: [{ name: "S", "==tokens": [{ name: "T", ring: { subject: { texture: "hero.webm" } }, flags: { "multiple-rings": { ringAppearance: "" } } }] }]
    };
    rewriteSubjectVideoOperation({ documentName: "Scene" }, sceneCreateOp, "data");
    const tok = sceneCreateOp.data[0]["==tokens"][0];
    assert.equal(tok.ring.subject.texture, null);
    assert.equal(tok.flags["multiple-rings"].subjectVideo, "hero.webm");
    assert.equal("ringAppearance" in tok.flags["multiple-rings"], false);

    // 3. Shared URL (packA overlay === packB main sheet) unloads when last job (packB) finishes
    const unloaded = [];
    const cacheMap = new Map([["rings/shared-ov.webp", { id: "ov" }]]);
    const sb = {
      rebuildInProgress: false,
      pendingSheets: new Map([["packB", Promise.resolve(true)]]),
      variantJobs: new Map(),
      overlayRetryJobs: new Map(),
      stagedTextures: new Map(),
      inFlightUnloads: new Map(),
      failedTopImages: new Map(),
      booted: true,
      worldConfigId: "world",
      FAILED_RETRY_MS: 60_000,
      resolvedTopImages: new Map([["rings/shared-ov.webp", { id: "ov" }]]),
      topImageCache: new Map([["rings/shared-ov.webp", Promise.resolve({ id: "ov" })]]),
      resolveSheetURL: (img) => img,
      sheetSources: new Map([
        ["packA", { imgPath: "rings/a.webp", rects: [{ isTop: true, imageOverride: "rings/shared-ov.webp" }] }],
        ["packB", { imgPath: "rings/shared-ov.webp", rects: [] }]
      ]),
      foundry: {
        canvas: { TextureLoader: { unpinSource() {} } },
        utils: { getCacheBustURL: (p) => p }
      },
      PIXI: {
        Assets: {
          cache: { has: (k) => cacheMap.has(k) },
          unload: (k) => { unloaded.push(k); cacheMap.delete(k); return Promise.resolve(); }
        }
      }
    };
    const code = mainSrc.slice(mainSrc.indexOf("function sourceImgPath("), mainSrc.indexOf("function registerAtlasSlot("));
    vm.runInNewContext(code, sb);
    // packA finishes while packB is still baking -> keep shared URL
    sb.releasePackTopImages("packA");
    assert.equal(cacheMap.has("rings/shared-ov.webp"), true);
    // packB finishes -> no active job left -> shared URL releases from topImageCache & PIXI cache
    sb.pendingSheets.delete("packB");
    sb.releaseSourceTexture("packB");
    assert.equal(sb.resolvedTopImages.size, 0);
    assert.equal(sb.topImageCache.size, 0);
    assert.deepEqual(unloaded, ["rings/shared-ov.webp"]);
  } finally {
    globalThis.foundry = prevFoundry;
    globalThis.CONST = prevConst;
  }
});

test("Round 6 (behaviour): shadowed dotted keys in writePayloadModuleFlag & stale loadTopImage race", async () => {
  const prevFoundry = globalThis.foundry;
  const prevConst = globalThis.CONST;
  class ForcedDeletion {}
  const setProp = (obj, pathStr, val) => {
    const parts = pathStr.split(".");
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) { cur[parts[i]] ??= {}; cur = cur[parts[i]]; }
    cur[parts[parts.length - 1]] = val;
  };
  const expandShallow = (obj) => {
    const copy = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k.includes(".")) setProp(copy, k, v);
      else copy[k] = v;
    }
    return copy;
  };
  globalThis.foundry = {
    data: { operators: { ForcedDeletion } },
    utils: { setProperty: setProp }
  };
  globalThis.CONST = { VIDEO_FILE_EXTENSIONS: { webm: "video/webm" } };

  try {
    // p9: earlier "prototypeToken.flags" shadowed by later nested prototypeToken
    const p9 = { _id: "a1", "prototypeToken.flags": { other: 1 }, prototypeToken: { ring: { subject: { texture: "hero.webm" } }, name: "Gob" } };
    rewriteSubjectVideoInPayload(p9, { prefix: "prototypeToken", isCreate: false });
    const e9 = expandShallow(p9);
    assert.equal(e9.prototypeToken.name, "Gob");
    assert.equal(e9.prototypeToken.ring.subject.texture, null);
    assert.equal(e9.prototypeToken.flags["multiple-rings"].subjectVideo, "hero.webm");

    // p15: ForcedDeletion survives when earlier "prototypeToken.flags" is shadowed by later prototypeToken
    const p15 = { _id: "a1", "prototypeToken.flags": { other: 1 }, prototypeToken: { flags: { "multiple-rings": { ringAppearance: "" } } } };
    rewriteEmptyRingAppearanceInPayload(p15, {
      prefix: "prototypeToken",
      doc: { _source: { flags: { "multiple-rings": { ringAppearance: "packA" } } } },
      isCreate: false
    });
    const e15 = expandShallow(p15);
    assert.ok(e15.prototypeToken.flags["multiple-rings"].ringAppearance instanceof ForcedDeletion);

    // p16: existing subjectVideo under earlier shadowed "prototypeToken.flags" replaced in winning position
    const p16 = { _id: "a1", "prototypeToken.flags": { "multiple-rings": { subjectVideo: "old.webm" } }, prototypeToken: { ring: { subject: { texture: "new.webm" } } } };
    rewriteSubjectVideoInPayload(p16, { prefix: "prototypeToken", isCreate: false });
    const e16 = expandShallow(p16);
    assert.equal(e16.prototypeToken.flags["multiple-rings"].subjectVideo, "new.webm");

    // p17: earlier "flags.multiple-rings.subjectVideo" shadowed by later nested flags
    const p17 = { _id: "t1", "flags.multiple-rings.subjectVideo": "old.webm", flags: { other: 1 }, "ring.subject.texture": "new.webm" };
    rewriteSubjectVideoInPayload(p17, { isCreate: false });
    const e17 = expandShallow(p17);
    assert.equal(e17.flags.other, 1);
    assert.equal(e17.flags["multiple-rings"].subjectVideo, "new.webm");

    // loadTopImage: late resolve after topImageCache eviction does not orphan texture in resolvedTopImages or PIXI cache
    let resolveLoad;
    const unloaded = [];
    const cacheMap = new Map();
    const sb = {
      MODULE_ID: "multiple-rings",
      booted: true,
      worldConfigId: "world",
      rebuildInProgress: false,
      pendingSheets: new Map(),
      variantJobs: new Map(),
      overlayRetryJobs: new Map(),
      stagedTextures: new Map(),
      inFlightUnloads: new Map(),
      failedTopImages: new Map(),
      FAILED_RETRY_MS: 60_000,
      resolvedTopImages: new Map(),
      topImageCache: new Map(),
      resolveSheetURL: (img) => img,
      sheetSources: new Map([["packA", { imgPath: "rings/a.webp", rects: [{ isTop: true, imageOverride: "rings/top.webp" }] }]]),
      textureUsable: (t) => Boolean(t?.ok),
      console: { warn() {} },
      foundry: {
        canvas: {
          loadTexture: (u) => new Promise((r) => { resolveLoad = () => { cacheMap.set(u, { ok: true }); r({ ok: true }); }; }),
          TextureLoader: { unpinSource() {} }
        },
        utils: { getCacheBustURL: (p) => p }
      },
      PIXI: {
        Assets: {
          cache: { has: (k) => cacheMap.has(k) },
          unload: (k) => { unloaded.push(k); cacheMap.delete(k); return Promise.resolve(); }
        }
      }
    };
    const code = mainSrc.slice(mainSrc.indexOf("function sourceImgPath("), mainSrc.indexOf("function registerAtlasSlot("));
    vm.runInNewContext(code, sb);

    const pLoad = sb.loadTopImage("rings/top.webp");
    await new Promise(r => setTimeout(r, 0));
    // Simulate loadSourceTexture failing -> releasePackTopImages runs while loadTexture is still in flight
    sb.releasePackTopImages("packA");
    assert.equal(sb.topImageCache.has("rings/top.webp"), false);
    // Now loadTexture resolves late -> must not populate resolvedTopImages and must unload from PIXI cache
    resolveLoad();
    const lateResult = await pLoad;
    assert.equal(lateResult, null);
    assert.equal(sb.resolvedTopImages.has("rings/top.webp"), false);
    assert.deepEqual(unloaded, ["rings/top.webp"]);
  } finally {
    globalThis.foundry = prevFoundry;
    globalThis.CONST = prevConst;
  }
});

test("Round 7 (behaviour): nested shadowed keys (C1/C2/C3/C6), duplicate -= cleanup, and evicted loadTopImage error never poisons failedTopImages", async () => {
  const prevFoundry = globalThis.foundry;
  const prevConst = globalThis.CONST;
  const setProp = (obj, pathStr, val) => {
    const parts = pathStr.split(".");
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) { cur[parts[i]] ??= {}; cur = cur[parts[i]]; }
    cur[parts[parts.length - 1]] = val;
  };
  const expandDeep = (obj) => {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return obj;
    const copy = {};
    for (const [k, v] of Object.entries(obj)) {
      const val = expandDeep(v);
      if (k.includes(".")) setProp(copy, k, val);
      else copy[k] = val;
    }
    return copy;
  };
  globalThis.foundry = { utils: { setProperty: setProp } };
  globalThis.CONST = { VIDEO_FILE_EXTENSIONS: { webm: "video/webm" } };

  try {
    // C1: shadowed inside prototypeToken by later "flags.multiple-rings"
    const c1 = { _id: "a1", prototypeToken: { flags: { "multiple-rings": { subjectVideo: "old.webm" } }, "flags.multiple-rings": { foo: 1 }, "ring.subject.texture": "new.webm" } };
    rewriteSubjectVideoInPayload(c1, { prefix: "prototypeToken", isCreate: false });
    assert.equal(expandDeep(c1).prototypeToken.flags["multiple-rings"].subjectVideo, "new.webm");

    // C2: shadowed inside prototypeToken by later nested flags
    const c2 = { _id: "a1", prototypeToken: { "flags.multiple-rings.subjectVideo": "old.webm", flags: { other: 1 }, "ring.subject.texture": "new.webm" } };
    rewriteSubjectVideoInPayload(c2, { prefix: "prototypeToken", isCreate: false });
    assert.equal(expandDeep(c2).prototypeToken.flags["multiple-rings"].subjectVideo, "new.webm");

    // C3: shadowed inside flags by later "multiple-rings"
    const c3 = { _id: "t1", flags: { "multiple-rings.subjectVideo": "old.webm", "multiple-rings": { other: 1 } }, "ring.subject.texture": "new.webm" };
    rewriteSubjectVideoInPayload(c3, { isCreate: false });
    assert.equal(expandDeep(c3).flags["multiple-rings"].subjectVideo, "new.webm");

    // C6: shadowed inside "prototypeToken.flags"
    const c6 = { _id: "a1", "prototypeToken.flags": { "multiple-rings.subjectVideo": "old.webm", "multiple-rings": { other: 1 } }, "prototypeToken.ring.subject.texture": "new.webm" };
    rewriteSubjectVideoInPayload(c6, { prefix: "prototypeToken", isCreate: false });
    assert.equal(expandDeep(c6).prototypeToken.flags["multiple-rings"].subjectVideo, "new.webm");

    // Duplicate -=subjectVideo in both flat & nested branches are BOTH stripped
    const dupDel = { _id: "t1", "flags.multiple-rings.-=subjectVideo": null, "ring.subject.texture": "new.webm", flags: { "multiple-rings": { "-=subjectVideo": null } } };
    rewriteSubjectVideoInPayload(dupDel, { isCreate: false });
    assert.equal("-=subjectVideo" in dupDel.flags["multiple-rings"], false);
    assert.equal("flags.multiple-rings.-=subjectVideo" in dupDel, false);
    assert.equal(expandDeep(dupDel).flags["multiple-rings"].subjectVideo, "new.webm");

    // Evicted loadTopImage resolving to destroyed/unusable texture or rejecting must NOT poison failedTopImages
    let resolveLoad;
    const sb = {
      MODULE_ID: "multiple-rings",
      booted: true,
      worldConfigId: "world",
      rebuildInProgress: false,
      pendingSheets: new Map(),
      variantJobs: new Map(),
      overlayRetryJobs: new Map(),
      stagedTextures: new Map(),
      inFlightUnloads: new Map(),
      failedTopImages: new Map(),
      FAILED_RETRY_MS: 60_000,
      resolvedTopImages: new Map(),
      topImageCache: new Map(),
      resolveSheetURL: (img) => img,
      sheetSources: new Map([["packA", { imgPath: "rings/a.webp", rects: [{ isTop: true, imageOverride: "rings/top.webp" }] }]]),
      textureUsable: (t) => Boolean(t?.ok),
      console: { warn() {} },
      foundry: {
        canvas: {
          loadTexture: () => new Promise((r) => { resolveLoad = r; }),
          TextureLoader: { unpinSource() {} }
        },
        utils: { getCacheBustURL: (p) => p }
      },
      PIXI: { Assets: { cache: { has: () => false }, unload: () => Promise.resolve() } }
    };
    const code = mainSrc.slice(mainSrc.indexOf("function sourceImgPath("), mainSrc.indexOf("function registerAtlasSlot("));
    vm.runInNewContext(code, sb);

    const pLoad = sb.loadTopImage("rings/top.webp");
    await new Promise(r => setTimeout(r, 0));
    sb.releasePackTopImages("packA");
    // Unloaded mid-return -> resolves with destroyed texture ({ ok: false })
    resolveLoad({ ok: false });
    assert.equal(await pLoad, null);
    assert.equal(sb.failedTopImages.has("rings/top.webp"), false, "evicted job must not poison failedTopImages");
  } finally {
    globalThis.foundry = prevFoundry;
    globalThis.CONST = prevConst;
  }
});

test("Round 8 (behaviour): reverse nested-before-flat shadowing (R1/R2/R4/R5/R6/R7/R25)", () => {
  const prevFoundry = globalThis.foundry;
  const prevConst = globalThis.CONST;
  class DataFieldOperator {}
  class ForcedDeletion extends DataFieldOperator {}
  const setProp = (obj, pathStr, val) => {
    const parts = pathStr.split(".");
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) { cur[parts[i]] ??= {}; cur = cur[parts[i]]; }
    cur[parts[parts.length - 1]] = val;
  };
  const expandDeep = (obj) => {
    if (!obj || typeof obj !== "object" || Array.isArray(obj) || obj instanceof DataFieldOperator) return obj;
    const copy = {};
    for (const [k, v] of Object.entries(obj)) {
      const val = expandDeep(v);
      if (k.includes(".")) setProp(copy, k, val);
      else copy[k] = val;
    }
    return copy;
  };
  globalThis.foundry = {
    data: { operators: { DataFieldOperator, ForcedDeletion } },
    utils: { setProperty: setProp }
  };
  globalThis.CONST = { VIDEO_FILE_EXTENSIONS: { webm: "video/webm" } };

  try {
    // R1: nested flags before later flat subjectVideo
    const r1 = { _id: "t1", "ring.subject.texture": "new.webm", flags: { "multiple-rings": { subjectVideo: "old.webm" } }, "flags.multiple-rings.subjectVideo": "stale.webm" };
    rewriteSubjectVideoInPayload(r1, { isCreate: false });
    assert.equal(expandDeep(r1).flags["multiple-rings"].subjectVideo, "new.webm");

    // R2: nested prototypeToken.flags before later flat prototypeToken.flags.multiple-rings.subjectVideo
    const r2 = { _id: "a1", prototypeToken: { ring: { subject: { texture: "new.webm" } }, flags: { "multiple-rings": { subjectVideo: "old.webm" } } }, "prototypeToken.flags.multiple-rings.subjectVideo": "stale.webm" };
    rewriteSubjectVideoInPayload(r2, { prefix: "prototypeToken", isCreate: false });
    assert.equal(expandDeep(r2).prototypeToken.flags["multiple-rings"].subjectVideo, "new.webm");

    // R4: nested static texture overridden by later flat video texture
    const r4 = { _id: "t1", ring: { subject: { texture: "static.webp" } }, "ring.subject.texture": "video.webm" };
    rewriteSubjectVideoInPayload(r4, { isCreate: false });
    const e4 = expandDeep(r4);
    assert.equal(e4.ring.subject.texture, null);
    assert.equal(e4.flags["multiple-rings"].subjectVideo, "video.webm");

    // R5: earlier flat video shadowed by later nested static texture
    const r5 = { _id: "t1", "ring.subject.texture": "video.webm", ring: { subject: { texture: "static.webp" } } };
    rewriteSubjectVideoInPayload(r5, { doc: { _source: { flags: { "multiple-rings": { subjectVideo: "prev.webm" } } } }, isCreate: false });
    const e5 = expandDeep(r5);
    assert.equal(e5.ring.subject.texture, "static.webp");
    assert.ok(e5.flags["multiple-rings"].subjectVideo instanceof ForcedDeletion);

    // R6: earlier flat non-empty ringAppearance shadowed by later nested ""
    const r6 = { _id: "t1", "flags.multiple-rings.ringAppearance": "coreSteel", flags: { "multiple-rings": { ringAppearance: "" } } };
    rewriteEmptyRingAppearanceInPayload(r6, { doc: { _source: { flags: { "multiple-rings": { ringAppearance: "packA" } } } }, isCreate: false });
    assert.ok(expandDeep(r6).flags["multiple-rings"].ringAppearance instanceof ForcedDeletion);

    // R7: duplicate "" across nested + flat branches both removed and replaced by ForcedDeletion
    const r7 = { _id: "t1", flags: { "multiple-rings": { ringAppearance: "" } }, "flags.multiple-rings.ringAppearance": "" };
    rewriteEmptyRingAppearanceInPayload(r7, { doc: { _source: { flags: { "multiple-rings": { ringAppearance: "packA" } } } }, isCreate: false });
    assert.ok(expandDeep(r7).flags["multiple-rings"].ringAppearance instanceof ForcedDeletion);

    // R25: later flat ForcedDeletion on flags.multiple-rings blocks writePayloadModuleFlag (and never silently wipes video)
    const fd = new ForcedDeletion();
    const r25 = { _id: "t1", "ring.subject.texture": "new.webm", flags: { "multiple-rings": { subjectVideo: "old.webm" } }, "flags.multiple-rings": fd };
    rewriteSubjectVideoInPayload(r25, { isCreate: false });
    assert.equal(r25["ring.subject.texture"], "new.webm");
    assert.equal(expandDeep(r25).flags["multiple-rings"], fd);
    assert.equal("subjectVideo" in fd, false);
  } finally {
    globalThis.foundry = prevFoundry;
    globalThis.CONST = prevConst;
  }
});

test("Round 9 (behaviour): shelf-packing monotonicity on mid-rebuild drop, empty-wrapper un-shadow guard, ForcedReplacement + later flat keys, and multi-level deleteActorDelta", async () => {
  const prevFoundry = globalThis.foundry;
  const prevConst = globalThis.CONST;
  class DataFieldOperator {
    constructor(v) { this.value = v; }
    static get(v) { return v instanceof DataFieldOperator ? v.value : v; }
  }
  class ForcedDeletion extends DataFieldOperator {}
  class ForcedReplacement extends DataFieldOperator {
    static create(v) {
      return new Proxy(new ForcedReplacement(v), {
        ownKeys: (t) => (t.value && typeof t.value === "object" ? Reflect.ownKeys(t.value) : []),
        get: (t, p, r) => (Reflect.has(t, p) ? Reflect.get(t, p, r) : t.value?.[p]),
        set: (t, p, val) => { if (t.value && typeof t.value === "object") { t.value[p] = val; return true; } return false; },
        getOwnPropertyDescriptor: (t, p) => (t.value && typeof t.value === "object" ? Reflect.getOwnPropertyDescriptor(t.value, p) : undefined)
      });
    }
  }
  const setProp = (obj, pathStr, val) => {
    const parts = pathStr.split(".");
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) { cur[parts[i]] ??= {}; cur = cur[parts[i]]; }
    cur[parts[parts.length - 1]] = val;
  };
  const expandShallow = (obj) => {
    const copy = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k.includes(".")) setProp(copy, k, v);
      else copy[k] = v;
    }
    return copy;
  };
  globalThis.foundry = {
    data: { operators: { DataFieldOperator, ForcedDeletion, ForcedReplacement } },
    utils: { setProperty: setProp }
  };
  globalThis.CONST = { VIDEO_FILE_EXTENSIONS: { webm: "video/webm" } };

  try {
    // 1. Empty-wrapper pruning must NOT un-shadow earlier flags.-=multiple-rings or flags.multiple-rings.subjectVideo
    const w1 = { "flags.-=multiple-rings": null, flags: { "multiple-rings": { ringAppearance: "" } } };
    rewriteEmptyRingAppearanceInPayload(w1, { doc: { _source: { flags: {} } }, isCreate: false });
    const ew1 = expandShallow(w1);
    assert.deepEqual(ew1.flags, {}, "empty flags shell preserved so earlier flags.-=multiple-rings stays shadowed");

    const w2 = { flags: { "multiple-rings": { subjectVideo: "stale.webm" } }, "flags.multiple-rings": { ringAppearance: "" } };
    rewriteEmptyRingAppearanceInPayload(w2, { doc: { _source: { flags: {} } }, isCreate: false });
    const ew2 = expandShallow(w2);
    assert.equal(ew2.flags?.["multiple-rings"]?.subjectVideo, undefined, "stale.webm must stay shadowed");
    assert.equal(ew2.flags?.["multiple-rings"]?.ringAppearance, undefined, "empty ringAppearance stripped");

    const w2Flat = { "flags.multiple-rings.subjectVideo": "stale.webm", "flags.multiple-rings": { ringAppearance: "" } };
    rewriteEmptyRingAppearanceInPayload(w2Flat, { doc: { _source: { flags: {} } }, isCreate: false });
    const ew2Flat = expandShallow(w2Flat);
    assert.deepEqual(ew2Flat.flags["multiple-rings"], {}, "empty flat flags.multiple-rings preserved so earlier flat stale.webm stays shadowed");

    // 2. ForcedReplacement(prototypeToken) + later flat prototypeToken.* keys
    const innerA = { ring: { subject: { texture: "static.webp" } } };
    const frA = { prototypeToken: ForcedReplacement.create(innerA), "prototypeToken.ring.subject.texture": "video.webm" };
    rewriteSubjectVideoInPayload(frA, { prefix: "prototypeToken", isCreate: false });
    expandShallow(frA);
    assert.equal(innerA.ring.subject.texture, null);
    assert.equal(innerA.flags["multiple-rings"].subjectVideo, "video.webm");

    const innerB = { ring: { subject: { texture: "video.webm" } } };
    const frB = { prototypeToken: ForcedReplacement.create(innerB), "prototypeToken.ring.subject.texture": "static.webp" };
    rewriteSubjectVideoInPayload(frB, { prefix: "prototypeToken", isCreate: false });
    expandShallow(frB);
    assert.equal(innerB.ring.subject.texture, "static.webp");
    assert.equal(innerB.flags, undefined, "shadowed inner video must not emit subjectVideo");

    const innerC = { flags: { "multiple-rings": { ringAppearance: "packA" } } };
    const frC = { prototypeToken: ForcedReplacement.create(innerC), "prototypeToken.flags.multiple-rings.ringAppearance": "" };
    rewriteEmptyRingAppearanceInPayload(frC, { prefix: "prototypeToken", isCreate: false });
    expandShallow(frC);
    assert.equal(innerC.flags?.["multiple-rings"]?.ringAppearance, undefined);

    // 3. bakePlannedRects reserves skipped planned variants (monotonic shelf) & rejects topAtlasH overflow
    const mkR = (key, side, isTop = false) => ({
      key,
      variant: key.replace(/-(bkg|msk|top)$/, ""),
      ...(isTop ? { isTop: true } : {}),
      data: { frame: { x: 0, y: 0, w: side, h: side } }
    });
    let warned = 0;
    const sb = {
      META_KEYS: [],
      SLOT_PAD: 4,
      atlasW: 2048,
      atlasH: 2048,
      atlasCtx: { drawImage() {} },
      topAtlasCtx: { drawImage() {} },
      topAtlasCanvas: { height: 600 },
      atlasBaseTexture: {},
      atlasSheet: { data: { frames: {} } },
      deferredFrameTextures: new Map(),
      pendingSlots: new Map(),
      sheetSlots: new Map(),
      bakedVariantsCache: new Map(),
      bakedTopVariants: new Set(),
      pendingTopVariants: new Set(),
      pack: { x: 0, y: 700, rowH: 0 },
      scaleAssignments: new Map([["pTop", 1]]),
      packScaleCap: () => 1,
      warnCapacityOnce: () => { warned++; },
      PIXI: {
        Rectangle: class { constructor(x, y, w, h) { Object.assign(this, { x, y, w, h }); } },
        Texture: class { constructor(bt, rect) { this.bt = bt; this.rect = rect; } static removeFromCache() {} },
        BaseTexture: { removeFromCache() {} },
        Assets: { cache: new Map() }
      }
    };
    const code = [
      mainSrc.slice(mainSrc.indexOf("function packScale("), mainSrc.indexOf("/* Helpers")),
      mainSrc.slice(mainSrc.indexOf("function mainRects("), mainSrc.indexOf("function flushReportedScales(")),
      mainSrc.slice(mainSrc.indexOf("function clearPixiFrameCache("), mainSrc.indexOf("function ensureSheetFramesCached(")),
      mainSrc.slice(mainSrc.indexOf("function frameEntry("), mainSrc.indexOf("const META_KEYS")),
      mainSrc.slice(mainSrc.indexOf("function registerAtlasSlot("), mainSrc.indexOf("function variantCacheKeyFor(")),
      mainSrc.slice(mainSrc.indexOf("function bakeSheetPixelsFromStrips("), mainSrc.indexOf("function commitAtlas("))
    ].join("\n");
    vm.runInNewContext(code, sb);
    const overTopRects = [mkR("pTop:med", 512), mkR("pTop:med-top", 512, true)];
    const okOverTop = sb.bakePlannedRects(
      "pTop",
      overTopRects,
      () => ({ src: {}, sx: 0, sy: 0, sw: 512, sh: 512 }),
      () => ({ src: {}, sx: 0, sy: 0, sw: 512, sh: 512 }),
      { defer: true }
    );
    assert.equal(okOverTop, false, "bakePlannedRects must refuse to silently drop an available overlay when slot exceeds topAtlasCanvas.height");
    assert.equal(warned, 1);

    // 3b. bakePlannedRects reserves skipped planned variants so later variants keep exact simulated shelf coords
    sb.pack = { x: 0, y: 0, rowH: 0 };
    sb.topAtlasCanvas.height = 2048;
    sb.scaleAssignments.set("pSkip", 1);
    const plannedSkip = [mkR("pSkip:v1", 512), mkR("pSkip:v2", 512)];
    const activeOnlyV2 = [mkR("pSkip:v2", 512)];
    const okSkip = sb.bakePlannedRects(
      "pSkip",
      activeOnlyV2,
      () => ({ src: {}, sx: 0, sy: 0, sw: 512, sh: 512 }),
      null,
      { defer: true, plannedRects: plannedSkip }
    );
    assert.equal(okSkip, true);
    const v2Slot = sb.pendingSlots.get("pSkip")?.[0];
    assert.ok(v2Slot && v2Slot.x >= 512 + sb.SLOT_PAD, "skipped v1 slot must be reserved so v2 stays at its planned X coordinate");

    // 4. Multi-level deleteActorDelta still schedules eviction when token is on an inactive level (no live placeable)
    const hookSrc = mainSrc.slice(mainSrc.indexOf('Hooks.on("deleteActorDelta"'), mainSrc.indexOf("// Temporary ActiveEffects expire"));
    const evictions = [];
    const handlers = {};
    const sbDelta = {
      booted: true,
      canvas: { scene: { id: "s1" }, loading: false, tokens: { get: () => undefined } },
      Hooks: { on: (name, fn) => { handlers[name] = fn; } },
      queueMicrotask,
      scheduleEviction: (reason) => evictions.push(reason),
      scheduleTokenRefresh() {},
      applySubjectVideo() {},
      syncConfigPreviewSubjectVideos() {},
      getEffectiveSubjectVideo: () => "",
      hasSubjectVideoState: () => false,
      hasVideoExtension: () => false
    };
    vm.runInNewContext(hookSrc, sbDelta);
    handlers.deleteActorDelta({ parent: { id: "tokOffLevel", documentName: "Token", parent: sbDelta.canvas.scene } });
    await Promise.resolve();
    assert.deepEqual(evictions, ["actor delta deleted"], "off-level deleteActorDelta must still schedule eviction");
  } finally {
    globalThis.foundry = prevFoundry;
    globalThis.CONST = prevConst;
  }
});

test("Round 10 (behaviour): ForcedReplacement inner flag clobbering, later flat flags override, legacy -=/== shadowing, texture-src-warning sync, and updateActor embedded effects/items", async () => {
  const prevFoundry = globalThis.foundry;
  const prevConst = globalThis.CONST;
  class DataFieldOperator {
    constructor(v) { this.value = v; }
    static get(v) { return v instanceof DataFieldOperator ? v.value : v; }
  }
  class ForcedDeletion extends DataFieldOperator {}
  class ForcedReplacement extends DataFieldOperator {
    static create(v) {
      return new Proxy(new ForcedReplacement(v), {
        ownKeys: (t) => (t.value && typeof t.value === "object" ? Reflect.ownKeys(t.value) : []),
        get: (t, p, r) => (Reflect.has(t, p) ? Reflect.get(t, p, r) : t.value?.[p]),
        set: (t, p, val) => { if (t.value && typeof t.value === "object") { t.value[p] = val; return true; } return false; },
        getOwnPropertyDescriptor: (t, p) => (t.value && typeof t.value === "object" ? Reflect.getOwnPropertyDescriptor(t.value, p) : undefined)
      });
    }
  }
  const setProp = (obj, pathStr, val) => {
    const parts = pathStr.split(".");
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) { cur[parts[i]] ??= {}; cur = cur[parts[i]]; }
    cur[parts[parts.length - 1]] = val;
  };
  const expandShallow = (obj) => {
    const copy = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k.includes(".")) setProp(copy, k, v);
      else copy[k] = v;
    }
    return copy;
  };
  const reconstructOps = (obj) => {
    const out = expandShallow(obj);
    for (const k of Object.keys(out)) {
      if (k.startsWith("-=")) { out[k.slice(2)] = new ForcedDeletion(); delete out[k]; }
      else if (k.startsWith("==")) { out[k.slice(2)] = ForcedReplacement.create(out[k]); delete out[k]; }
    }
    for (const k of Object.keys(out)) {
      const v = out[k];
      if (v && typeof v === "object" && !Array.isArray(v) && !(v instanceof DataFieldOperator)) {
        out[k] = reconstructOps(v);
      }
    }
    return out;
  };
  globalThis.foundry = {
    data: { operators: { DataFieldOperator, ForcedDeletion, ForcedReplacement } },
    utils: { setProperty: setProp }
  };
  globalThis.CONST = { VIDEO_FILE_EXTENSIONS: { webm: "video/webm" } };

  try {
    // 1A. ForcedReplacement(prototypeToken) with inner -=subjectVideo + later flat video texture
    const in1a = {
      ring: { subject: { texture: "static.webp" } },
      flags: { "multiple-rings": { "-=subjectVideo": null } }
    };
    const p1a = { prototypeToken: ForcedReplacement.create(in1a), "prototypeToken.ring.subject.texture": "hero.webm" };
    rewriteSubjectVideoInPayload(p1a, { prefix: "prototypeToken", isCreate: false });
    expandShallow(p1a);
    const fin1a = reconstructOps(in1a);
    assert.equal(fin1a.ring.subject.texture, null);
    assert.equal(fin1a.flags["multiple-rings"].subjectVideo, "hero.webm");

    // 1B. ForcedReplacement(prototypeToken) with inner ==subjectVideo + later flat video texture
    const in1b = {
      ring: { subject: { texture: "static.webp" } },
      flags: { "multiple-rings": { "==subjectVideo": "stale.webm" } }
    };
    const p1b = { prototypeToken: ForcedReplacement.create(in1b), "prototypeToken.ring.subject.texture": "hero.webm" };
    rewriteSubjectVideoInPayload(p1b, { prefix: "prototypeToken", isCreate: false });
    expandShallow(p1b);
    const fin1b = reconstructOps(in1b);
    assert.equal(fin1b.ring.subject.texture, null);
    assert.equal(fin1b.flags["multiple-rings"].subjectVideo, "hero.webm");

    // 1C. ForcedReplacement(prototypeToken) with trailing flat flags.multiple-rings.subjectVideo
    const in1c = {
      ring: { subject: { texture: "static.webp" } },
      flags: { other: 1 },
      "flags.multiple-rings.subjectVideo": "stale.webm"
    };
    const p1c = { prototypeToken: ForcedReplacement.create(in1c), "prototypeToken.ring.subject.texture": "hero.webm" };
    rewriteSubjectVideoInPayload(p1c, { prefix: "prototypeToken", isCreate: false });
    expandShallow(p1c);
    const fin1c = reconstructOps(in1c);
    assert.equal(fin1c.ring.subject.texture, null);
    assert.equal(fin1c.flags["multiple-rings"].subjectVideo, "hero.webm");

    // 1D. ForcedReplacement(prototypeToken) with trailing flat flags.multiple-rings sibling (no subjectVideo)
    const in1d = {
      ring: { subject: { texture: "static.webp" } },
      flags: { other: 1 },
      "flags.multiple-rings": { otherFlag: 1 }
    };
    const p1d = { prototypeToken: ForcedReplacement.create(in1d), "prototypeToken.ring.subject.texture": "hero.webm" };
    rewriteSubjectVideoInPayload(p1d, { prefix: "prototypeToken", isCreate: false });
    expandShallow(p1d);
    const fin1d = reconstructOps(in1d);
    assert.equal(fin1d.flags["multiple-rings"].otherFlag, 1);
    assert.equal(fin1d.flags["multiple-rings"].subjectVideo, "hero.webm");

    // 2. ForcedReplacement(prototypeToken) with inner flags: ForcedDeletion overridden by later flat prototypeToken.flags
    const in2 = { flags: new ForcedDeletion(), ring: { subject: { texture: "static.webp" } } };
    const p2 = {
      prototypeToken: ForcedReplacement.create(in2),
      "prototypeToken.flags": { other: 1 },
      "prototypeToken.ring.subject.texture": "hero.webm"
    };
    rewriteSubjectVideoInPayload(p2, { prefix: "prototypeToken", isCreate: false });
    expandShallow(p2);
    const fin2 = reconstructOps(in2);
    assert.equal(fin2.ring.subject.texture, null);
    assert.equal(fin2.flags.other, 1);
    assert.equal(fin2.flags["multiple-rings"].subjectVideo, "hero.webm");

    // 2b. Inner legacy `-=flags` still survives prototypeToken.flags and must remain blocked
    const in2b = { "-=flags": null, ring: { subject: { texture: "static.webp" } } };
    const p2b = {
      prototypeToken: ForcedReplacement.create(in2b),
      "prototypeToken.flags": { other: 1 },
      "prototypeToken.ring.subject.texture": "hero.webm"
    };
    rewriteSubjectVideoInPayload(p2b, { prefix: "prototypeToken", isCreate: false });
    expandShallow(p2b);
    assert.equal(in2b.flags["multiple-rings"], undefined);

    // 3. Legacy `-=<seg>` and `==<seg>` shadow earlier/later plain video texture paths
    const s1 = { "ring.subject.texture": "hero.webm", "-=ring": null };
    rewriteSubjectVideoInPayload(s1, { isCreate: false });
    assert.equal(s1.flags, undefined, "-=ring must shadow ring.subject.texture");
    assert.equal(s1["flags.multiple-rings.subjectVideo"], undefined);

    const s2 = { ring: { subject: { texture: "hero.webm" } }, "==ring": { subject: { scale: 1.5 } } };
    rewriteSubjectVideoInPayload(s2, { isCreate: false });
    assert.equal(s2.flags, undefined, "==ring without texture must shadow ring.subject.texture");

    const s3 = { "ring.subject.texture": "hero.webm", "ring.==subject": { scale: 1.5 } };
    rewriteSubjectVideoInPayload(s3, { isCreate: false });
    assert.equal(s3.flags, undefined, "ring.==subject must shadow ring.subject.texture");

    const s4 = { "ring.-=subject": null, "ring.subject.texture": "hero.webm" };
    rewriteSubjectVideoInPayload(s4, { isCreate: false });
    assert.equal(s4.flags, undefined, "earlier ring.-=subject still wins in SchemaField.#cleanKeys");

    // 4. Hooks.on("updateActor") routes direct `effects`/`items` updates through scheduleActorEffectSync
    const uaSrc = mainSrc.slice(mainSrc.indexOf('Hooks.on("updateActor"'), mainSrc.indexOf('Hooks.on("createToken"'));
    const syncCalls = [];
    const uaHandlers = {};
    const sbUA = {
      booted: false,
      Hooks: { on: (name, fn) => { uaHandlers[name] = fn; } },
      isForcedReplacement: (v) => v instanceof ForcedReplacement,
      isForcedDeletion: (v) => v instanceof ForcedDeletion,
      syncPrototypeConfigWindows() {},
      diffTouchesModuleFlag: () => false,
      refreshActorTokens() {},
      scheduleActorEffectSync: (actor, opts) => {
        if (!actor || (!opts?.ringReason && !opts?.syncVideo)) return;
        syncCalls.push({ actor, opts });
      }
    };
    vm.runInNewContext(uaSrc, sbUA);
    const fakeActor = { id: "a1" };
    uaHandlers.updateActor(fakeActor, { effects: [{ _id: "e1", _tombstone: true }] });
    assert.equal(syncCalls.length, 1);
    assert.equal(syncCalls[0].actor, fakeActor);
    assert.equal(syncCalls[0].opts.ringReason, null);
    assert.equal(syncCalls[0].opts.syncVideo, true);
    sbUA.booted = true;
    uaHandlers.updateActor(fakeActor, { items: [] });
    assert.equal(syncCalls.length, 2);
    assert.equal(syncCalls[1].actor, fakeActor);
    assert.equal(syncCalls[1].opts.ringReason, "actor effects updated");
    assert.equal(syncCalls[1].opts.syncVideo, true);

    // 5. syncPrototypeConfigWindows toggles `.texture-src-warning` for video subjects
    const syncSrc = mainSrc.slice(mainSrc.indexOf("function syncPrototypeConfigWindows("), mainSrc.indexOf("// Keyed by Application instance"));
    const warnAttrs = { hidden: true };
    const warningEl = { toggleAttribute(name, force) { warnAttrs[name] = Boolean(force); } };
    const pickerEl = { value: "", _setValue(v) { this.value = v; }, _refresh() {} };
    const fakeApp = {
      actor: fakeActor,
      isPrototype: true,
      element: {
        querySelector(sel) {
          if (sel === '[name="ring.subject.texture"]') return pickerEl;
          if (sel === ".texture-src-warning") return warningEl;
          return null;
        }
      }
    };
    const sbSync = {
      FLAG_PATH: "flags.multiple-rings.ringAppearance",
      SUBJECT_VIDEO_FLAG_PATH: "flags.multiple-rings.subjectVideo",
      foundry: {
        applications: { instances: new Map([["app1", fakeApp]]) },
        data: { operators: { ForcedDeletion } },
        utils: { getProperty: (o, p) => p.split(".").reduce((a, k) => a?.[k], o) }
      },
      getOwnRingId: () => "",
      getOwnSubjectVideo: (d) => {
        const raw = d?._source?.flags?.["multiple-rings"]?.subjectVideo;
        return typeof raw === "string" ? raw.trim() : "";
      },
      hasStoredModuleFlag: () => false,
      syncRingGallerySelection() {}
    };
    vm.runInNewContext(syncSrc, sbSync);
    fakeActor.prototypeToken = {
      _source: { ring: { enabled: true, subject: { texture: null } }, flags: { "multiple-rings": { subjectVideo: "hero.webm" } } },
      ring: { enabled: true }
    };
    sbSync.syncPrototypeConfigWindows(fakeActor);
    assert.equal(pickerEl.value, "hero.webm");
    assert.equal(warnAttrs.hidden, false, ".texture-src-warning must be visible when ring enabled and subjectVideo set");
    // Clearing video hides the warning again
    fakeActor.prototypeToken._source.flags["multiple-rings"].subjectVideo = "";
    sbSync.syncPrototypeConfigWindows(fakeActor);
    assert.equal(pickerEl.value, "");
    assert.equal(warnAttrs.hidden, true, ".texture-src-warning must hide when subject cleared");
  } finally {
    globalThis.foundry = prevFoundry;
    globalThis.CONST = prevConst;
  }
});

test("Round 11 (behaviour): 2-pass expandObjectInPlace parity, recursive:false/ForcedReplacement(tokens), updateItem effects, !booted syncSceneTokenRings, disabled-ring async preview, and static>video precedence", async () => {
  const prevFoundry = globalThis.foundry;
  const prevConst = globalThis.CONST;
  class DataFieldOperator {
    constructor(v) { this.value = v; }
    static get(v) { return v instanceof DataFieldOperator ? v.value : v; }
  }
  class ForcedDeletion extends DataFieldOperator {}
  class ForcedReplacement extends DataFieldOperator {
    static create(v) {
      return new Proxy(new ForcedReplacement(v), {
        ownKeys: (t) => (t.value && typeof t.value === "object" ? Reflect.ownKeys(t.value) : []),
        get: (t, p, r) => (Reflect.has(t, p) ? Reflect.get(t, p, r) : t.value?.[p]),
        set: (t, p, val) => { if (t.value && typeof t.value === "object") { t.value[p] = val; return true; } return false; },
        getOwnPropertyDescriptor: (t, p) => (t.value && typeof t.value === "object" ? Reflect.getOwnPropertyDescriptor(t.value, p) : undefined)
      });
    }
  }
  const setProp = (obj, pathStr, val) => {
    const parts = pathStr.split(".");
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) { cur[parts[i]] ??= {}; cur = cur[parts[i]]; }
    cur[parts[parts.length - 1]] = val;
  };
  const expandShallow = (obj) => {
    const copy = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k.includes(".")) setProp(copy, k, v);
      else copy[k] = v;
    }
    return copy;
  };
  const reconstructTwoPass = (obj) => {
    const out = expandShallow(obj);
    for (const k of Object.keys(out)) {
      if (k.startsWith("-=")) { out[k.slice(2)] = new ForcedDeletion(); delete out[k]; }
      else if (k.startsWith("==")) { out[k.slice(2)] = ForcedReplacement.create(out[k]); delete out[k]; }
    }
    for (const k of Object.keys(out)) {
      const v = out[k];
      if (v && typeof v === "object" && !Array.isArray(v) && !(v instanceof DataFieldOperator)) {
        out[k] = reconstructTwoPass(v);
      }
    }
    return out;
  };
  globalThis.foundry = {
    data: { operators: { DataFieldOperator, ForcedDeletion, ForcedReplacement } },
    utils: { setProperty: setProp, getProperty: (o, p) => p.split(".").reduce((a, k) => a?.[k], o) }
  };
  globalThis.CONST = { VIDEO_FILE_EXTENSIONS: { webm: "video/webm" } };

  try {
    // 1. Mixed nested flags["multiple-rings.*"] + outer flat "flags.multiple-rings.*" (prefixSegs = [])
    const b1 = {
      flags: { "multiple-rings.ringAppearance": "packA" },
      "flags.multiple-rings.other": 1,
      "ring.subject.texture": "hero.webm"
    };
    rewriteSubjectVideoInPayload(b1, { isCreate: false });
    const f1 = reconstructTwoPass(b1);
    assert.equal(f1.ring.subject.texture, null);
    assert.equal(f1.flags["multiple-rings"].other, 1);
    assert.equal(f1.flags["multiple-rings"].subjectVideo, "hero.webm");

    // 1b. Same with pre-existing inner flags["multiple-rings.subjectVideo"] shadowed by later outer flat
    const b1b = {
      flags: { "multiple-rings.subjectVideo": "old.webm" },
      "flags.multiple-rings.other": 1,
      "ring.subject.texture": "hero.webm"
    };
    rewriteSubjectVideoInPayload(b1b, { isCreate: false });
    const f1b = reconstructTwoPass(b1b);
    assert.equal(f1b.flags["multiple-rings"].subjectVideo, "hero.webm");

    // 2. ForcedReplacement inner flat subjectVideo shadowed by later outer prototypeToken.flags.other
    const in2 = {
      "flags.multiple-rings.subjectVideo": "old.webm",
      ring: { enabled: true, subject: { texture: "hero.webm" } }
    };
    const b2 = { prototypeToken: ForcedReplacement.create(in2), "prototypeToken.flags.other": 1 };
    rewriteSubjectVideoInPayload(b2, { prefix: "prototypeToken", isCreate: false });
    expandShallow(b2);
    const f2 = reconstructTwoPass(in2);
    assert.equal(f2.ring.subject.texture, null);
    assert.equal(f2.flags.other, 1);
    assert.equal(f2.flags["multiple-rings"].subjectVideo, "hero.webm");

    // 3A. ForcedReplacement inner["flags.multiple-rings"] winning over outer prototypeToken.flags.multiple-rings.*
    const in3a = {
      flags: { other: 1 },
      "flags.multiple-rings": { ringAppearance: "packA" },
      ring: { enabled: true, subject: { texture: "hero.webm" } }
    };
    const b3a = {
      prototypeToken: ForcedReplacement.create(in3a),
      "prototypeToken.flags.multiple-rings.ringAppearance": "packB"
    };
    rewriteSubjectVideoInPayload(b3a, { prefix: "prototypeToken", isCreate: false });
    expandShallow(b3a);
    const f3a = reconstructTwoPass(in3a);
    assert.equal(f3a.flags["multiple-rings"].ringAppearance, "packA");
    assert.equal(f3a.flags["multiple-rings"].subjectVideo, "hero.webm");

    // 3B. Same shape with outer empty ringAppearance must NOT delete winning inner "packA"
    const in3b = {
      flags: { other: 1 },
      "flags.multiple-rings": { ringAppearance: "packA" }
    };
    const b3b = {
      prototypeToken: ForcedReplacement.create(in3b),
      "prototypeToken.flags.multiple-rings.ringAppearance": ""
    };
    rewriteEmptyRingAppearanceInPayload(b3b, { prefix: "prototypeToken", isCreate: false });
    expandShallow(b3b);
    const f3b = reconstructTwoPass(in3b);
    assert.equal(f3b.flags["multiple-rings"].ringAppearance, "packA");

    // 4. Shadowed inner flat "flags.==multiple-rings" overridden by later inner flags must not block subjectVideo
    const in4 = {
      "flags.==multiple-rings": { other: 1 },
      flags: { ok: 1 },
      ring: { enabled: true, subject: { texture: "hero.webm" } }
    };
    const b4 = { prototypeToken: ForcedReplacement.create(in4), "prototypeToken.flags.other2": 2 };
    rewriteSubjectVideoInPayload(b4, { prefix: "prototypeToken", isCreate: false });
    expandShallow(b4);
    const f4 = reconstructTwoPass(in4);
    assert.equal(f4.flags.ok, 1);
    assert.equal(f4.flags.other2, 2);
    assert.equal(f4.flags["multiple-rings"].subjectVideo, "hero.webm");

    // 5. rewriteSubjectVideoOperation respects operation.recursive === false & Scene ForcedReplacement(tokens)
    const { rewriteSubjectVideoOperation } = await import("../scripts/payload-rewrite.mjs");
    const prevGame = globalThis.game;
    const storedActor = {
      prototypeToken: { _source: { flags: { "multiple-rings": { subjectVideo: "old.webm", ringAppearance: "packA" } } } }
    };
    const storedScene = {
      tokens: new Map([["t1", { _source: { flags: { "multiple-rings": { subjectVideo: "old.webm" } } } }]])
    };
    globalThis.game = {
      actors: new Map([["a1", storedActor]]),
      scenes: new Map([["s1", storedScene]]),
      packs: new Map()
    };
    try {
      const assignOp = {
        recursive: false,
        updates: [{ _id: "a1", prototypeToken: { ring: { subject: { texture: "static.webp" } }, flags: { "multiple-rings": { ringAppearance: "" } } } }]
      };
      rewriteSubjectVideoOperation({ documentName: "Actor" }, assignOp, "updates");
      assert.equal(assignOp.updates[0].prototypeToken.flags, undefined, "recursive:false must not inject ForcedDeletion or leave empty flags");

      const sceneReplaceOp = {
        updates: [{
          _id: "s1",
          tokens: ForcedReplacement.create([{ _id: "t1", ring: { subject: { texture: "static.webp" } } }])
        }]
      };
      rewriteSubjectVideoOperation({ documentName: "Scene" }, sceneReplaceOp, "updates");
      assert.equal(DataFieldOperator.get(sceneReplaceOp.updates[0].tokens)[0].flags, undefined, "ForcedReplacement(tokens) must not inject ForcedDeletion");
    } finally {
      globalThis.game = prevGame;
    }

    // 6. Hooks.on("updateItem") routes direct embedded `effects` updates through scheduleActorEffectSync
    const itemHookSrc = mainSrc.slice(
      mainSrc.indexOf('for (const hook of ["createItem", "updateItem", "deleteItem"])'),
      mainSrc.indexOf("// ActorDelta#restore()")
    );
    const itemSyncs = [];
    const itemHandlers = {};
    const sbItem = {
      booted: true,
      Hooks: { on: (name, fn) => { itemHandlers[name] = fn; } },
      itemCarriesSubjectVideoEffect: () => false,
      itemCarriesRingEffect: () => false,
      scheduleActorEffectSync: (actor, opts) => itemSyncs.push({ actor, opts })
    };
    vm.runInNewContext(itemHookSrc, sbItem);
    const ownerActor = { id: "aItem", documentName: "Actor" };
    itemHandlers.updateItem({ parent: ownerActor }, { effects: [] });
    assert.equal(itemSyncs.length, 1);
    assert.equal(itemSyncs[0].actor, ownerActor);
    assert.equal(itemSyncs[0].opts.ringReason, "item updated");
    assert.equal(itemSyncs[0].opts.syncVideo, true);

    // 7. syncSceneTokenRings refreshes subjectVideo on "effect duration check" even when !booted
    const syncRingsSrc = mainSrc.slice(
      mainSrc.indexOf("function syncSceneTokenRings("),
      mainSrc.indexOf('Hooks.on("updateToken"')
    );
    const videoApplied = [];
    const vidTok = { hasDynamicRing: true, ring: { id: "r1" }, mesh: { destroyed: false } };
    const sbRings = {
      booted: false,
      canvas: { scene: { id: "s1" }, tokens: { placeables: [vidTok] } },
      tokenDocOf: () => ({ ring: { subject: { texture: null } } }),
      hasSubjectVideoState: () => true,
      getEffectiveSubjectVideo: () => "",
      hasVideoExtension: () => false,
      applySubjectVideo: (ring, mesh) => videoApplied.push({ ring, mesh }),
      syncConfigPreviewSubjectVideos() {}
    };
    vm.runInNewContext(syncRingsSrc, sbRings);
    sbRings.syncSceneTokenRings("effect duration check");
    assert.equal(videoApplied.length, 1, "!booted effect duration check must still sync expiring subjectVideo");

    // 8. syncPrototypeConfigWindows prefers static subject texture over stale subjectVideo & trims whitespace
    const syncSrc = mainSrc.slice(mainSrc.indexOf("function syncPrototypeConfigWindows("), mainSrc.indexOf("// Keyed by Application instance"));
    const warnState = { hidden: true };
    const picker = { value: "", _setValue(v) { this.value = v; }, _refresh() {} };
    const protoActor = {
      prototypeToken: {
        _source: {
          ring: { enabled: true, subject: { texture: "static.png" } },
          flags: { "multiple-rings": { subjectVideo: "video.webm" } }
        },
        ring: { enabled: true }
      }
    };
    const protoApp = {
      actor: protoActor,
      isPrototype: true,
      element: {
        querySelector: (sel) => sel === '[name="ring.subject.texture"]'
          ? picker
          : (sel === ".texture-src-warning" ? { toggleAttribute(n, f) { warnState[n] = Boolean(f); } } : null)
      }
    };
    const { getOwnSubjectVideo } = await import("../scripts/subject-video.mjs");
    const sbProto = {
      FLAG_PATH: "flags.multiple-rings.ringAppearance",
      SUBJECT_VIDEO_FLAG_PATH: "flags.multiple-rings.subjectVideo",
      foundry: {
        applications: { instances: new Map([["a", protoApp]]) },
        data: { operators: { ForcedDeletion } },
        utils: globalThis.foundry.utils
      },
      getOwnRingId: () => "",
      getOwnSubjectVideo,
      hasStoredModuleFlag: () => false,
      syncRingGallerySelection() {}
    };
    vm.runInNewContext(syncSrc, sbProto);
    sbProto.syncPrototypeConfigWindows(protoActor);
    assert.equal(picker.value, "static.png", "static subject texture must take precedence over subjectVideo");
    assert.equal(warnState.hidden, false);

    // Whitespace-only subjectVideo must normalize to empty and keep warning hidden
    protoActor.prototypeToken._source.ring.subject.texture = null;
    protoActor.prototypeToken._source.flags["multiple-rings"].subjectVideo = "   ";
    sbProto.syncPrototypeConfigWindows(protoActor);
    assert.equal(picker.value, "");
    assert.equal(warnState.hidden, true);

    // 9. enhanceSubjectVideoPicker unhides .texture-src-warning for video subjects and ignores late static load after ring disabled
    const { enhanceSubjectVideoPicker } = await import("../scripts/subject-video.mjs");
    let resolveLateTex;
    const lateTexPromise = new Promise(r => { resolveLateTex = r; });
    const prevLoadTex = globalThis.foundry.canvas;
    const prevHTMLElement = globalThis.HTMLElement;
    class FakeHTMLElement {}
    globalThis.HTMLElement = FakeHTMLElement;
    globalThis.foundry.canvas = {
      getTexture: () => null,
      loadTexture: () => lateTexPromise
    };
    const fakePreviewTok = {
      destroyed: false,
      hasDynamicRing: true,
      document: { id: "tok1", documentName: "Token", ring: { enabled: true } },
      ring: { configured: 0, configure() { this.configured++; } },
      mesh: { destroyed: false, texture: "BASE_ART" }
    };
    const listeners = new Map();
    const pickerDom = {
      value: "",
      attrs: {},
      getAttribute(n) { return this.attrs[n] ?? null; },
      setAttribute(n, v) { this.attrs[n] = v; },
      _setValue(v) { this.value = v; },
      _refresh() {},
      addEventListener(ev, fn) { listeners.set(ev, fn); }
    };
    const warnDom = { hidden: true, toggleAttribute(n, f) { if (n === "hidden") this.hidden = Boolean(f); } };
    const ringEnabledDom = { checked: true };
    const formRoot = Object.assign(new FakeHTMLElement(), {
      querySelector(sel) {
        if (sel === '[name="ring.subject.texture"]') return pickerDom;
        if (sel === '[name="ring.enabled"]') return ringEnabledDom;
        if (sel === ".texture-src-warning") return warnDom;
        return null;
      }
    });
    const fakeCfgApp = {
      isPrototype: false,
      document: {
        id: "tok1",
        documentName: "Token",
        ring: { enabled: true, subject: { texture: null } },
        _source: { ring: { enabled: true, subject: { texture: null } }, flags: { "multiple-rings": { subjectVideo: "hero.webm" } } }
      },
      _preview: { object: fakePreviewTok }
    };
    try {
      enhanceSubjectVideoPicker(fakeCfgApp, formRoot, (a) => a.document);
      assert.equal(pickerDom.value, "hero.webm");
      assert.equal(warnDom.hidden, false, "enhanceSubjectVideoPicker must unhide .texture-src-warning for video subject");

      // User picks static image, then unchecks ring.enabled before texture finishes loading
      pickerDom.value = "new-subject.png";
      listeners.get("change")();
      await new Promise(r => setTimeout(r, 10));
      fakePreviewTok.hasDynamicRing = false;
      fakePreviewTok.document.ring.enabled = false;
      fakePreviewTok.ring = null;
      resolveLateTex({ valid: true, baseTexture: { valid: true, width: 100, height: 100 } });
      await new Promise(r => setTimeout(r, 10));
      assert.equal(fakePreviewTok.mesh.texture, "BASE_ART", "late static-subject load must not overwrite disabled-ring base texture");
    } finally {
      globalThis.foundry.canvas = prevLoadTex;
      globalThis.HTMLElement = prevHTMLElement;
    }
  } finally {
    globalThis.foundry = prevFoundry;
    globalThis.CONST = prevConst;
  }
});

test("Round 12 (behaviour): ==container deadlock, ==tokens precedence, prototypeToken:undefined, non-recursive flag preservation, preCreate updateSource, static/AE video precedence, and late-boot config injection", async () => {
  const prevFoundry = globalThis.foundry;
  const prevConst = globalThis.CONST;
  const prevGame = globalThis.game;
  class DataFieldOperator {
    constructor(v) { this.value = v; }
    static get(v) { return v instanceof DataFieldOperator ? v.value : v; }
  }
  class ForcedDeletion extends DataFieldOperator {}
  class ForcedReplacement extends DataFieldOperator {
    static create(v) {
      return new Proxy(new ForcedReplacement(v), {
        ownKeys: (t) => (t.value && typeof t.value === "object" ? Reflect.ownKeys(t.value) : []),
        get: (t, p, r) => (Reflect.has(t, p) ? Reflect.get(t, p, r) : t.value?.[p]),
        set: (t, p, val) => { if (t.value && typeof t.value === "object") { t.value[p] = val; return true; } return false; },
        getOwnPropertyDescriptor: (t, p) => (t.value && typeof t.value === "object" ? Reflect.getOwnPropertyDescriptor(t.value, p) : undefined)
      });
    }
  }
  const setProp = (obj, pathStr, val) => {
    const parts = pathStr.split(".");
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) { cur[parts[i]] ??= {}; cur = cur[parts[i]]; }
    cur[parts[parts.length - 1]] = val;
  };
  globalThis.foundry = {
    data: { operators: { DataFieldOperator, ForcedDeletion, ForcedReplacement } },
    utils: {
      setProperty: setProp,
      getProperty: (o, p) => p.split(".").reduce((a, k) => a?.[k], o),
      deepClone: (v) => structuredClone(v)
    }
  };
  globalThis.CONST = { VIDEO_FILE_EXTENSIONS: { webm: "video/webm" } };
  globalThis.game = { user: { isGM: true }, actors: new Map(), scenes: new Map(), packs: new Map() };

  try {
    const {
      findPayloadPath,
      unwrapOperatorValue,
      rewriteSubjectVideoOperation,
      extractSceneTokensUpdate
    } = await import("../scripts/payload-rewrite.mjs");
    const {
      getEffectiveSubjectVideo,
      applyDerivedSubjectVideo
    } = await import("../scripts/subject-video.mjs");

    // 1. Legacy ==container key before plain sibling must NOT deadlock
    const d1 = { "==ring": { enabled: true, subject: { texture: "hero.webm" } }, ring: { enabled: true } };
    rewriteSubjectVideoInPayload(d1, { isCreate: false });
    assert.equal(d1["==ring"].subject.texture, null);
    assert.equal(d1.flags["multiple-rings"].subjectVideo, "hero.webm");

    const d2 = { ring: { "==subject": { texture: "hero.webm" }, subject: { texture: "static.png" } } };
    rewriteSubjectVideoInPayload(d2, { isCreate: false });
    assert.equal(d2.ring["==subject"].texture, null);
    assert.equal(d2.flags["multiple-rings"].subjectVideo, "hero.webm");

    const d3 = { "ring.==subject": { texture: "hero.webm" }, "ring.subject": { scale: 1.2 } };
    rewriteSubjectVideoInPayload(d3, { isCreate: false });
    assert.equal(d3["ring.==subject"].texture, null);
    assert.equal(d3.flags["multiple-rings"].subjectVideo, "hero.webm");

    const d4 = { prototypeToken: { "==ring": { enabled: true, subject: { texture: "hero.webm" } } }, "prototypeToken.ring.enabled": true };
    rewriteSubjectVideoInPayload(d4, { prefix: "prototypeToken", isCreate: false });
    assert.equal(d4.prototypeToken["==ring"].subject.texture, null);
    assert.equal(d4.prototypeToken.flags["multiple-rings"].subjectVideo, "hero.webm");

    // 2. Scene ==tokens wins over plain tokens regardless of key order
    const scEntry1 = {
      _id: "sc1",
      tokens: [{ _id: "t1", ring: { subject: { texture: "old.png" } } }],
      "==tokens": [{ _id: "t2", ring: { subject: { texture: "hero.webm" } } }]
    };
    const ext1 = extractSceneTokensUpdate(scEntry1);
    assert.equal(ext1.replaced, true);
    assert.equal(ext1.tokens[0]._id, "t2");
    rewriteSubjectVideoOperation({ documentName: "Scene" }, { updates: [scEntry1] }, "updates");
    assert.equal(scEntry1["==tokens"][0].ring.subject.texture, null);
    assert.equal(scEntry1["==tokens"][0].flags["multiple-rings"].subjectVideo, "hero.webm");
    assert.equal(scEntry1.tokens[0].ring.subject.texture, "old.png");

    // 3. prototypeToken: undefined followed by flat prototypeToken.* materializes video rewrite
    const u1 = { prototypeToken: undefined, "prototypeToken.ring.subject.texture": "hero.webm" };
    rewriteSubjectVideoInPayload(u1, { prefix: "prototypeToken", isCreate: false });
    assert.equal(u1["prototypeToken.ring.subject.texture"], null);
    assert.equal(u1["prototypeToken.flags.multiple-rings.subjectVideo"], "hero.webm");

    const u2 = { "prototypeToken.ring.subject.texture": "hero.webm", prototypeToken: undefined };
    rewriteSubjectVideoInPayload(u2, { prefix: "prototypeToken", isCreate: false });
    assert.equal(u2["prototypeToken.ring.subject.texture"], "hero.webm", "later prototypeToken:undefined still shadows earlier flat key");

    // 4. Non-recursive Token.update with video texture preserves existing token flags
    const existingTokDoc = {
      _source: { flags: { "multiple-rings": { ringAppearance: "coreBronze" }, otherMod: { x: 1 } } }
    };
    const nrOp = {
      recursive: false,
      parent: { tokens: new Map([["t1", existingTokDoc]]) },
      updates: [{ _id: "t1", ring: { enabled: true, subject: { texture: "hero.webm" } } }]
    };
    rewriteSubjectVideoOperation({ documentName: "Token" }, nrOp, "updates");
    assert.equal(nrOp.updates[0].ring.subject.texture, null);
    assert.deepEqual(nrOp.updates[0].flags, {
      "multiple-rings": { ringAppearance: "coreBronze", subjectVideo: "hero.webm" },
      otherMod: { x: 1 }
    });

    // 4b. Non-recursive Token.update switching to static clears old subjectVideo while preserving other flags
    const existingVidDoc = {
      _source: { flags: { "multiple-rings": { ringAppearance: "coreBronze", subjectVideo: "old.webm" }, otherMod: { x: 1 } } }
    };
    const nrStaticOp = {
      recursive: false,
      parent: { tokens: new Map([["t1", existingVidDoc]]) },
      updates: [{ _id: "t1", ring: { enabled: true, subject: { texture: "static.png" } } }]
    };
    rewriteSubjectVideoOperation({ documentName: "Token" }, nrStaticOp, "updates");
    assert.deepEqual(nrStaticOp.updates[0].flags, {
      "multiple-rings": { ringAppearance: "coreBronze" },
      otherMod: { x: 1 }
    });

    // 5. preCreateToken / preCreateActor rewrite doc.updateSource() video mutations from earlier hooks
    const preCreateSrc = mainSrc.slice(
      mainSrc.indexOf('Hooks.on("preCreateToken"'),
      mainSrc.indexOf("function installLibWrapperPatches(")
    );
    const preHandlers = {};
    const sbPre = {
      SUBJECT_VIDEO_FLAG_PATH: "flags.multiple-rings.subjectVideo",
      Hooks: { on: (n, fn) => { preHandlers[n] = fn; } },
      findPayloadPath,
      unwrapOperatorValue,
      hasVideoExtension,
      stripEmptyRingFlagOnCreate() {}
    };
    vm.runInNewContext(preCreateSrc, sbPre);
    const tokPatches = [];
    preHandlers.preCreateToken(
      { _source: { ring: { subject: { texture: "from-hook.webm" } } }, updateSource: (p) => tokPatches.push(p) },
      { name: "Hero" }
    );
    assert.equal(tokPatches.length, 1);
    assert.equal(tokPatches[0]["ring.subject.texture"], null);
    assert.equal(tokPatches[0]["flags.multiple-rings.subjectVideo"], "from-hook.webm");

    const actPatches = [];
    preHandlers.preCreateActor(
      { _source: { prototypeToken: { ring: { subject: { texture: "proto-hook.webm" } } } }, updateSource: (p) => actPatches.push(p) },
      { name: "Actor" }
    );
    assert.equal(actPatches.length, 1);
    assert.equal(actPatches[0]["prototypeToken.ring.subject.texture"], null);
    assert.equal(actPatches[0]["prototypeToken.flags.multiple-rings.subjectVideo"], "proto-hook.webm");

    // 6. Unified subject precedence: AE override > explicit static _source.ring.subject.texture > own subjectVideo
    const bothDoc = {
      documentName: "Token",
      hidden: false,
      ring: { enabled: true, subject: { texture: "static.png" } },
      _source: {
        ring: { enabled: true, subject: { texture: "static.png" } },
        flags: { "multiple-rings": { subjectVideo: "stale.webm" } }
      },
      actor: { appliedEffects: [] }
    };
    assert.equal(getEffectiveSubjectVideo(bothDoc), "", "explicit static texture beats own subjectVideo flag");
    applyDerivedSubjectVideo(bothDoc);
    assert.equal(bothDoc.ring.subject.texture, "static.png");

    // ActiveEffect override beats explicit static texture, and restores static texture when removed
    bothDoc.actor.appliedEffects = [{
      active: true,
      system: { changes: [{ key: "flags.multiple-rings.subjectVideo", type: "override", value: "buff.webm", priority: 50 }] }
    }];
    assert.equal(getEffectiveSubjectVideo(bothDoc), "buff.webm");
    applyDerivedSubjectVideo(bothDoc);
    assert.equal(bothDoc.ring.subject.texture, "buff.webm");

    bothDoc.actor.appliedEffects = [];
    applyDerivedSubjectVideo(bothDoc);
    assert.equal(bothDoc.ring.subject.texture, "static.png", "removing AE restores explicit static texture");

    // 7. activateFlow late-boot injection injects into already-open TokenConfig / PrototypeTokenConfig windows
    const actTailStart = mainSrc.indexOf("    booted = true;\r\n    if (!pendingSheets.has(worldConfigId)") !== -1
      ? mainSrc.indexOf("    booted = true;\r\n    if (!pendingSheets.has(worldConfigId)")
      : mainSrc.indexOf("    booted = true;\n    if (!pendingSheets.has(worldConfigId)");
    const actTailEnd = mainSrc.indexOf("    refreshAllRingTokens();", actTailStart);
    const actTail = mainSrc.slice(actTailStart, actTailEnd);
    const injectedApps = [];
    const releasedBoot = [];
    const openCfgApp = { element: { querySelector: (sel) => (sel === '[name="ring.subject.texture"]' ? {} : null) } };
    const otherApp = { element: { querySelector: () => null } };
    const sbAct = {
      booted: false,
      worldConfigId: "world",
      pendingSheets: new Map(),
      variantJobs: new Map(),
      overlayRetryJobs: new Map(),
      releasePackTopImages: (id) => releasedBoot.push(`top:${id}`),
      releaseSourceTexture: (id) => releasedBoot.push(id),
      registerDaeIntegration() {},
      foundry: { applications: { instances: new Map([["cfg", openCfgApp], ["other", otherApp]]) } },
      retryInject: (app, el) => injectedApps.push({ app, el })
    };
    vm.runInNewContext(actTail, sbAct);
    assert.equal(sbAct.booted, true);
    assert.deepEqual(releasedBoot, ["top:world", "world"], "activateFlow releases worldConfigId top & source textures once booted");
    assert.equal(injectedApps.length, 1, "late-boot activateFlow must inject into open config windows");
    assert.equal(injectedApps[0].app, openCfgApp);
  } finally {
    globalThis.foundry = prevFoundry;
    globalThis.CONST = prevConst;
    globalThis.game = prevGame;
  }
});

test("Round 13 (behaviour): createIdbStore sync-throw TDZ fix, read-only TokenConfig disabled ring controls, and dotted ==root.child operator precedence", async () => {
  const prevIDB = globalThis.indexedDB;
  const prevFoundry = globalThis.foundry;
  const prevConst = globalThis.CONST;

  // 1. createIdbStore.open() must not throw TDZ ReferenceError when indexedDB.open() throws synchronously,
  //    and must not permanently cache null so a later working open succeeds.
  const { createIdbStore } = await import("../scripts/ring-cache.mjs");
  let shouldThrow = true;
  globalThis.indexedDB = {
    open() {
      if (shouldThrow) throw new Error("SecurityError");
      const req = { result: { objectStoreNames: { contains: () => true }, close() {} } };
      queueMicrotask(() => req.onsuccess?.());
      return req;
    }
  };
  try {
    const store = createIdbStore("mr-test-tdz", "frames", 1);
    const first = await store.open();
    assert.equal(first, null, "sync throw in indexedDB.open must resolve null cleanly");
    shouldThrow = false;
    const second = await store.open();
    assert.ok(second, "failed sync open must not permanently poison dbPromise");
  } finally {
    globalThis.indexedDB = prevIDB;
  }

  // 2. Dotted legacy ==root.child operator keys (shadowing, ==prototypeToken.*, ==flags.*, flags.==multiple-rings.*)
  class DataFieldOperator {
    constructor(v) { this.value = v; }
    static get(v) { return v instanceof DataFieldOperator ? v.value : v; }
  }
  class ForcedDeletion extends DataFieldOperator {}
  class ForcedReplacement extends DataFieldOperator {
    static create(v) {
      return new Proxy(new ForcedReplacement(v), {
        ownKeys: (t) => (t.value && typeof t.value === "object" ? Reflect.ownKeys(t.value) : []),
        get: (t, p, r) => (Reflect.has(t, p) ? Reflect.get(t, p, r) : t.value?.[p]),
        set: (t, p, val) => { if (t.value && typeof t.value === "object") { t.value[p] = val; return true; } return false; },
        getOwnPropertyDescriptor: (t, p) => (t.value && typeof t.value === "object" ? Reflect.getOwnPropertyDescriptor(t.value, p) : undefined)
      });
    }
  }
  const setProp = (obj, pathStr, val) => {
    const parts = pathStr.split(".");
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) { cur[parts[i]] ??= {}; cur = cur[parts[i]]; }
    cur[parts[parts.length - 1]] = val;
  };
  globalThis.foundry = {
    data: { operators: { DataFieldOperator, ForcedDeletion, ForcedReplacement } },
    utils: { setProperty: setProp }
  };
  globalThis.CONST = { VIDEO_FILE_EXTENSIONS: { webm: "video/webm" } };

  try {
    // 2A. ==ring.subject.texture (video) wins over plain ring.subject.texture (static)
    const r1 = { "==ring.subject.texture": "hero.webm", "ring.subject.texture": "static.png" };
    rewriteSubjectVideoInPayload(r1, { doc: { _source: { flags: { "multiple-rings": { subjectVideo: "old.webm" } } } }, isCreate: false });
    assert.equal(r1["==ring.subject.texture"], null);
    assert.equal(r1["flags.multiple-rings.subjectVideo"], "hero.webm");

    // 2B. ==ring.subject.texture (static) shadows plain ring.subject.texture (video)
    const r2 = { "==ring.subject.texture": "static.png", "ring.subject.texture": "hero.webm" };
    rewriteSubjectVideoInPayload(r2, { isCreate: false });
    assert.equal(r2["ring.subject.texture"], "hero.webm");
    assert.equal(r2.flags, undefined);
    assert.equal(r2["flags.multiple-rings.subjectVideo"], undefined);

    // 2C. ==prototypeToken.ring.subject.texture materializes inside ==prototypeToken so #cleanKeys keeps subjectVideo
    const r3 = { "==prototypeToken.ring.subject.texture": "hero.webm" };
    rewriteSubjectVideoInPayload(r3, { prefix: "prototypeToken", isCreate: false });
    assert.equal(r3["==prototypeToken.ring.subject.texture"], undefined);
    assert.equal(r3["==prototypeToken"].ring.subject.texture, null);
    assert.equal(r3["==prototypeToken"].flags["multiple-rings"].subjectVideo, "hero.webm");

    // 2D. ==flags.other and flags.==multiple-rings.other block subjectVideo injection without silently wiping video
    const r4a = { "==flags.other": 1, "ring.subject.texture": "hero.webm" };
    rewriteSubjectVideoInPayload(r4a, { isCreate: false });
    assert.equal(r4a["ring.subject.texture"], "hero.webm");
    assert.equal(r4a.flags, undefined);
    assert.equal(r4a["flags.multiple-rings.subjectVideo"], undefined);

    const r4b = { "flags.==multiple-rings.other": 1, "ring.subject.texture": "hero.webm" };
    rewriteSubjectVideoInPayload(r4b, { isCreate: false });
    assert.equal(r4b["ring.subject.texture"], "hero.webm");
    assert.equal(r4b["flags.multiple-rings.subjectVideo"], undefined);

    // 2E. Shadowed flags.==multiple-rings.other (overwritten by later plain flags) does NOT block
    const r4c = { "flags.==multiple-rings.other": 1, flags: { ok: 1 }, "ring.subject.texture": "hero.webm" };
    rewriteSubjectVideoInPayload(r4c, { isCreate: false });
    assert.equal(r4c.flags["multiple-rings"].subjectVideo, "hero.webm");

    // 3. injectRingSelect disables select & galleryBtn on read-only (isEditable === false) TokenConfig
    assert.match(mainSrc, /const readOnly = app\?\.isEditable === false;\s*select\.disabled = readOnly;/);
    assert.match(mainSrc, /galleryBtn\.disabled = readOnly;/);
  } finally {
    globalThis.foundry = prevFoundry;
    globalThis.CONST = prevConst;
  }
});

test("Round 14 (behaviour): first-seen operator slot precedence, mixed ring/ring.* normalization, DAE token.* final phase, and read-only gallery onSelect guard", async () => {
  const prevFoundry = globalThis.foundry;
  const prevConst = globalThis.CONST;
  const prevDAE = globalThis.DAE;
  class DataFieldOperator {
    constructor(v) { this.value = v; }
    static get(v) { return v instanceof DataFieldOperator ? v.value : v; }
  }
  class ForcedDeletion extends DataFieldOperator {}
  class ForcedReplacement extends DataFieldOperator {
    static create(v) {
      return new Proxy(new ForcedReplacement(v), {
        ownKeys: (t) => (t.value && typeof t.value === "object" ? Reflect.ownKeys(t.value) : []),
        get: (t, p, r) => (Reflect.has(t, p) ? Reflect.get(t, p, r) : t.value?.[p]),
        set: (t, p, val) => { if (t.value && typeof t.value === "object") { t.value[p] = val; return true; } return false; },
        getOwnPropertyDescriptor: (t, p) => (t.value && typeof t.value === "object" ? Reflect.getOwnPropertyDescriptor(t.value, p) : undefined)
      });
    }
  }
  const setProp = (obj, pathStr, val) => {
    const parts = pathStr.split(".");
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) { cur[parts[i]] ??= {}; cur = cur[parts[i]]; }
    cur[parts[parts.length - 1]] = val;
  };
  globalThis.foundry = {
    data: { operators: { DataFieldOperator, ForcedDeletion, ForcedReplacement }, fields: { StringField: class {} } },
    utils: { setProperty: setProp }
  };
  globalThis.CONST = { VIDEO_FILE_EXTENSIONS: { webm: "video/webm" } };

  try {
    // 1. First-seen slot order when ==ring and ==ring.* bracket -=ring
    const b1a = { "==ring": { subject: { texture: "static.png" } }, "-=ring": null, "==ring.subject.texture": "hero.webm" };
    rewriteSubjectVideoInPayload(b1a, { isCreate: false });
    assert.equal(b1a.flags, undefined, "-=ring at slot 1 beats ==ring at first-seen slot 0");
    assert.equal(b1a["flags.multiple-rings.subjectVideo"], undefined);

    const b1b = { "==ring.subject.texture": "static.png", "-=ring": null, "==ring": { subject: { texture: "hero.webm" } } };
    rewriteSubjectVideoInPayload(b1b, { isCreate: false });
    assert.equal(b1b.flags, undefined, "-=ring at slot 1 beats ==ring whose first-seen slot is 0");
    assert.equal(b1b["flags.multiple-rings.subjectVideo"], undefined);

    // Reverse order: -=ring at slot 0, ==ring.* at slot 1, ==ring at slot 2 -> ==ring wins
    const b1c = { "-=ring": null, "==ring.subject.texture": "static.png", "==ring": { subject: { texture: "hero.webm" } } };
    rewriteSubjectVideoInPayload(b1c, { isCreate: false });
    assert.equal(b1c["==ring"].subject.texture, null);
    assert.equal(b1c.flags["multiple-rings"].subjectVideo, "hero.webm");

    // 2. Mixed nested ring: { ... } + flat ring.* normalization
    const m1 = { ring: { "==subject": { texture: "hero.webm" } }, "ring.subject.texture": "static.png" };
    rewriteSubjectVideoInPayload(m1, { doc: { _source: { flags: { "multiple-rings": { subjectVideo: "old.webm" } } } }, isCreate: false });
    assert.equal(m1.ring["==subject"].texture, null);
    assert.equal(m1.flags["multiple-rings"].subjectVideo, "hero.webm");

    const m2 = { ring: { enabled: true, "==subject.texture": "hero.webm" }, "ring.subject.texture": "static.png" };
    rewriteSubjectVideoInPayload(m2, { doc: { _source: { flags: { "multiple-rings": { subjectVideo: "old.webm" } } } }, isCreate: false });
    assert.equal(m2.ring["==subject.texture"], null);
    assert.equal(m2["flags.multiple-rings.subjectVideo"], "hero.webm");

    const m3 = { ring: { "==subject": { texture: "static.png" } }, "ring.subject.texture": "hero.webm" };
    rewriteSubjectVideoInPayload(m3, { isCreate: false });
    assert.equal(m3.flags, undefined, "==subject static must block flat video subjectVideo");

    const m4 = { ring: { "-=subject": null }, "ring.subject.texture": "hero.webm" };
    rewriteSubjectVideoInPayload(m4, { isCreate: false });
    assert.equal(m4.flags, undefined, "-=subject inside ring must shadow flat ring.subject.texture");

    const m5 = { ring: { "==subject": { texture: "static.png" }, "-=subject": null }, "ring.==subject.texture": "hero.webm" };
    rewriteSubjectVideoInPayload(m5, { isCreate: false });
    assert.equal(m5.flags, undefined, "-=subject after ==subject inside ring must win over flat ring.==subject.texture");

    const m6 = { prototypeToken: { ring: { "-=subject": null } }, "prototypeToken.ring.subject.texture": "hero.webm" };
    rewriteSubjectVideoInPayload(m6, { prefix: "prototypeToken", isCreate: false });
    assert.equal(m6.prototypeToken.flags, undefined, "Actor prototypeToken.ring.-=subject must shadow flat video");

    // 3. DAE ValidSpec registers token.flags.multiple-rings.ringAppearance as phase "final"
    const daeSrc = mainSrc.slice(
      mainSrc.indexOf("function registerDaeIntegration("),
      mainSrc.indexOf('Hooks.once("dae.ready"')
    );
    const unionSpecs = { allSpecsObj: {}, allSpecs: [], derivedSpecsObj: {}, derivedSpecs: [] };
    class FakeValidSpec {
      constructor(fieldSpec, fieldType, forcedMode, label, description, phase) {
        Object.assign(this, { fieldSpec, fieldType, forcedMode, label, description, phase });
      }
    }
    FakeValidSpec.actorSpecs = { union: unionSpecs };
    const sbDae = {
      daeRegistered: false,
      daeOptionsWrapped: false,
      FLAG_PATH: "flags.multiple-rings.ringAppearance",
      TOKEN_FLAG_PATH: "token.flags.multiple-rings.ringAppearance",
      MODULE_ID: "multiple-rings",
      DAE: { ValidSpec: FakeValidSpec },
      foundry: globalThis.foundry,
      game: { modules: new Map(), i18n: { localize: (k) => k } },
      getRingChoices: () => ({}),
      libWrapper: { register() {} },
      console: { log() {}, warn() {} }
    };
    vm.runInNewContext(daeSrc, sbDae);
    sbDae.registerDaeIntegration();
    assert.equal(unionSpecs.allSpecsObj["flags.multiple-rings.ringAppearance"].phase, "initial");
    assert.equal(unionSpecs.allSpecsObj["token.flags.multiple-rings.ringAppearance"].phase, "final");

    // Unstamped DAE token.* effect at priority 50 beats explicit final-phase effect at priority 10
    const { resolveEffectOverride } = await import("../scripts/payload-rewrite.mjs");
    globalThis.DAE = { ValidSpec: FakeValidSpec };
    const actor = {
      appliedEffects: [
        { active: true, system: { changes: [{ key: "token.flags.multiple-rings.ringAppearance", type: "override", value: "packA", phase: "initial", priority: 50 }] } },
        { active: true, system: { changes: [{ key: "token.flags.multiple-rings.ringAppearance", type: "override", value: "packB", phase: "final", priority: 10 }] } }
      ]
    };
    assert.equal(resolveEffectOverride(actor, k => k === "token.flags.multiple-rings.ringAppearance"), "packA");

    // 4. Read-only TokenConfig closes open gallery and blocks onSelect/change
    assert.match(mainSrc, /if \(readOnly\) closeRingGalleryForApp\(app\);/);
    assert.match(mainSrc, /if \(isConfigClosing\(\) \|\| app\?\.isEditable === false\) \{\s*closeRingGalleryForApp\(app\);\s*return;\s*\}/);
    assert.match(mainSrc, /if \(!liveSelect \|\| liveSelect\.disabled\) return;/);
  } finally {
    globalThis.foundry = prevFoundry;
    globalThis.CONST = prevConst;
    globalThis.DAE = prevDAE;
  }
});

test("Round 15 (behaviour): hasVideoExtension own-property guard, ==ring inner operator shadowing, deleteActor refresh, materializeSheet materialized/variantJobs guards, replan failedTopImages clear, and closing-config guard", async () => {
  const prevFoundry = globalThis.foundry;
  const prevConst = globalThis.CONST;
  class DataFieldOperator {
    constructor(v) { this.value = v; }
    static get(v) { return v instanceof DataFieldOperator ? v.value : v; }
  }
  class ForcedDeletion extends DataFieldOperator {}
  class ForcedReplacement extends DataFieldOperator {
    static create(v) {
      return new Proxy(new ForcedReplacement(v), {
        ownKeys: (t) => (t.value && typeof t.value === "object" ? Reflect.ownKeys(t.value) : []),
        get: (t, p, r) => (Reflect.has(t, p) ? Reflect.get(t, p, r) : t.value?.[p]),
        set: (t, p, val) => { if (t.value && typeof t.value === "object") { t.value[p] = val; return true; } return false; },
        getOwnPropertyDescriptor: (t, p) => (t.value && typeof t.value === "object" ? Reflect.getOwnPropertyDescriptor(t.value, p) : undefined)
      });
    }
  }
  const setProp = (obj, pathStr, val) => {
    const parts = pathStr.split(".");
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) { cur[parts[i]] ??= {}; cur = cur[parts[i]]; }
    cur[parts[parts.length - 1]] = val;
  };
  globalThis.foundry = {
    data: { operators: { DataFieldOperator, ForcedDeletion, ForcedReplacement } },
    utils: { setProperty: setProp }
  };
  globalThis.CONST = { VIDEO_FILE_EXTENSIONS: Object.freeze({ webm: "video/webm", mp4: "video/mp4" }) };

  try {
    // 1. hasVideoExtension must not match Object.prototype keys like constructor / __proto__
    assert.equal(hasVideoExtension("hero.constructor"), false);
    assert.equal(hasVideoExtension("hero.__proto__"), false);
    assert.equal(hasVideoExtension("hero.toString"), false);
    assert.equal(hasVideoExtension("hero.webm"), true);
    const protoKeyPayload = { "ring.subject.texture": "assets/token.constructor" };
    rewriteSubjectVideoInPayload(protoKeyPayload, { isCreate: true });
    assert.equal(protoKeyPayload["ring.subject.texture"], "assets/token.constructor");
    assert.equal(protoKeyPayload["flags.multiple-rings.subjectVideo"], undefined);

    // 2. Operator precedence inside ==ring.* branches (no early inOpBranch skip)
    const op1 = { "==ring.==subject.texture": "hero.webm", "==ring.subject.texture": "hero.png" };
    rewriteSubjectVideoInPayload(op1, { isCreate: false });
    assert.equal(op1["==ring.==subject.texture"], null);
    assert.equal(op1["flags.multiple-rings.subjectVideo"], "hero.webm");

    const op2 = { "==ring.==subject": { texture: "hero.png" }, "==ring.subject.texture": "hero.webm" };
    rewriteSubjectVideoInPayload(op2, { isCreate: false });
    assert.equal(op2.flags, undefined);
    assert.equal(op2["flags.multiple-rings.subjectVideo"], undefined);

    const op3 = { "==ring.==subject.texture": "hero.webm", "==ring.-=subject": null };
    rewriteSubjectVideoInPayload(op3, { isCreate: false });
    assert.equal(op3.flags, undefined);
    assert.equal(op3["flags.multiple-rings.subjectVideo"], undefined);

    const op4 = { "==ring.subject.texture": "hero.webm", "==ring.-=subject": null };
    rewriteSubjectVideoInPayload(op4, { isCreate: false });
    assert.equal(op4.flags, undefined);
    assert.equal(op4["flags.multiple-rings.subjectVideo"], undefined);

    const op5 = { "==ring.==subject.texture": "hero.png", "==ring.-=subject": null, "==ring.==subject": { texture: "hero.webm" } };
    rewriteSubjectVideoInPayload(op5, { isCreate: false });
    assert.equal(op5.flags, undefined);
    assert.equal(op5["flags.multiple-rings.subjectVideo"], undefined);

    // 3. deleteActor hook refreshes dependent tokens' videos & ring packs
    const delActorSrc = mainSrc.slice(
      mainSrc.indexOf('Hooks.on("deleteActor"'),
      mainSrc.indexOf('Hooks.on("createToken"')
    );
    const delHandlers = {};
    const videoCalls = [];
    const ringCalls = [];
    const sbDel = {
      booted: true,
      Hooks: { on: (n, fn) => { delHandlers[n] = fn; } },
      refreshActorSubjectVideos: (a) => videoCalls.push(a),
      refreshActorTokens: (a, r) => ringCalls.push({ a, r })
    };
    vm.runInNewContext(delActorSrc, sbDel);
    const worldAct = { id: "aWorld", pack: null };
    const packAct = { id: "aPack", pack: "world.actors" };
    delHandlers.deleteActor(packAct);
    assert.equal(videoCalls.length, 0, "compendium actor delete must not touch scene tokens");
    delHandlers.deleteActor(worldAct);
    assert.equal(videoCalls[0], worldAct);
    assert.equal(ringCalls[0].a, worldAct);
    assert.equal(ringCalls[0].r, "actor deleted");

    // 4. materializeSheet does not markFailed already-materialized packs and does not release source while variantJobs active
    const matSrc = mainSrc.slice(
      mainSrc.indexOf("function materializeSheet("),
      mainSrc.indexOf("/** Make sure this token's pack AND its size variant are baked. */")
    );
    const failedCalls = [];
    const releasedSources = [];
    const sbMat = {
      atlasCtx: {},
      materialized: new Set(),
      pendingSheets: new Map(),
      stagedTextures: new Map(),
      variantJobs: new Map([["packB", Promise.resolve()]]),
      overlayRetryJobs: new Map(),
      failedSheets: new Map(),
      sheetSources: new Map([["packB", {}]]),
      sheetSlots: new Map(),
      plannedOrder: [],
      appliedScaleCaps: new Map(),
      warnedNoWearers: new Set(),
      lastUsed: new Map(),
      worldConfigId: "world",
      booted: true,
      MODULE_ID: "multiple-rings",
      packHasWearers: () => true,
      packScaleCap: () => 1,
      hasUnusedVariants: () => false,
      scheduleEviction() {},
      isFailed: () => false,
      bakeRects: () => [{ key: "packB:med" }],
      missingRects: () => [{ key: "packB:lrg" }],
      bakeWithStripFallback: async () => {
        sbMat.materialized.add("packB");
        return false;
      },
      markFailed: (id) => failedCalls.push(id),
      releaseSourceTexture: (id) => releasedSources.push(id),
      releasePackTopImages() {},
      console: { log() {}, warn() {} }
    };
    vm.runInNewContext(matSrc, sbMat);
    const matOk = await sbMat.materializeSheet("packB");
    assert.equal(matOk, true, "already-materialized pack must not fail materializeSheet");
    assert.equal(failedCalls.length, 0, "already-materialized pack must never be marked failed");
    assert.equal(releasedSources.length, 0, "active variantJobs must keep source texture alive");

    // 5. replanAndRefresh clears failedTopImages on retryFailures: true
    assert.match(mainSrc, /if \(retryFailures\) failedTopImages\.clear\(\);/);
  } finally {
    globalThis.foundry = prevFoundry;
    globalThis.CONST = prevConst;
  }
});

test("Round 16 (behaviour): ==ring.subject / ==ring.==subject normalization, storedRingValue orphaned syntheticActor guard, pre-boot worldConfigId unload guard, plannedOrder-only rebuildAtlas, and RENDERING-safe config guard", async () => {
  const prevFoundry = globalThis.foundry;
  const prevConst = globalThis.CONST;
  class DataFieldOperator {
    constructor(v) { this.value = v; }
    static get(v) { return v instanceof DataFieldOperator ? v.value : v; }
  }
  class ForcedDeletion extends DataFieldOperator {}
  class ForcedReplacement extends DataFieldOperator {
    static create(v) {
      return new Proxy(new ForcedReplacement(v), {
        ownKeys: (t) => (t.value && typeof t.value === "object" ? Reflect.ownKeys(t.value) : []),
        get: (t, p, r) => (Reflect.has(t, p) ? Reflect.get(t, p, r) : t.value?.[p]),
        set: (t, p, val) => { if (t.value && typeof t.value === "object") { t.value[p] = val; return true; } return false; },
        getOwnPropertyDescriptor: (t, p) => (t.value && typeof t.value === "object" ? Reflect.getOwnPropertyDescriptor(t.value, p) : undefined)
      });
    }
  }
  const setProp = (obj, pathStr, val) => {
    const parts = pathStr.split(".");
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) { cur[parts[i]] ??= {}; cur = cur[parts[i]]; }
    cur[parts[parts.length - 1]] = val;
  };
  globalThis.foundry = {
    data: { operators: { DataFieldOperator, ForcedDeletion, ForcedReplacement } },
    utils: { setProperty: setProp },
    applications: { api: { ApplicationV2: { RENDER_STATES: { ERROR: -3, CLOSING: -2, CLOSED: -1, NONE: 0, RENDERING: 1, RENDERED: 2 } } } }
  };
  globalThis.CONST = { VIDEO_FILE_EXTENSIONS: Object.freeze({ webm: "video/webm" }) };

  try {
    // 1. Mixed nested + flat ==ring.subject / ==ring.==subject normalization
    const e1 = { "==ring.subject": { "==texture": "tokens/hero.webm" }, "==ring.subject.texture": "tokens/static.png" };
    rewriteSubjectVideoInPayload(e1, { doc: { _source: { flags: { "multiple-rings": { subjectVideo: "old.webm" } } } }, isCreate: false });
    assert.equal(e1["==ring.subject"]["==texture"], null);
    assert.equal(e1.flags["multiple-rings"].subjectVideo, "tokens/hero.webm");

    const e2 = { "==ring.subject": { "==texture": "tokens/static.png" }, "==ring.subject.texture": "tokens/hero.webm" };
    rewriteSubjectVideoInPayload(e2, { isCreate: false });
    assert.equal(e2.flags, undefined);
    assert.equal(e2["flags.multiple-rings.subjectVideo"], undefined);

    const e3 = { "==ring.subject": { "-=texture": null }, "==ring.subject.texture": "tokens/hero.webm" };
    rewriteSubjectVideoInPayload(e3, { isCreate: false });
    assert.equal(e3.flags, undefined);

    const e4 = { "==ring.==subject": { "-=texture": null }, "==ring.==subject.texture": "tokens/hero.webm" };
    rewriteSubjectVideoInPayload(e4, { isCreate: false });
    assert.equal(e4.flags, undefined);

    // 2. storedRingValue on TokenDocument ignores orphaned syntheticActor.prototypeToken when baseActor is null
    const storedSrc = mainSrc.slice(
      mainSrc.indexOf("function storedRingValue("),
      mainSrc.indexOf("/**\r\n * Effective ring pack") !== -1
        ? mainSrc.indexOf("/**\r\n * Effective ring pack")
        : mainSrc.indexOf("/**\n * Effective ring pack")
    );
    const sbStored = {
      getOwnRingId: (d) => d?.flags?.["multiple-rings"]?.ringAppearance || null,
      actorOf: (d) => d?.actor ?? null
    };
    vm.runInNewContext(storedSrc, sbStored);
    const orphanedUnlinked = {
      documentName: "Token",
      baseActor: null,
      flags: {},
      actor: { prototypeToken: { flags: { "multiple-rings": { ringAppearance: "coreBronze" } } } }
    };
    assert.equal(sbStored.storedRingValue(orphanedUnlinked), null, "deleted baseActor must not fall back to orphaned syntheticActor.prototypeToken");

    // 3. releaseSourceTexture does not unload worldConfigId while !booted
    const relSrc = mainSrc.slice(
      mainSrc.indexOf("function releaseSourceTexture("),
      mainSrc.indexOf("function registerAtlasSlot(")
    );
    const unloaded = [];
    const sbRel = {
      booted: false,
      worldConfigId: "coreSteel",
      rebuildInProgress: false,
      deferredReleasePacks: new Set(),
      sourceImgPath: () => "canvas/tokens/rings-steel.webp",
      pendingSheets: new Map(),
      variantJobs: new Map(),
      overlayRetryJobs: new Map(),
      stagedTextures: new Map(),
      resolvedTopImages: new Map(),
      topImageCache: new Map(),
      isTopUrlInUse: () => false,
      unloadTextureByPath: (p) => unloaded.push(p)
    };
    vm.runInNewContext(relSrc, sbRel);
    sbRel.releaseSourceTexture("coreSteel");
    assert.equal(unloaded.length, 0, "worldConfigId source texture must not be unloaded before boot completes");
    sbRel.booted = true;
    sbRel.releaseSourceTexture("coreSteel");
    assert.deepEqual(unloaded, ["canvas/tokens/rings-steel.webp"]);

    // 4. rebuildAtlas walks only plannedOrder (never appends unplanned staged packs)
    assert.doesNotMatch(mainSrc, /for \(const id of \[\.\.\.materialized\.keys\(\), \.\.\.stagedTextures\.keys\(\)/);

    // 5. isConfigClosing allows RENDERING (state === 1) while blocking CLOSING (state === -2)
    const closingGuardSrc = mainSrc.slice(
      mainSrc.indexOf("    const isConfigClosing = () => {"),
      mainSrc.indexOf("    const galleryBtn = document.createElement")
    );
    const sbGuard = { app: { state: 1, rendered: false }, foundry: globalThis.foundry };
    vm.runInNewContext(`${closingGuardSrc}\nvar resultRendering = isConfigClosing(); app.state = -2; var resultClosing = isConfigClosing();`, sbGuard);
    assert.equal(sbGuard.resultRendering, false, "RENDERING state must allow gallery picks");
    assert.equal(sbGuard.resultClosing, true, "CLOSING state must block gallery picks");
  } finally {
    globalThis.foundry = prevFoundry;
    globalThis.CONST = prevConst;
  }
});

test("Round 17 (behaviour): pre-boot worldConfigId overlay/unload protection and earlier ForcedDeletion ancestor shadowing", async () => {
  const prevFoundry = globalThis.foundry;
  const prevConst = globalThis.CONST;
  class DataFieldOperator {
    constructor(v) { this.value = v; }
    static get(v) { return v instanceof DataFieldOperator ? v.value : v; }
  }
  class ForcedDeletion extends DataFieldOperator {}
  class ForcedReplacement extends DataFieldOperator {
    static create(v) {
      return new Proxy(new ForcedReplacement(v), {
        ownKeys: (t) => (t.value && typeof t.value === "object" ? Reflect.ownKeys(t.value) : []),
        get: (t, p, r) => (Reflect.has(t, p) ? Reflect.get(t, p, r) : t.value?.[p]),
        set: (t, p, val) => { if (t.value && typeof t.value === "object") { t.value[p] = val; return true; } return false; },
        getOwnPropertyDescriptor: (t, p) => (t.value && typeof t.value === "object" ? Reflect.getOwnPropertyDescriptor(t.value, p) : undefined)
      });
    }
  }
  const setProp = (obj, pathStr, val) => {
    const parts = pathStr.split(".");
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) { cur[parts[i]] ??= {}; cur = cur[parts[i]]; }
    cur[parts[parts.length - 1]] = val;
  };
  globalThis.foundry = {
    data: { operators: { DataFieldOperator, ForcedDeletion, ForcedReplacement } },
    utils: { setProperty: setProp, getCacheBustURL: (p) => p }
  };
  globalThis.CONST = { VIDEO_FILE_EXTENSIONS: Object.freeze({ webm: "video/webm" }) };

  try {
    // 1. Pre-boot releasePackTopImages & unloadTextureByPath must not unload worldConfigId's sheet image
    const code = mainSrc.slice(mainSrc.indexOf("function sourceImgPath("), mainSrc.indexOf("function registerAtlasSlot("));
    const unloaded = [];
    const cacheMap = new Map([["rings/world.webp", {}]]);
    const sb = {
      booted: false,
      worldConfigId: "world",
      rebuildInProgress: false,
      pendingSheets: new Map(),
      variantJobs: new Map(),
      overlayRetryJobs: new Map(),
      stagedTextures: new Map(),
      inFlightUnloads: new Map(),
      failedTopImages: new Map(),
      FAILED_RETRY_MS: 60_000,
      resolvedTopImages: new Map([["rings/world.webp", { id: "ov" }]]),
      topImageCache: new Map([["rings/world.webp", Promise.resolve({ id: "ov" })]]),
      resolveSheetURL: (img) => img,
      sheetSources: new Map([
        ["world", { imgPath: "rings/world.webp", rects: [{ isTop: true, imageOverride: "rings/world.webp" }] }]
      ]),
      foundry: {
        canvas: { TextureLoader: { unpinSource() {} } },
        utils: { getCacheBustURL: (p) => p }
      },
      PIXI: {
        Assets: {
          cache: { has: (k) => cacheMap.has(k) },
          unload: (k) => { unloaded.push(k); cacheMap.delete(k); return Promise.resolve(); }
        }
      }
    };
    vm.runInNewContext(code, sb);
    sb.releasePackTopImages("world");
    sb.unloadTextureByPath("rings/world.webp");
    assert.equal(unloaded.length, 0, "world sheet image must not unload via releasePackTopImages/unloadTextureByPath before boot");
    assert.equal(sb.resolvedTopImages.has("rings/world.webp"), true);

    sb.booted = true;
    sb.releasePackTopImages("world");
    assert.deepEqual(unloaded, ["rings/world.webp"], "post-boot releasePackTopImages unloads world overlay image");
    assert.equal(sb.resolvedTopImages.size, 0);

    // 2. Earlier ForcedDeletion ancestor shadows trailing dotted ring.subject.texture
    const fd1 = { "ring.subject": new ForcedDeletion(), "ring.subject.texture": "hero.webm" };
    rewriteSubjectVideoInPayload(fd1, { isCreate: false });
    assert.equal(fd1.flags, undefined);
    assert.equal(fd1["flags.multiple-rings.subjectVideo"], undefined);

    const fd2 = { ring: new ForcedDeletion(), "ring.subject.texture": "hero.webm" };
    rewriteSubjectVideoInPayload(fd2, { isCreate: false });
    assert.equal(fd2.flags, undefined);

    const fd3 = { ring: { subject: new ForcedDeletion(), "subject.texture": "hero.webm" } };
    rewriteSubjectVideoInPayload(fd3, { isCreate: false });
    assert.equal(fd3.flags, undefined);

    const fd4 = { "==ring": new ForcedDeletion(), "==ring.subject.texture": "hero.webm" };
    rewriteSubjectVideoInPayload(fd4, { isCreate: false });
    assert.equal(fd4.flags, undefined);

    const fd5 = { "prototypeToken.ring": new ForcedDeletion(), "prototypeToken.ring.subject.texture": "hero.webm" };
    rewriteSubjectVideoInPayload(fd5, { prefix: "prototypeToken", isCreate: false });
    assert.equal(fd5["prototypeToken.flags.multiple-rings.subjectVideo"], undefined);

    const fd6 = { ring: { enabled: true }, "==ring.subject": new ForcedDeletion(), "==ring.subject.texture": "hero.webm" };
    rewriteSubjectVideoInPayload(fd6, { isCreate: false });
    assert.equal(fd6.flags, undefined);

    // Counter-case: earlier ForcedDeletion on ring.subject overwritten by middle plain `ring` does NOT shadow trailing video
    const fdCounter = { "ring.subject": new ForcedDeletion(), ring: { enabled: true }, "ring.subject.texture": "hero.webm" };
    rewriteSubjectVideoInPayload(fdCounter, { isCreate: false });
    assert.equal(fdCounter.ring.subject.texture, null);
    assert.equal(fdCounter.flags["multiple-rings"].subjectVideo, "hero.webm");
  } finally {
    globalThis.foundry = prevFoundry;
    globalThis.CONST = prevConst;
  }
});

test("Round 18 (behaviour): resolveSheetURL canonicalizes root-relative URLs, serialized DataFieldOperator handling, and leaf -=texture deletion with noHook", async () => {
  const prevFoundry = globalThis.foundry;
  const prevConst = globalThis.CONST;
  class DataFieldOperator {
    constructor(v) { this.value = v; }
    static get(v) { return v instanceof DataFieldOperator ? v.value : v; }
  }
  class ForcedDeletion extends DataFieldOperator {}
  class ForcedReplacement extends DataFieldOperator {
    static create(v) {
      return new Proxy(new ForcedReplacement(v), {
        ownKeys: (t) => (t.value && typeof t.value === "object" ? Reflect.ownKeys(t.value) : []),
        get: (t, p, r) => (Reflect.has(t, p) ? Reflect.get(t, p, r) : t.value?.[p]),
        set: (t, p, val) => { if (t.value && typeof t.value === "object") { t.value[p] = val; return true; } return false; },
        getOwnPropertyDescriptor: (t, p) => (t.value && typeof t.value === "object" ? Reflect.getOwnPropertyDescriptor(t.value, p) : undefined)
      });
    }
  }
  const setProp = (obj, pathStr, val) => {
    const parts = pathStr.split(".");
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) { cur[parts[i]] ??= {}; cur = cur[parts[i]]; }
    cur[parts[parts.length - 1]] = val;
  };
  globalThis.foundry = {
    data: { operators: { DataFieldOperator, ForcedDeletion, ForcedReplacement } },
    utils: { setProperty: setProp }
  };
  globalThis.CONST = { VIDEO_FILE_EXTENSIONS: Object.freeze({ webm: "video/webm" }) };

  try {
    // 1. resolveSheetURL canonicalizes root-relative `/...` paths identically to relative paths
    const resolveSrc = mainSrc.slice(
      mainSrc.indexOf("function resolveSheetURL("),
      mainSrc.indexOf("function sheetFrames(")
    );
    const sbUrl = {
      document: { baseURI: "http://localhost:30000/game" },
      location: { href: "http://localhost:30000/game" },
      URL
    };
    vm.runInNewContext(resolveSrc, sbUrl);
    const rootRel = sbUrl.resolveSheetURL("/modules/my-rings/atlas.webp", "modules/my-rings/rings.json");
    const rel = sbUrl.resolveSheetURL("atlas.webp", "modules/my-rings/rings.json");
    assert.equal(rootRel, "http://localhost:30000/modules/my-rings/atlas.webp");
    assert.equal(rootRel, rel, "root-relative and relative paths to the same asset must produce identical canonical URLs");

    // 2. Serialized `{ __$OPERATOR$__: "ForcedDeletion" | "ForcedReplacement" }` operators
    const serDel1 = { ring: { __$OPERATOR$__: "ForcedDeletion" }, "ring.subject.texture": "hero.webm" };
    rewriteSubjectVideoInPayload(serDel1, { isCreate: false });
    assert.equal(serDel1.flags, undefined, "serialized ForcedDeletion on ring must shadow trailing dotted video");
    assert.equal(serDel1["flags.multiple-rings.subjectVideo"], undefined);

    const serDel2 = { "ring.subject": { __$OPERATOR$__: "ForcedDeletion" }, "ring.subject.texture": "hero.webm" };
    rewriteSubjectVideoInPayload(serDel2, { isCreate: false });
    assert.equal(serDel2.flags, undefined);
    assert.equal(serDel2["flags.multiple-rings.subjectVideo"], undefined);

    const serDel3 = { ring: { subject: { __$OPERATOR$__: "ForcedDeletion" }, "subject.texture": "hero.webm" } };
    rewriteSubjectVideoInPayload(serDel3, { isCreate: false });
    assert.equal(serDel3.flags, undefined);

    const serRepLeaf = { ring: { subject: { texture: { __$OPERATOR$__: "ForcedReplacement", value: "hero.webm" } } } };
    rewriteSubjectVideoInPayload(serRepLeaf, { isCreate: false });
    assert.equal(serRepLeaf.ring.subject.texture, null);
    assert.equal(serRepLeaf.flags["multiple-rings"].subjectVideo, "hero.webm");

    const serRepParent = {
      ring: { __$OPERATOR$__: "ForcedReplacement", value: { subject: { texture: "static.png" } } },
      "ring.subject.texture": "hero.webm"
    };
    rewriteSubjectVideoInPayload(serRepParent, { isCreate: false });
    assert.equal(serRepParent.flags, undefined, "serialized non-Proxy ForcedReplacement discards trailing expando");

    // 3. Leaf legacy `ring.subject.-=texture: null` clears stored subjectVideo (covers noHook: true)
    const storedDoc = { _source: { flags: { "multiple-rings": { subjectVideo: "old.webm" } } } };
    const leafDel1 = { "ring.subject.-=texture": null };
    rewriteSubjectVideoInPayload(leafDel1, { doc: storedDoc, isCreate: false });
    assert.ok(leafDel1["flags.multiple-rings.subjectVideo"] instanceof ForcedDeletion);

    const leafDel2 = { "ring.subject.texture": "hero.webm", "ring.subject.-=texture": null };
    rewriteSubjectVideoInPayload(leafDel2, { doc: storedDoc, isCreate: false });
    assert.ok(leafDel2["flags.multiple-rings.subjectVideo"] instanceof ForcedDeletion);
  } finally {
    globalThis.foundry = prevFoundry;
    globalThis.CONST = prevConst;
  }
});

test("Round 19 (behaviour): serialized ForcedReplacement trailing-expando shadowing, preCreate serialized unwrap, updateActiveEffect/updateToken ForcedReplacement(system/ring), dnd5e per-change conditions, and narrow gallery toolbar CSS", async () => {
  const prevFoundry = globalThis.foundry;
  const prevConst = globalThis.CONST;
  const prevConfig = globalThis.CONFIG;
  class DataFieldOperator {
    constructor(v) { this.value = v; }
    static get(v) { return v instanceof DataFieldOperator ? v.value : v; }
  }
  class ForcedDeletion extends DataFieldOperator {}
  class ForcedReplacement extends DataFieldOperator {
    static create(v) {
      return new Proxy(new ForcedReplacement(v), {
        ownKeys: (t) => (t.value && typeof t.value === "object" ? Reflect.ownKeys(t.value) : []),
        get: (t, p, r) => (Reflect.has(t, p) ? Reflect.get(t, p, r) : t.value?.[p]),
        set: (t, p, val) => { if (t.value && typeof t.value === "object") { t.value[p] = val; return true; } return false; },
        getOwnPropertyDescriptor: (t, p) => (t.value && typeof t.value === "object" ? Reflect.getOwnPropertyDescriptor(t.value, p) : undefined)
      });
    }
  }
  const setProp = (obj, pathStr, val) => {
    const parts = pathStr.split(".");
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) { cur[parts[i]] ??= {}; cur = cur[parts[i]]; }
    cur[parts[parts.length - 1]] = val;
  };
  const hasProp = (obj, pathStr) => {
    let cur = obj;
    for (const part of pathStr.split(".")) {
      if (!cur || typeof cur !== "object" || !(part in cur)) return false;
      cur = cur[part];
    }
    return true;
  };
  globalThis.foundry = {
    data: { operators: { DataFieldOperator, ForcedDeletion, ForcedReplacement } },
    utils: { setProperty: setProp, hasProperty: hasProp }
  };
  globalThis.CONST = { VIDEO_FILE_EXTENSIONS: Object.freeze({ webm: "video/webm" }) };
  globalThis.CONFIG = { ActiveEffect: { changeTypes: { override: { skipConditions: false } } } };

  try {
    const {
      findPayloadPath,
      unwrapOperatorValue,
      resolveEffectOverride
    } = await import("../scripts/payload-rewrite.mjs");

    // 1. Serialized ForcedReplacement with discarded trailing dotted keys / expandos
    const sf1 = {
      ring: { __$OPERATOR$__: "ForcedReplacement", value: { subject: { texture: "hero.webm" } } },
      "ring.subject.-=texture": null
    };
    rewriteSubjectVideoInPayload(sf1, { isCreate: false });
    assert.equal(sf1.ring.value.subject.texture, null);
    assert.equal(sf1.flags["multiple-rings"].subjectVideo, "hero.webm");

    const sf2 = {
      ring: { __$OPERATOR$__: "ForcedReplacement", value: { subject: { texture: "hero.webm" } } },
      "ring.subject": { texture: "static.png" }
    };
    rewriteSubjectVideoInPayload(sf2, { isCreate: false });
    assert.equal(sf2.ring.value.subject.texture, null);
    assert.equal(sf2.flags["multiple-rings"].subjectVideo, "hero.webm");

    const sf3 = {
      "ring.subject": { __$OPERATOR$__: "ForcedReplacement", value: { texture: ForcedReplacement.create("hero.webm"), "-=texture": null } },
      "ring.subject.-=texture": null
    };
    const storedDoc = { _source: { flags: { "multiple-rings": { subjectVideo: "old.webm" } } } };
    rewriteSubjectVideoInPayload(sf3, { doc: storedDoc, isCreate: false });
    assert.ok(sf3.flags?.["multiple-rings"]?.subjectVideo instanceof ForcedDeletion, "inner -=texture must clear stored subjectVideo even with discarded outer expando");

    // 2. preCreateToken / preCreateActor unwrap serialized ForcedReplacement via unwrapOperatorValue
    const preSrc = mainSrc.slice(
      mainSrc.indexOf('Hooks.on("preCreateToken"'),
      mainSrc.indexOf("function installLibWrapperPatches(")
    );
    const preHandlers = {};
    const sbPre = {
      SUBJECT_VIDEO_FLAG_PATH: "flags.multiple-rings.subjectVideo",
      Hooks: { on: (n, fn) => { preHandlers[n] = fn; } },
      findPayloadPath,
      unwrapOperatorValue,
      hasVideoExtension,
      stripEmptyRingFlagOnCreate() {}
    };
    vm.runInNewContext(preSrc, sbPre);
    const tokPatches = [];
    preHandlers.preCreateToken(
      { _source: { ring: { subject: { texture: null } } }, updateSource: (p) => tokPatches.push(p) },
      { "ring.subject.texture": { __$OPERATOR$__: "ForcedReplacement", value: "tokens/hero.webm" } }
    );
    assert.equal(tokPatches.length, 1);
    assert.equal(tokPatches[0]["flags.multiple-rings.subjectVideo"], "tokens/hero.webm");

    // 3. updateActiveEffect triggers sync when changes.system is ForcedReplacement({}) or ForcedDeletion()
    const aeSrc = mainSrc.slice(
      mainSrc.indexOf('Hooks.on("updateActiveEffect"'),
      mainSrc.indexOf("// Item-transferred effects:")
    );
    const aeSyncs = [];
    const aeHandlers = {};
    const sbAE = {
      booted: true,
      foundry: globalThis.foundry,
      Hooks: { on: (n, fn) => { aeHandlers[n] = fn; } },
      effectActor: () => ({ id: "a1" }),
      isForcedReplacement: (v) => v instanceof ForcedReplacement,
      isForcedDeletion: (v) => v instanceof ForcedDeletion,
      effectTouchesSubjectVideo: () => false,
      effectTouchesRing: () => false,
      actorOrDependentsHasEffect: () => false,
      scheduleActorEffectSync: (actor, opts) => aeSyncs.push({ actor, opts })
    };
    vm.runInNewContext(aeSrc, sbAE);
    aeHandlers.updateActiveEffect({ system: { changes: [] } }, { system: ForcedReplacement.create({}) });
    aeHandlers.updateActiveEffect({ system: { changes: [] } }, { system: new ForcedDeletion() });
    assert.equal(aeSyncs.length, 2);
    assert.equal(aeSyncs[0].opts.ringReason, "effect updated");
    assert.equal(aeSyncs[0].opts.syncVideo, true);
    assert.equal(aeSyncs[1].opts.ringReason, "effect updated");

    // 4. resolveEffectOverride respects dnd5e 6.x per-change conditions
    let bloodied = false;
    const condActor = {
      getRollData: () => ({ bloodied }),
      appliedEffects: [{
        active: true,
        getReplacementData: (base) => base,
        system: {
          changes: [{
            key: "flags.multiple-rings.ringAppearance",
            type: "override",
            value: "coreBronze",
            priority: 50,
            conditions: { check: (d) => Boolean(d.bloodied) }
          }]
        }
      }]
    };
    assert.equal(resolveEffectOverride(condActor, k => k === "flags.multiple-rings.ringAppearance"), undefined, "false per-change condition must skip override");
    bloodied = true;
    assert.equal(resolveEffectOverride(condActor, k => k === "flags.multiple-rings.ringAppearance"), "coreBronze", "true per-change condition must apply override");

    // 5. updateToken handles ForcedReplacement({}) / ForcedDeletion on changed.ring
    assert.match(mainSrc, /const ringToggled = foundry\.utils\.hasProperty\(changed, "ring\.enabled"\)\s*\|\| isForcedReplacement\(changed\?\.ring\)\s*\|\| isForcedDeletion\(changed\?\.ring\);/);

    // 6. Gallery source select avoids toolbar overflow near 200px window min-width
    const galleryCss = fs.readFileSync(path.join(__dirname, "../styles/ring-gallery/_gallery.css"), "utf8");
    assert.match(galleryCss, /\.mrings-gallery__source-select\s*\{[^}]*width:\s*auto;[^}]*min-width:\s*0;[^}]*max-width:\s*min\(170px,\s*45%\);[^}]*flex:\s*0 1 auto;/s);
  } finally {
    globalThis.foundry = prevFoundry;
    globalThis.CONST = prevConst;
    globalThis.CONFIG = prevConfig;
  }
});

test("Round 20 (behaviour): non-Proxy new ForcedReplacement expando shadowing, updateActor state-driven conditional effects, and updateToken redraw on ring ForcedReplacement/ForcedDeletion", async () => {
  const prevFoundry = globalThis.foundry;
  const prevConst = globalThis.CONST;
  const OPERATOR_VALUE = Symbol("DataFieldOperatorValue");
  class DataFieldOperator {
    constructor(v) { this[OPERATOR_VALUE] = v; }
    static get(v) { return v instanceof DataFieldOperator ? v[OPERATOR_VALUE] : v; }
  }
  class ForcedDeletion extends DataFieldOperator {}
  class ForcedReplacement extends DataFieldOperator {
    static create(v) {
      return new Proxy(new ForcedReplacement(v), {
        ownKeys: (t) => (t[OPERATOR_VALUE] && typeof t[OPERATOR_VALUE] === "object" ? Reflect.ownKeys(t[OPERATOR_VALUE]) : []),
        get: (t, p, r) => (Reflect.has(t, p) ? Reflect.get(t, p, r) : t[OPERATOR_VALUE]?.[p]),
        set: (t, p, val) => { if (t[OPERATOR_VALUE] && typeof t[OPERATOR_VALUE] === "object") { t[OPERATOR_VALUE][p] = val; return true; } return false; },
        getOwnPropertyDescriptor: (t, p) => (t[OPERATOR_VALUE] && typeof t[OPERATOR_VALUE] === "object" ? Reflect.getOwnPropertyDescriptor(t[OPERATOR_VALUE], p) : undefined)
      });
    }
  }
  const setProp = (obj, pathStr, val) => {
    const parts = pathStr.split(".");
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) { cur[parts[i]] ??= {}; cur = cur[parts[i]]; }
    cur[parts[parts.length - 1]] = val;
  };
  const hasProp = (obj, pathStr) => {
    let cur = obj;
    for (const part of pathStr.split(".")) {
      if (!cur || typeof cur !== "object" || !(part in cur)) return false;
      cur = cur[part];
    }
    return true;
  };
  globalThis.foundry = {
    data: { operators: { OPERATOR_VALUE, DataFieldOperator, ForcedDeletion, ForcedReplacement } },
    utils: { setProperty: setProp, hasProperty: hasProp }
  };
  globalThis.CONST = { VIDEO_FILE_EXTENSIONS: Object.freeze({ webm: "video/webm" }) };

  try {
    // 1. Non-Proxy `new ForcedReplacement(v)` discards trailing dotted expandos (must not merge them into [OPERATOR_VALUE])
    const np1 = { ring: new ForcedReplacement({ subject: { texture: "hero.webm" } }), "ring.subject.texture": "static.png" };
    rewriteSubjectVideoInPayload(np1, { isCreate: false });
    assert.equal(DataFieldOperator.get(np1.ring).subject.texture, null, "non-Proxy ForcedReplacement inner video must be nulled");
    assert.equal(np1.flags["multiple-rings"].subjectVideo, "hero.webm");

    const storedDoc = { _source: { flags: { "multiple-rings": { subjectVideo: "old.webm" } } } };
    const np2 = { ring: new ForcedReplacement({ subject: { texture: "static.png" } }), "ring.subject.texture": "hero.webm" };
    rewriteSubjectVideoInPayload(np2, { doc: storedDoc, isCreate: false });
    assert.equal(DataFieldOperator.get(np2.ring).subject.texture, "static.png", "trailing dotted video expando must not overwrite non-Proxy static texture");
    assert.ok(np2.flags["multiple-rings"].subjectVideo instanceof ForcedDeletion);

    const np3 = { "ring.subject": new ForcedReplacement({ texture: "hero.webm" }), "ring.subject.-=texture": null };
    rewriteSubjectVideoInPayload(np3, { isCreate: false });
    assert.equal(DataFieldOperator.get(np3["ring.subject"]).texture, null);
    assert.equal(np3.flags["multiple-rings"].subjectVideo, "hero.webm");

    const np4 = { prototypeToken: new ForcedReplacement({ ring: { subject: { texture: "hero.webm" } } }), "prototypeToken.ring.subject.texture": "static.png" };
    rewriteSubjectVideoInPayload(np4, { prefix: "prototypeToken", isCreate: false });
    assert.equal(DataFieldOperator.get(np4.prototypeToken).ring.subject.texture, null);
    assert.equal(DataFieldOperator.get(np4.prototypeToken).flags["multiple-rings"].subjectVideo, "hero.webm");

    // Live Proxy ForcedReplacement.create(v) MUST still merge trailing dotted keys
    const pr1 = { prototypeToken: ForcedReplacement.create({ ring: { subject: { texture: "static.png" } } }), "prototypeToken.ring.subject.texture": "hero.webm" };
    rewriteSubjectVideoInPayload(pr1, { prefix: "prototypeToken", isCreate: false });
    assert.equal(DataFieldOperator.get(pr1.prototypeToken).ring.subject.texture, null);
    assert.equal(DataFieldOperator.get(pr1.prototypeToken).flags["multiple-rings"].subjectVideo, "hero.webm");

    // 2. updateActor syncs conditional ring/video effects when Actor state (e.g. HP) changes
    const uaSrc = mainSrc.slice(mainSrc.indexOf('Hooks.on("updateActor"'), mainSrc.indexOf('Hooks.on("deleteActor"'));
    const syncs = [];
    const uaHandlers = {};
    const sbUA = {
      booted: true,
      Hooks: { on: (n, fn) => { uaHandlers[n] = fn; } },
      isForcedReplacement: (v) => v instanceof ForcedReplacement,
      isForcedDeletion: (v) => v instanceof ForcedDeletion,
      syncPrototypeConfigWindows() {},
      diffTouchesModuleFlag: () => false,
      refreshActorTokens() {},
      effectTouchesRing: () => false,
      effectTouchesSubjectVideo: () => false,
      actorOrDependentsHasEffect: (a, pred) => (pred === sbUA.effectTouchesRing ? Boolean(a.hasRingFx) : Boolean(a.hasVideoFx)),
      scheduleActorEffectSync: (actor, opts) => syncs.push({ actor, opts })
    };
    vm.runInNewContext(uaSrc, sbUA);
    const condActor = { id: "aCond", hasRingFx: true, hasVideoFx: true };
    const plainActor = { id: "aPlain", hasRingFx: false, hasVideoFx: false };
    uaHandlers.updateActor(plainActor, { _id: "aPlain", system: { attributes: { hp: { value: 5 } } } });
    assert.equal(syncs.length, 0, "actor without ring/video effects must not trigger sync on HP update");
    uaHandlers.updateActor(condActor, { _id: "aCond", system: { attributes: { hp: { value: 5 } } } });
    assert.equal(syncs.length, 1);
    assert.equal(syncs[0].actor, condActor);
    assert.equal(syncs[0].opts.ringReason, "actor state updated");
    assert.equal(syncs[0].opts.syncVideo, true);

    // 3. updateToken forces redraw when ForcedReplacement({}) / ForcedDeletion flips ring.enabled true -> false
    const utSrc = mainSrc.slice(mainSrc.indexOf('Hooks.on("updateToken"'), mainSrc.indexOf('Hooks.on("updateActor"'));
    const redrawFlags = [];
    const utHandlers = {};
    const fakeScene = { id: "s1" };
    const tokPlaceable = {
      hasDynamicRing: true,
      renderFlags: { set: (f) => redrawFlags.push(f) }
    };
    const sbUT = {
      booted: true,
      foundry: globalThis.foundry,
      game: { user: { isGM: true } },
      canvas: { scene: fakeScene, tokens: { get: () => tokPlaceable } },
      Hooks: { on: (n, fn) => { utHandlers[n] = fn; } },
      diffTouchesModuleFlag: () => false,
      isForcedReplacement: (v) => v instanceof ForcedReplacement,
      isForcedDeletion: (v) => v instanceof ForcedDeletion,
      syncSubjectVideoOnTokenUpdate() {},
      syncConfigPreviewSubjectVideos() {},
      scheduleEviction() {},
      scheduleTokenRefresh() {}
    };
    vm.runInNewContext(utSrc, sbUT);
    utHandlers.updateToken({ id: "t1", parent: fakeScene, ring: { enabled: false } }, { ring: ForcedReplacement.create({}) }, {});
    assert.equal(redrawFlags.length, 1);
    assert.equal(redrawFlags[0].redraw, true);
  } finally {
    globalThis.foundry = prevFoundry;
    globalThis.CONST = prevConst;
  }
});

test("Round 21 (behaviour): unrelated status/item hooks sync conditional effects, baseActor updates scan unlinked ActorDeltas without materializing lazy deltas, and failed imageOverride overlays blit within TTL & recover in retryFailed", async () => {
  const prevFoundry = globalThis.foundry;
  globalThis.foundry = {
    utils: {
      hasProperty: (obj, pathStr) => {
        let cur = obj;
        for (const p of pathStr.split(".")) {
          if (!cur || typeof cur !== "object" || !(p in cur)) return false;
          cur = cur[p];
        }
        return true;
      }
    }
  };

  try {
    // 1 & 2. containerHasMatchingEffect + actorOrDependentsHasEffect + *ActiveEffect / *Item / updateActor hooks
    const helperSrc = mainSrc.slice(
      mainSrc.indexOf("function isRingEffectKey("),
      mainSrc.indexOf("function effectRingOverride(")
    );
    const depSrc = mainSrc.slice(
      mainSrc.indexOf("function actorHasAnyRingEffect("),
      mainSrc.indexOf("/** Check every placed token")
    );
    const uaSrc = mainSrc.slice(
      mainSrc.indexOf('Hooks.on("updateActor"'),
      mainSrc.indexOf('Hooks.on("deleteActor"')
    );
    const fxHooksSrc = mainSrc.slice(
      mainSrc.indexOf('for (const hook of ["createActiveEffect"'),
      mainSrc.indexOf("// ActorDelta#restore()")
    );

    const hooks = {};
    const syncCalls = [];
    const ringEff = { system: { changes: [{ key: "flags.multiple-rings.ringAppearance", type: "override", value: "coreBronze" }] } };
    const vidEff = { system: { changes: [{ key: "token.flags.multiple-rings.subjectVideo", type: "override", value: "fx.webm" }] } };
    const plainEff = { system: { changes: [{ key: "system.attributes.ac.bonus", type: "add", value: "2" }] } };

    // Lazy unlinked token with ring effect only in _source.delta: accessing `doc.delta` must throw!
    let lazyDeltaAccessed = false;
    const lazyDoc = {
      id: "tokLazy",
      actorId: "goblinBase",
      actorLink: false,
      isLazyDelta: true,
      _source: { delta: { effects: [ringEff], items: [] } },
      get delta() { lazyDeltaAccessed = true; throw new Error("lazy delta must not be materialized"); }
    };
    // Materialized unlinked token with video effect on syntheticActor
    const matDoc = {
      id: "tokMat",
      actorId: "orcBase",
      actorLink: false,
      isLazyDelta: false,
      delta: { syntheticActor: { effects: [vidEff], items: [] } }
    };
    const sceneTokens = [{ document: lazyDoc }, { document: matDoc }];

    const sb = {
      FLAG_PATH: "flags.multiple-rings.ringAppearance",
      TOKEN_FLAG_PATH: "token.flags.multiple-rings.ringAppearance",
      SUBJECT_VIDEO_FLAG_PATH: "flags.multiple-rings.subjectVideo",
      TOKEN_SUBJECT_VIDEO_FLAG_PATH: "token.flags.multiple-rings.subjectVideo",
      booted: true,
      foundry: globalThis.foundry,
      Hooks: { on: (n, fn) => { hooks[n] = fn; } },
      containerHasMatchingEffect,
      effectChanges: (e) => (Array.isArray(e?.system?.changes) ? e.system.changes : []),
      tokensOfActor: (a) => sceneTokens.filter(t => t.document.actorId === a.id),
      tokenDocOf: (t) => t.document,
      effectActor: (e) => e.parent ?? null,
      isForcedReplacement: () => false,
      isForcedDeletion: () => false,
      syncPrototypeConfigWindows() {},
      diffTouchesModuleFlag: () => false,
      refreshActorTokens() {},
      scheduleActorEffectSync: (actor, opts) => {
        if (!actor || (!opts?.ringReason && !opts?.syncVideo)) return;
        syncCalls.push({ actor, opts });
      }
    };
    vm.runInNewContext(`${helperSrc}\n${depSrc}\n${uaSrc}\n${fxHooksSrc}`, sb);

    const goblinBase = { id: "goblinBase", documentName: "Actor", isToken: false, effects: [], items: [] };
    const orcBase = { id: "orcBase", documentName: "Actor", isToken: false, effects: [], items: [] };
    const heroActor = { id: "hero", documentName: "Actor", isToken: false, effects: [ringEff, vidEff], items: [] };
    const plainActor = { id: "plain", documentName: "Actor", isToken: false, effects: [], items: [] };

    // Base actor update syncs lazy unlinked token without materializing its delta
    hooks.updateActor(goblinBase, { _id: "goblinBase", system: { abilities: { str: { value: 20 } } } });
    assert.equal(lazyDeltaAccessed, false, "lazy ActorDelta must NOT be materialized during baseActor scan");
    assert.equal(syncCalls.length, 1);
    assert.equal(syncCalls[0].actor, goblinBase);
    assert.equal(syncCalls[0].opts.ringReason, "actor state updated");
    assert.equal(syncCalls[0].opts.syncVideo, false);

    // Base actor status effect (e.g. antimagic) syncs materialized unlinked token's video delta
    hooks.createActiveEffect({ ...plainEff, parent: orcBase });
    assert.equal(syncCalls.length, 2);
    assert.equal(syncCalls[1].actor, orcBase);
    assert.equal(syncCalls[1].opts.ringReason, null);
    assert.equal(syncCalls[1].opts.syncVideo, true);

    // Unrelated status (e.g. async bloodied) on hero syncs both conditional ring & video effects
    hooks.createActiveEffect({ ...plainEff, parent: heroActor });
    assert.equal(syncCalls.length, 3);
    assert.equal(syncCalls[2].opts.ringReason, "effect added");
    assert.equal(syncCalls[2].opts.syncVideo, true);

    // Unrelated item equip/toggle on hero syncs conditional ring & video effects
    hooks.updateItem({ parent: heroActor, effects: [] }, { system: { equipped: true } });
    assert.equal(syncCalls.length, 4);
    assert.equal(syncCalls[3].opts.ringReason, "item updated");
    assert.equal(syncCalls[3].opts.syncVideo, true);

    // Plain actor with no ring/video effects on self or dependents must NOT trigger sync
    hooks.createActiveEffect({ ...plainEff, parent: plainActor });
    hooks.updateItem({ parent: plainActor, effects: [] }, { system: { equipped: true } });
    assert.equal(syncCalls.length, 4, "unrelated effect/item on plain actor must not trigger sync");

    // 3. blitPackFromRetired (TTL skip vs expired/cleared) + retryFailed (materialized pack missing imageOverride overlay)
    const isTopFailedSrc = mainSrc.slice(
      mainSrc.indexOf("function isTopImageFailed("),
      mainSrc.indexOf("/** Overlay art stored in standalone files")
    );
    const bakeBlitSrc = mainSrc.slice(
      mainSrc.indexOf("function bakePlannedRects("),
      mainSrc.indexOf("/** Build the deterministic ring-cache key")
    );
    const retrySrc = mainSrc.slice(
      mainSrc.indexOf("/** Standalone overlay rects"),
      mainSrc.indexOf("function resolvePackSource(")
    );

    const drawCalls = [];
    const topDrawCalls = [];
    const releasedTop = [];
    const releasedSource = [];
    const evictedReasons = [];
    const refreshedWearers = [];
    let liveUpdates = 0;
    let overlayTexAvailable = false;
    let hasWearers = true;
    const ovUrl = "rings/packP-top.webp";
    const rectMain = { key: "packP:med-ring", variant: "packP:med-ring", isTop: false, data: { frame: { x: 0, y: 0, w: 64, h: 64 } } };
    const rectTop = { key: "packP:med-ring-top", variant: "packP:med-ring", isTop: true, imageOverride: ovUrl, data: { frame: { x: 0, y: 0, w: 64, h: 64 } } };

    const sbAtlas = {
      MODULE_ID: "multiple-rings",
      FAILED_RETRY_MS: 30000,
      booted: true,
      worldConfigId: "world",
      capacityWarned: false,
      rebuildInProgress: false,
      rebuildPromise: Promise.resolve(),
      atlasW: 512,
      atlasH: 512,
      pack: { x: 0, y: 0, rowH: 0 },
      atlasCtx: { drawImage: (...a) => drawCalls.push(a) },
      topAtlasCanvas: { height: 256 },
      topAtlasCtx: { drawImage: (...a) => topDrawCalls.push(a) },
      sheetSources: new Map([["packP", { rects: [rectMain, rectTop] }]]),
      sheetSlots: new Map([["packP", [{ key: "packP:med-ring", x: 0, y: 0, w: 64, h: 64 }]]]),
      pendingSlots: new Map(),
      bakedTopVariants: new Set(),
      pendingTopVariants: new Set(),
      materialized: new Set(["packP"]),
      failedSheets: new Map(),
      failedTopImages: new Map([[ovUrl, Date.now()]]),
      pendingSheets: new Map(),
      variantJobs: new Map(),
      overlayRetryJobs: new Map(),
      stagedTextures: new Map([["packP", { id: "staleTex" }]]),
      appliedScaleCaps: new Map(),
      retiredAtlas: {
        canvas: { id: "oldAtlas" },
        topCanvas: { id: "oldTop", height: 256 },
        bakedTopVariants: new Set(),
        slots: new Map([["packP", [{ key: "packP:med-ring", x: 0, y: 0, w: 64, h: 64 }]]])
      },
      packScale: () => 1,
      packScaleCap: () => 1,
      mainRects: (rs) => rs.filter(r => !r.isTop),
      scaledFrameSize: (fr) => ({ w: fr.w, h: fr.h }),
      shelfPlace: (st, w, h) => { const pos = { x: st.x, y: st.y }; st.x += w; st.rowH = Math.max(st.rowH, h); return pos; },
      registerAtlasSlot() {},
      recordPackSlots() {},
      warnCapacityOnce() {},
      ensureTopImages: async () => {},
      topImageTexture: (u) => (overlayTexAvailable && u === ovUrl ? { baseTexture: { resource: { source: { id: "ovImg" } } } } : null),
      updateLiveAtlasTextures: () => { liveUpdates++; },
      refreshPackWearers: (id) => refreshedWearers.push(id),
      releasePackTopImages: (id) => releasedTop.push(id),
      releaseSourceTexture: (id) => releasedSource.push(id),
      packHasWearers: () => hasWearers,
      hasUnusedVariants: () => false,
      scheduleEviction: (r) => evictedReasons.push(r),
      materializeSheet: async () => true,
      ringWearers: () => [],
      effectivePackOf: () => "packP",
      redrawToken() {},
      console: { log() {}, warn() {}, table() {} }
    };
    vm.runInNewContext(`${isTopFailedSrc}\n${bakeBlitSrc}\n${retrySrc}`, sbAtlas);

    // Within TTL, blitPackFromRetired succeeds without forcing full-sheet re-decode
    assert.equal(sbAtlas.blitPackFromRetired("packP", [rectMain, rectTop], { defer: true }), true,
      "blitPackFromRetired must succeed while missing imageOverride is within failure TTL");
    assert.equal(drawCalls.length, 1);
    assert.equal(topDrawCalls.length, 0);

    // After TTL expires, blitPackFromRetired refuses so rebuildAtlas can retry the overlay
    sbAtlas.failedTopImages.set(ovUrl, Date.now() - 60000);
    assert.equal(sbAtlas.blitPackFromRetired("packP", [rectMain, rectTop], { defer: true }), false,
      "blitPackFromRetired must refuse once imageOverride failure TTL expires");

    // retryFailed() retries materialized pack's missing overlay and bakes it directly into topAtlasCtx
    sbAtlas.failedTopImages.set(ovUrl, Date.now());
    overlayTexAvailable = true;
    const retryRes = await sbAtlas.retryFailed({ quiet: true });
    assert.deepEqual({ ...retryRes }, { packP: true });
    assert.equal(sbAtlas.bakedTopVariants.has("packP:med-ring"), true, "retryFailed must populate bakedTopVariants");
    assert.equal(topDrawCalls.length, 1, "retryFailed must draw recovered overlay into topAtlasCtx");
    assert.equal(liveUpdates, 1, "retryFailed must upload updated topAtlas to GPU");
    assert.deepEqual(refreshedWearers, ["packP"]);
    assert.deepEqual(releasedTop, ["packP"]);
    assert.deepEqual(releasedSource, ["packP"], "retryPackOverlays finally must also release source texture");
    assert.equal(sbAtlas.stagedTextures.size, 0, "retryPackOverlays finally must clear stagedTextures");
    assert.equal(sbAtlas.variantJobs.size, 0, "variantJobs must remain untouched by overlay retry");
    assert.equal(sbAtlas.overlayRetryJobs.size, 0, "overlayRetryJobs must be cleaned in finally");
    assert.equal(evictedReasons.length, 0);

    // Wearer leaves during overlay retry -> scheduleEviction must fire in finally
    sbAtlas.bakedTopVariants.clear();
    hasWearers = false;
    await sbAtlas.retryPackOverlays("packP");
    assert.equal(evictedReasons.length, 1, "overlay retry finishing with no wearers must schedule eviction");
  } finally {
    globalThis.foundry = prevFoundry;
  }
});

test("Round 22 (behaviour): overlayRetryJobs isolation, IDB knownCachedKeys miss cleanup, actorOf lazy-delta state overrides, multi-level scene.tokens scan, non-mutating DataModel/toObject() payloads, and Map/Set/indexed/flat Scene.tokens", async () => {
  const prevFoundry = globalThis.foundry;
  const prevConst = globalThis.CONST;
  const prevGame = globalThis.game;
  const OPERATOR_VALUE = Symbol("DataFieldOperatorValue");
  class DataFieldOperator {
    constructor(v) { this[OPERATOR_VALUE] = v; }
    static get(v) { return v instanceof DataFieldOperator ? v[OPERATOR_VALUE] : v; }
  }
  class ForcedDeletion extends DataFieldOperator {}
  class ForcedReplacement extends DataFieldOperator {
    static create(v) {
      return new Proxy(new ForcedReplacement(v), {
        ownKeys: (t) => (t[OPERATOR_VALUE] && typeof t[OPERATOR_VALUE] === "object" ? Reflect.ownKeys(t[OPERATOR_VALUE]) : []),
        get: (t, p, r) => (Reflect.has(t, p) ? Reflect.get(t, p, r) : t[OPERATOR_VALUE]?.[p]),
        set: (t, p, val) => { if (t[OPERATOR_VALUE] && typeof t[OPERATOR_VALUE] === "object") { t[OPERATOR_VALUE][p] = val; return true; } return false; },
        getOwnPropertyDescriptor: (t, p) => (t[OPERATOR_VALUE] && typeof t[OPERATOR_VALUE] === "object" ? Reflect.getOwnPropertyDescriptor(t[OPERATOR_VALUE], p) : undefined)
      });
    }
  }
  const setProp = (obj, pathStr, val) => {
    const parts = pathStr.split(".");
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) { cur[parts[i]] ??= {}; cur = cur[parts[i]]; }
    cur[parts[parts.length - 1]] = val;
  };
  globalThis.foundry = {
    data: { operators: { OPERATOR_VALUE, DataFieldOperator, ForcedDeletion, ForcedReplacement } },
    utils: { setProperty: setProp, hasProperty: () => false }
  };
  globalThis.CONST = { VIDEO_FILE_EXTENSIONS: Object.freeze({ webm: "video/webm", mp4: "video/mp4" }) };
  globalThis.game = { actors: new Map(), scenes: new Map(), packs: new Map() };

  try {
    // 1. retryPackOverlays uses overlayRetryJobs so concurrent ensureVariantsFor is never hijacked
    assert.match(mainSrc, /const overlayRetryJobs = new Map\(\);/);
    assert.match(mainSrc, /overlayRetryJobs\.set\(cfgId, job\);/);
    const retrySection = mainSrc.slice(mainSrc.indexOf("async function retryPackOverlays("), mainSrc.indexOf("async function retryFailed("));
    assert.doesNotMatch(retrySection, /variantJobs\.set\(/, "retryPackOverlays must not write into variantJobs");

    // 2. ring-cache clears stale knownCachedKeys on IDB miss (when not in pendingSaves)
    const cacheSrc = fs.readFileSync(path.join(__dirname, "../scripts/ring-cache.mjs"), "utf8");
    const deleteMatches = cacheSrc.match(/if \(!pendingSaves\.has\(cacheKey\)\) knownCachedKeys\.delete\(cacheKey\);/g) ?? [];
    assert.equal(deleteMatches.length, 4, "both prefetchVariantStrip and takeCachedVariantStrip must clear stale knownCachedKeys on miss and decode failure");

    // 3. actorOf materializes lazy delta ONLY when delta overrides state AND baseActor has a ring/video effect
    const ringEff = { system: { changes: [{ key: "flags.multiple-rings.ringAppearance", type: "override", value: "bloodRing" }] } };
    const baseWithFx = { id: "g1", effects: [ringEff], items: [] };
    const baseNoFx = { id: "g2", effects: [], items: [] };
    const synth1 = { id: "g1", isSynthetic: true };
    let accessedNoFx = false;
    const lazyNoFxDoc = {
      documentName: "Token", actorLink: false, isLazyDelta: true,
      baseActor: baseNoFx,
      _source: { delta: { system: { attributes: { hp: { value: 5 } } }, effects: [], items: [] } },
      get actor() { accessedNoFx = true; return synth1; }
    };
    assert.equal(actorOf(lazyNoFxDoc), baseNoFx, "lazy delta with state overrides must stay lazy when baseActor has no ring/video effects");
    assert.equal(accessedNoFx, false);

    let accessedWithFx = false;
    const lazyWithFxDoc = {
      documentName: "Token", actorLink: false, isLazyDelta: true,
      baseActor: baseWithFx,
      _source: { delta: { system: { attributes: { hp: { value: 5 } } }, effects: [], items: [] } },
      get actor() { accessedWithFx = true; return synth1; }
    };
    assert.equal(actorOf(lazyWithFxDoc), synth1, "lazy delta with state overrides must resolve syntheticActor when baseActor carries a ring/video effect");
    assert.equal(accessedWithFx, true);

    let accessedEmptyDelta = false;
    const lazyEmptyDoc = {
      documentName: "Token", actorLink: false, isLazyDelta: true,
      baseActor: baseWithFx,
      _source: { delta: { _id: "d1", name: null, system: {}, flags: {}, effects: [], items: [] } },
      get actor() { accessedEmptyDelta = true; return synth1; }
    };
    assert.equal(actorOf(lazyEmptyDoc), baseWithFx, "empty lazy delta stays lazy even when baseActor has a ring/video effect");
    assert.equal(accessedEmptyDelta, false);

    // 4. actorOrDependentsHasEffect scans canvas.scene.tokens across non-viewed multi-level tokens
    const depSrc = mainSrc.slice(
      mainSrc.indexOf("function actorHasAnyRingEffect("),
      mainSrc.indexOf("/** Check every placed token")
    );
    const level2Doc = {
      id: "tokL2", actorId: "gobL2", actorLink: false, isLazyDelta: false,
      delta: { syntheticActor: { effects: [ringEff], items: [] } }
    };
    const sbDep = {
      canvas: { scene: { tokens: [level2Doc] } },
      containerHasMatchingEffect,
      effectTouchesRing: (e) => (e?.system?.changes ?? []).some(c => c.key === "flags.multiple-rings.ringAppearance"),
      effectTouchesSubjectVideo: () => false,
      tokensOfActor: () => [], // Level 1 viewed placeables has NO tokens of gobL2
      tokenDocOf: (t) => t
    };
    vm.runInNewContext(depSrc, sbDep);
    assert.equal(
      sbDep.actorOrDependentsHasEffect({ id: "gobL2", isToken: false, effects: [], items: [] }, sbDep.effectTouchesRing),
      true,
      "unlinked token on non-viewed level must still be detected via canvas.scene.tokens"
    );

    // 5. DataModel / toObject() instances are never mutated in place and derived AE textures never leak
    class FakeTokenDoc {
      constructor(source, derivedTex) {
        this._source = structuredClone(source);
        this.ring = { enabled: true, subject: { texture: derivedTex } };
        this.flags = {};
      }
      toObject() { return structuredClone(this._source); }
    }
    const liveWithDerivedAE = new FakeTokenDoc(
      { _id: "tLive", ring: { enabled: true, subject: { texture: null } }, flags: {} },
      "ae-only.webm"
    );
    // 5a. actor.update({ prototypeToken: liveTokenDoc })
    const actorUpd = { _id: "a1", prototypeToken: liveWithDerivedAE };
    rewriteSubjectVideoInPayload(actorUpd, { prefix: "prototypeToken", isCreate: false });
    assert.equal(liveWithDerivedAE.ring.subject.texture, "ae-only.webm", "live TokenDocument derived texture must not be mutated");
    assert.deepEqual(liveWithDerivedAE.flags, {}, "live TokenDocument flags must not receive leaked AE video");
    assert.equal(actorUpd.prototypeToken.flags?.["multiple-rings"]?.subjectVideo, undefined, "derived AE video must not leak into prototypeToken payload");

    // 5b. toObject() wrapper holding a real video in _source IS rewritten on a fresh clone
    const liveWithSourceVid = new FakeTokenDoc(
      { _id: "tSrc", ring: { enabled: true, subject: { texture: "hero.webm" } }, flags: {} },
      "hero.webm"
    );
    const createOp = { data: [liveWithSourceVid] };
    rewriteSubjectVideoOperation({ documentName: "Token" }, createOp, "data");
    assert.equal(liveWithSourceVid._source.ring.subject.texture, "hero.webm", "original DataModel _source must stay untouched");
    assert.equal(liveWithSourceVid.ring.subject.texture, "hero.webm", "original DataModel derived field must stay untouched");
    assert.equal(createOp.data[0].ring.subject.texture, null, "cloned create payload must null video texture");
    assert.equal(createOp.data[0].flags["multiple-rings"].subjectVideo, "hero.webm", "cloned create payload must carry subjectVideo flag");

    // 6. Scene.tokens as Map, Set, integer-keyed plain object, and flat tokens.0.* are all rewritten
    const scMap = { name: "S1", tokens: new Map([["t1", { name: "G", ring: { enabled: true, subject: { texture: "m.webm" } } }]]) };
    rewriteSubjectVideoOperation({ documentName: "Scene" }, { data: [scMap] }, "data");
    assert.ok(Array.isArray(scMap.tokens) && scMap.tokens.length === 1);
    assert.equal(scMap.tokens[0]._id, "t1");
    assert.equal(scMap.tokens[0].ring.subject.texture, null);
    assert.equal(scMap.tokens[0].flags["multiple-rings"].subjectVideo, "m.webm");

    const scSet = { name: "S2", tokens: new Set([{ name: "O", ring: { enabled: true, subject: { texture: "s.mp4" } } }]) };
    rewriteSubjectVideoOperation({ documentName: "Scene" }, { data: [scSet] }, "data");
    assert.ok(Array.isArray(scSet.tokens) && scSet.tokens[0].ring.subject.texture === null);
    assert.equal(scSet.tokens[0].flags["multiple-rings"].subjectVideo, "s.mp4");

    const scObj = { name: "S3", tokens: { 0: { name: "D", ring: { enabled: true, subject: { texture: "o.webm" } } } } };
    rewriteSubjectVideoOperation({ documentName: "Scene" }, { data: [scObj] }, "data");
    assert.ok(Array.isArray(scObj.tokens) && scObj.tokens[0].ring.subject.texture === null);
    assert.equal(scObj.tokens[0].flags["multiple-rings"].subjectVideo, "o.webm");

    const scFlat = { name: "S4", "tokens.0.ring.subject.texture": "flat.webm" };
    rewriteSubjectVideoOperation({ documentName: "Scene" }, { data: [scFlat] }, "data");
    assert.ok(Array.isArray(scFlat.tokens) && scFlat.tokens[0].ring.subject.texture === null);
    assert.equal(scFlat.tokens[0].flags["multiple-rings"].subjectVideo, "flat.webm");

    // 7. README documents phase-before-priority ordering for Active Effects
    const readmeSrc = fs.readFileSync(path.join(__dirname, "../README.md"), "utf8");
    assert.match(readmeSrc, /Higher phase wins first \(with DAE installed/);
  } finally {
    globalThis.foundry = prevFoundry;
    globalThis.CONST = prevConst;
    globalThis.game = prevGame;
  }
});

test("Round 23 (behaviour): Scene.tokens Array+flat merge, DataModel pre-merge materialization, root plain-object toObject() preservation, ObjectField flags toObject() wrapper, corrupt IDB deletion, and no dead actorHasAnySubjectVideoEffect", async () => {
  const prevFoundry = globalThis.foundry;
  const prevConst = globalThis.CONST;
  const prevGame = globalThis.game;
  const OPERATOR_VALUE = Symbol("DataFieldOperatorValue");
  class DataFieldOperator {
    constructor(v) { this[OPERATOR_VALUE] = v; }
    static get(v) { return v instanceof DataFieldOperator ? v[OPERATOR_VALUE] : v; }
  }
  class ForcedDeletion extends DataFieldOperator {}
  class ForcedReplacement extends DataFieldOperator {
    static create(v) {
      return new Proxy(new ForcedReplacement(v), {
        ownKeys: (t) => (t[OPERATOR_VALUE] && typeof t[OPERATOR_VALUE] === "object" ? Reflect.ownKeys(t[OPERATOR_VALUE]) : []),
        get: (t, p, r) => (Reflect.has(t, p) ? Reflect.get(t, p, r) : t[OPERATOR_VALUE]?.[p]),
        set: (t, p, val) => { if (t[OPERATOR_VALUE] && typeof t[OPERATOR_VALUE] === "object") { t[OPERATOR_VALUE][p] = val; return true; } return false; },
        getOwnPropertyDescriptor: (t, p) => (t[OPERATOR_VALUE] && typeof t[OPERATOR_VALUE] === "object" ? Reflect.getOwnPropertyDescriptor(t[OPERATOR_VALUE], p) : undefined)
      });
    }
  }
  const setProp = (obj, pathStr, val) => {
    const parts = pathStr.split(".");
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) { cur[parts[i]] ??= {}; cur = cur[parts[i]]; }
    cur[parts[parts.length - 1]] = val;
  };
  globalThis.foundry = {
    data: { operators: { OPERATOR_VALUE, DataFieldOperator, ForcedDeletion, ForcedReplacement } },
    utils: { setProperty: setProp, hasProperty: () => false }
  };
  globalThis.CONST = { VIDEO_FILE_EXTENSIONS: Object.freeze({ webm: "video/webm" }) };
  globalThis.game = { actors: new Map(), scenes: new Map(), packs: new Map() };

  try {
    // 1. Scene.tokens Array + trailing flat tokens.0.* merges before rewriting (both video and static override)
    const scArrFlat = {
      name: "S1",
      tokens: [{ name: "Goblin", ring: { enabled: true } }],
      "tokens.0.ring.subject.texture": "hero.webm"
    };
    rewriteSubjectVideoOperation({ documentName: "Scene" }, { data: [scArrFlat] }, "data");
    assert.equal("tokens.0.ring.subject.texture" in scArrFlat, false, "flat key must be merged and deleted");
    assert.equal(scArrFlat.tokens[0].ring.subject.texture, null);
    assert.equal(scArrFlat.tokens[0].flags["multiple-rings"].subjectVideo, "hero.webm");

    const scOverrideStatic = {
      _id: "s1",
      tokens: [{ _id: "t1", ring: { enabled: true, subject: { texture: "old.webm" } } }],
      "tokens.0.ring.subject.texture": "static.png"
    };
    rewriteSubjectVideoOperation({ documentName: "Scene" }, { updates: [scOverrideStatic] }, "updates");
    assert.equal(scOverrideStatic.tokens[0].ring.subject.texture, "static.png");
    assert.equal(scOverrideStatic.tokens[0].flags?.["multiple-rings"]?.subjectVideo, undefined,
      "later flat static texture must prevent writing stale subjectVideo from overwritten video");

    // 2. DataModel inside indexed/flat Scene.tokens preserves _source without live mutation (matches DataModel.cleanData)
    class FakeTok {
      constructor(src) {
        this._source = structuredClone(src);
        this.ring = structuredClone(src.ring);
      }
      toObject() { return structuredClone(this._source); }
    }
    const liveTok1 = new FakeTok({ _id: "t1", ring: { enabled: true, subject: { texture: "ok.png" } }, flags: {} });
    const scObjFlat = { _id: "s1", tokens: { 0: liveTok1 }, "tokens.0.ring.subject.texture": "hero.webm" };
    rewriteSubjectVideoOperation({ documentName: "Scene" }, { data: [scObjFlat] }, "data");
    assert.equal(liveTok1.ring.subject.texture, "ok.png", "live DataModel must not be mutated by flat key");
    assert.equal(scObjFlat.tokens[0].ring.subject.texture, "ok.png", "DataModel._source wins over Pass-1 derived expando");
    assert.equal("tokens.0.ring.subject.texture" in scObjFlat, false);

    const liveTok2 = new FakeTok({ _id: "t2", ring: { enabled: true, subject: { texture: "src.webm" } }, flags: {} });
    const scFlatOnly = { _id: "s1", "tokens.0": liveTok2, "tokens.0.ring.subject.texture": "ignored.png" };
    rewriteSubjectVideoOperation({ documentName: "Scene" }, { data: [scFlatOnly] }, "data");
    assert.equal(liveTok2.ring.subject.texture, "src.webm", "live DataModel in flat tokens.0 must not be mutated");
    assert.equal(scFlatOnly.tokens[0].ring.subject.texture, null);
    assert.equal(scFlatOnly.tokens[0].flags["multiple-rings"].subjectVideo, "src.webm");

    // 3. Plain object with own toObject() at root Document entry is NOT wiped (matches DataModel.cleanData)
    const plainWithToObj = {
      _id: "t1",
      name: "Hero",
      ring: { enabled: true, subject: { texture: "hero.webm" } },
      toObject() { return { _id: "t1" }; }
    };
    const rootOp = { data: [plainWithToObj] };
    rewriteSubjectVideoOperation({ documentName: "Token" }, rootOp, "data");
    assert.equal(rootOp.data[0].name, "Hero", "plain root payload must not be wiped by own toObject()");
    assert.equal(rootOp.data[0].ring.subject.texture, null);
    assert.equal(rootOp.data[0].flags["multiple-rings"].subjectVideo, "hero.webm");

    // 4. flags["multiple-rings"] { toObject() } wrapper is materialized (matches ObjectField._cast)
    const wrapper = { toObject() { return { ringAppearance: "gold" }; } };
    const flagWrapPayload = {
      _id: "t1",
      ring: { enabled: true, subject: { texture: "hero.webm" } },
      flags: { "multiple-rings": wrapper }
    };
    rewriteSubjectVideoInPayload(flagWrapPayload, { isCreate: false });
    assert.equal("subjectVideo" in wrapper, false, "original flags wrapper must not be mutated");
    assert.deepEqual(flagWrapPayload.flags["multiple-rings"], { ringAppearance: "gold", subjectVideo: "hero.webm" });

    // 5. ring-cache deletes corrupt IDB records in idbGetFrame so future saves can overwrite
    const cacheSrc = fs.readFileSync(path.join(__dirname, "../scripts/ring-cache.mjs"), "utf8");
    assert.match(cacheSrc, /await frameStore\.del\(key\)\.catch\(\(\) => \{\}\);/);

    // 6. Dead actorHasAnySubjectVideoEffect removed from main.js
    assert.doesNotMatch(mainSrc, /function actorHasAnySubjectVideoEffect\(/);
  } finally {
    globalThis.foundry = prevFoundry;
    globalThis.CONST = prevConst;
    globalThis.game = prevGame;
  }
});

test("Round 24 (behaviour): actorOf deleted-actor orphan guard, primitive/Array flags container override, recursive:false empty ringAppearance preserveRoot, expandObjectInPlace->cast order on wrappers, non-canonical numeric Scene.tokens keys, materializeSheet finally eviction, ring-cache corrupt blob/slots healing, and injectRingSelect partial-render readOnly gallery close", async () => {
  const prevFoundry = globalThis.foundry;
  const prevConst = globalThis.CONST;
  const prevGame = globalThis.game;
  const OPERATOR_VALUE = Symbol("DataFieldOperatorValue");
  class DataFieldOperator {
    constructor(v) { this[OPERATOR_VALUE] = v; }
    static get(v) { return v instanceof DataFieldOperator ? v[OPERATOR_VALUE] : v; }
  }
  class ForcedDeletion extends DataFieldOperator {}
  class ForcedReplacement extends DataFieldOperator {
    static create(v) {
      return new Proxy(new ForcedReplacement(v), {
        ownKeys: (t) => (t[OPERATOR_VALUE] && typeof t[OPERATOR_VALUE] === "object" ? Reflect.ownKeys(t[OPERATOR_VALUE]) : []),
        get: (t, p, r) => (Reflect.has(t, p) ? Reflect.get(t, p, r) : t[OPERATOR_VALUE]?.[p]),
        set: (t, p, val) => { if (t[OPERATOR_VALUE] && typeof t[OPERATOR_VALUE] === "object") { t[OPERATOR_VALUE][p] = val; return true; } return false; },
        getOwnPropertyDescriptor: (t, p) => (t[OPERATOR_VALUE] && typeof t[OPERATOR_VALUE] === "object" ? Reflect.getOwnPropertyDescriptor(t[OPERATOR_VALUE], p) : undefined)
      });
    }
  }
  const setProp = (obj, pathStr, val) => {
    const parts = pathStr.split(".");
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!(parts[i] in cur) || !cur[parts[i]] || typeof cur[parts[i]] !== "object") cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = val;
  };
  globalThis.foundry = {
    data: { operators: { OPERATOR_VALUE, DataFieldOperator, ForcedDeletion, ForcedReplacement } },
    utils: { setProperty: setProp, hasProperty: () => false }
  };
  globalThis.CONST = { VIDEO_FILE_EXTENSIONS: Object.freeze({ webm: "video/webm" }) };
  globalThis.game = { actors: new Map(), scenes: new Map(), packs: new Map() };

  try {
    // 1. actorOf returns null for materialized unlinked token whose world actor was deleted (baseActor === null)
    const orphanedMatTok = {
      documentName: "Token",
      actorId: "deletedA1",
      actorLink: false,
      isLazyDelta: false,
      baseActor: null,
      actor: { id: "deletedA1", isSynthetic: true }
    };
    assert.equal(actorOf(orphanedMatTok), null, "orphaned syntheticActor must not survive deleteActor");

    // 2. Primitive or Array at flags["multiple-rings"] never throws TypeError, never writes Array expandos, and never silently nulls video
    const primFlags = { "ring.subject.texture": "hero.webm", flags: { "multiple-rings": "str" } };
    assert.doesNotThrow(() => rewriteSubjectVideoInPayload(primFlags, { isCreate: false }));
    assert.equal(primFlags["ring.subject.texture"], "hero.webm");
    assert.equal(primFlags.flags["multiple-rings"], "str");

    const arrFlags = { "ring.subject.texture": "hero.webm", flags: { "multiple-rings": [] } };
    rewriteSubjectVideoInPayload(arrFlags, { isCreate: false });
    assert.equal(arrFlags["ring.subject.texture"], "hero.webm");
    assert.equal("subjectVideo" in arrFlags.flags["multiple-rings"], false, "must not attach expando onto Array");

    // 3. recursive:false Token/Actor update with sole empty ringAppearance preserves flags:{} / prototypeToken:{}
    const nrTokNested = { _id: "t1", flags: { "multiple-rings": { ringAppearance: "" } } };
    rewriteSubjectVideoOperation({ documentName: "Token" }, { updates: [nrTokNested], recursive: false }, "updates");
    assert.deepEqual(nrTokNested, { _id: "t1", flags: {} });

    const nrTokFlat = { _id: "t1", "flags.multiple-rings.ringAppearance": "" };
    rewriteSubjectVideoOperation({ documentName: "Token" }, { updates: [nrTokFlat], recursive: false }, "updates");
    assert.deepEqual(nrTokFlat, { _id: "t1", flags: {} });

    const nrActorFlat = { _id: "a1", "prototypeToken.flags.multiple-rings.ringAppearance": "" };
    rewriteSubjectVideoOperation({ documentName: "Actor" }, { updates: [nrActorFlat], recursive: false }, "updates");
    assert.deepEqual(nrActorFlat, { _id: "a1", prototypeToken: {} });

    // 4. expandObjectInPlace -> _cast order: trailing flat keys onto toObject()/toJSON()/Date wrappers are discarded
    const fWrap = {
      "ring.subject.texture": "static.png",
      flags: { toJSON() { return { "multiple-rings": { subjectVideo: "keep.webm" } }; } },
      "flags.multiple-rings.subjectVideo": ""
    };
    rewriteSubjectVideoInPayload(fWrap, { isCreate: false });
    assert.equal(fWrap.flags["multiple-rings"].subjectVideo, "keep.webm");
    assert.equal("flags.multiple-rings.subjectVideo" in fWrap, false);

    const dateFlags = {
      flags: new Date("2026-01-01T00:00:00Z"),
      "flags.multiple-rings.ringAppearance": ""
    };
    rewriteEmptyRingAppearanceInPayload(dateFlags, { isCreate: false });
    assert.deepEqual(dateFlags.flags, {});
    assert.equal("flags.multiple-rings.ringAppearance" in dateFlags, false);

    const protoWrap = {
      prototypeToken: { toObject() { return { name: "Orig", ring: { subject: { texture: "orig.png" } } }; } },
      "prototypeToken.ring.subject.texture": "hero.webm"
    };
    rewriteSubjectVideoInPayload(protoWrap, { prefix: "prototypeToken", isCreate: false });
    assert.equal(protoWrap.prototypeToken.ring.subject.texture, "orig.png");
    assert.equal(protoWrap.prototypeToken.flags?.["multiple-rings"]?.subjectVideo, undefined);
    assert.equal("prototypeToken.ring.subject.texture" in protoWrap, false);

    // 5. Non-canonical numeric flat keys (tokens.00.*) on plain-object / flat-only Scene.tokens canonicalize like ArrayField._cast
    const scLeadZero = {
      tokens: { 0: { _id: "t1", ring: { subject: { texture: "old.png" } } } },
      "tokens.00.ring.subject.texture": "hero.webm"
    };
    rewriteSubjectVideoOperation({ documentName: "Scene" }, { data: [scLeadZero] }, "data");
    assert.equal(scLeadZero.tokens[0].ring.subject.texture, null);
    assert.equal(scLeadZero.tokens[0].flags["multiple-rings"].subjectVideo, "hero.webm");
    assert.equal("00" in scLeadZero.tokens, false);

    const scFlatZero = { "tokens.00.ring.subject.texture": "flat00.webm" };
    rewriteSubjectVideoOperation({ documentName: "Scene" }, { data: [scFlatZero] }, "data");
    assert.equal(scFlatZero.tokens.length, 1);
    assert.equal(scFlatZero.tokens[0].ring.subject.texture, null);
    assert.equal(scFlatZero.tokens[0].flags["multiple-rings"].subjectVideo, "flat00.webm");

    // 6. materializeSheet schedules eviction in finally when wearer left during unmaterialized deferred/false/throw exit
    const matSrc = mainSrc.slice(
      mainSrc.indexOf("function materializeSheet("),
      mainSrc.indexOf("/** Make sure this token's pack AND its size variant are baked. */")
    );
    const evicted = [];
    const sbMat = {
      atlasCtx: {},
      materialized: new Set(),
      pendingSheets: new Map(),
      stagedTextures: new Map(),
      variantJobs: new Map(),
      overlayRetryJobs: new Map(),
      failedSheets: new Map(),
      sheetSources: new Map([["packZ", {}]]),
      sheetSlots: new Map(),
      plannedOrder: ["world", "packZ"],
      appliedScaleCaps: new Map(),
      warnedNoWearers: new Set(),
      lastUsed: new Map(),
      worldConfigId: "world",
      booted: true,
      MODULE_ID: "multiple-rings",
      isFailed: () => false,
      bakeRects: () => [{ key: "packZ:med" }],
      missingRects: () => [],
      bakeWithStripFallback: async () => "deferred",
      packHasWearers: () => false,
      packScaleCap: () => 1,
      hasUnusedVariants: () => false,
      scheduleEviction: (r) => evicted.push(r),
      markFailed() {},
      releaseSourceTexture() {},
      releasePackTopImages() {},
      console: { log() {}, warn() {} }
    };
    vm.runInNewContext(matSrc, sbMat);
    const resDef = await sbMat.materializeSheet("packZ");
    assert.equal(resDef, "deferred");
    assert.equal(evicted.length, 1, "unmaterialized deferred exit must schedule eviction for stale plannedOrder entry");

    // 7. ring-cache validates blob.size > 0 & valid slots map and deletes corrupt blobs on decode failure
    const cacheSrc = fs.readFileSync(path.join(__dirname, "../scripts/ring-cache.mjs"), "utf8");
    assert.match(cacheSrc, /val\.blob\.size > 0 && isValidSlotsMap\(val\.slots\)/);
    assert.match(cacheSrc, /if \(!isUsableSource\(bitmap\)\) \{[\s\S]*?frameStore\.del\(cacheKey\)/);

    // 8. injectRingSelect closes Ring Gallery & syncs disabled state on partial re-renders when isEditable flips false
    const injSrc = mainSrc.slice(
      mainSrc.indexOf("function injectRingSelect("),
      mainSrc.indexOf("function syncPrototypeConfigWindows(")
    );
    const closedApps = [];
    const existingBtn = { disabled: false };
    const existingSel = {
      disabled: false,
      closest: () => ({ querySelector: () => existingBtn })
    };
    const fakeRoot = { querySelector: () => existingSel };
    const sbInj = {
      MODULE_ID: "multiple-rings",
      booted: true,
      featureOK: true,
      FLAG_PATH: "flags.multiple-rings.ringAppearance",
      HTMLElement: class {},
      configDocument: () => null,
      enhanceSubjectVideoPicker() {},
      closeRingGalleryForApp: (a) => closedApps.push(a),
      console: { warn() {} }
    };
    vm.runInNewContext(injSrc, sbInj);
    const roApp = { isEditable: false, element: fakeRoot };
    assert.equal(sbInj.injectRingSelect(roApp, null), true);
    assert.equal(existingSel.disabled, true);
    assert.equal(existingBtn.disabled, true);
    assert.deepEqual(closedApps, [roApp]);
  } finally {
    globalThis.foundry = prevFoundry;
    globalThis.CONST = prevConst;
    globalThis.game = prevGame;
  }
});

test("Round 25 (behaviour): no silent video wipe on flags override, undefined tokens/==prototypeToken + trailing flat keys, own-property toObject() wrappers, materializeSheet shrink eviction, configActor orphan guard, partial-render no unlock, corrupt thumb IDB recovery, preview-clone subjectVideo sync, and detached windowId", async () => {
  const prevFoundry = globalThis.foundry;
  const prevConst = globalThis.CONST;
  const prevGame = globalThis.game;
  const OPERATOR_VALUE = Symbol("DataFieldOperatorValue");
  class DataFieldOperator {
    constructor(v) { this[OPERATOR_VALUE] = v; }
    static get(v) { return v instanceof DataFieldOperator ? v[OPERATOR_VALUE] : v; }
  }
  class ForcedDeletion extends DataFieldOperator {}
  class ForcedReplacement extends DataFieldOperator {
    static create(v) {
      return new Proxy(new ForcedReplacement(v), {
        ownKeys: (t) => (t[OPERATOR_VALUE] && typeof t[OPERATOR_VALUE] === "object" ? Reflect.ownKeys(t[OPERATOR_VALUE]) : []),
        get: (t, p, r) => (Reflect.has(t, p) ? Reflect.get(t, p, r) : t[OPERATOR_VALUE]?.[p]),
        set: (t, p, val) => { if (t[OPERATOR_VALUE] && typeof t[OPERATOR_VALUE] === "object") { t[OPERATOR_VALUE][p] = val; return true; } return false; },
        getOwnPropertyDescriptor: (t, p) => (t[OPERATOR_VALUE] && typeof t[OPERATOR_VALUE] === "object" ? Reflect.getOwnPropertyDescriptor(t[OPERATOR_VALUE], p) : undefined)
      });
    }
  }
  const setProp = (obj, pathStr, val) => {
    const parts = pathStr.split(".");
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!(parts[i] in cur) || !cur[parts[i]] || typeof cur[parts[i]] !== "object") cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = val;
  };
  globalThis.foundry = {
    data: { operators: { OPERATOR_VALUE, DataFieldOperator, ForcedDeletion, ForcedReplacement } },
    utils: { setProperty: setProp, hasProperty: () => false }
  };
  globalThis.CONST = { VIDEO_FILE_EXTENSIONS: Object.freeze({ webm: "video/webm" }) };
  globalThis.game = { actors: new Map(), scenes: new Map(), packs: new Map() };

  try {
    // 1. Video path is NOT silently wiped to null when flags container override blocks subjectVideo write
    const frFlags = { _id: "t1", "ring.subject.texture": "a.webm", flags: ForcedReplacement.create({ other: 1 }) };
    rewriteSubjectVideoInPayload(frFlags, { isCreate: false });
    assert.equal(frFlags["ring.subject.texture"], "a.webm", "video path must not be silently wiped under ForcedReplacement(flags)");

    const delFlags = { _id: "t1", "ring.subject.texture": "a.webm", flags: new ForcedDeletion() };
    rewriteSubjectVideoInPayload(delFlags, { isCreate: false });
    assert.equal(delFlags["ring.subject.texture"], "a.webm");

    // 2. tokens: undefined + trailing tokens.0.* and ==tokens: undefined + ==tokens.0.*
    const scUndef = { _id: "s1", tokens: undefined, "tokens.0.ring.subject.texture": "a.webm" };
    rewriteSubjectVideoOperation({ documentName: "Scene" }, { data: [scUndef] }, "data");
    assert.equal(scUndef.tokens[0].ring.subject.texture, null);
    assert.equal(scUndef.tokens[0].flags["multiple-rings"].subjectVideo, "a.webm");

    const scEqUndef = { _id: "s1", "==tokens": undefined, "==tokens.0.ring.subject.texture": "b.webm" };
    rewriteSubjectVideoOperation({ documentName: "Scene" }, { updates: [scEqUndef] }, "updates");
    assert.equal(scEqUndef["==tokens"][0].ring.subject.texture, null);
    assert.equal(scEqUndef["==tokens"][0].flags["multiple-rings"].subjectVideo, "b.webm");

    // 3. "==prototypeToken": undefined + "==prototypeToken.ring.subject.texture"
    const eqProtoUndef = { _id: "a1", "==prototypeToken": undefined, "==prototypeToken.ring.subject.texture": "p.webm" };
    rewriteSubjectVideoInPayload(eqProtoUndef, { prefix: "prototypeToken", isCreate: false });
    assert.equal(eqProtoUndef["==prototypeToken"].ring.subject.texture, null);
    assert.equal(eqProtoUndef["==prototypeToken"].flags["multiple-rings"].subjectVideo, "p.webm");

    // 4. Plain-object { toObject() { return { ...this }; } } preserves trailing flat keys without mutating original wrapper
    const origFlagsWrap = { toObject() { return { ...this }; } };
    const spreadFlags = { _id: "t1", flags: origFlagsWrap, "flags.multiple-rings.ringAppearance": "packA" };
    rewriteEmptyRingAppearanceInPayload(spreadFlags, { isCreate: false });
    assert.equal("multiple-rings" in origFlagsWrap, false, "original wrapper must not be mutated");
    assert.equal(spreadFlags.flags["multiple-rings"].ringAppearance, "packA");

    const origProtoWrap = { toObject() { return { ...this }; } };
    const spreadProto = { _id: "a1", prototypeToken: origProtoWrap, "prototypeToken.name": "Bob" };
    rewriteSubjectVideoInPayload(spreadProto, { prefix: "prototypeToken", isCreate: false });
    assert.equal("name" in origProtoWrap, false, "original prototypeToken wrapper must not be mutated");
    assert.equal(spreadProto.prototypeToken.name, "Bob");

    // 5. materializeSheet finally schedules eviction on density-cap overshoot / unused variants even when another wearer remains
    const matSrc = mainSrc.slice(
      mainSrc.indexOf("function materializeSheet("),
      mainSrc.indexOf("/** Make sure this token's pack AND its size variant are baked. */")
    );
    const evicted = [];
    const sbMat = {
      atlasCtx: {},
      materialized: new Set(),
      pendingSheets: new Map(),
      stagedTextures: new Map(),
      variantJobs: new Map(),
      overlayRetryJobs: new Map(),
      failedSheets: new Map(),
      sheetSources: new Map([["packShrink", {}]]),
      sheetSlots: new Map(),
      plannedOrder: ["world", "packShrink"],
      appliedScaleCaps: new Map([["packShrink", 0.75]]),
      warnedNoWearers: new Set(),
      lastUsed: new Map(),
      worldConfigId: "world",
      booted: true,
      MODULE_ID: "multiple-rings",
      isFailed: () => false,
      bakeRects: () => [{ key: "packShrink:med" }],
      missingRects: () => [],
      bakeWithStripFallback: async () => { sbMat.materialized.add("packShrink"); return true; },
      updateLiveAtlasTextures() {},
      refreshUVs() {},
      refreshPackWearers() {},
      packHasWearers: () => true,
      packScaleCap: () => 0.25,
      hasUnusedVariants: () => false,
      scheduleEviction: (r) => evicted.push(r),
      markFailed() {},
      releaseSourceTexture() {},
      releasePackTopImages() {},
      console: { log() {}, warn() {} }
    };
    vm.runInNewContext(matSrc, sbMat);
    await sbMat.materializeSheet("packShrink");
    assert.equal(evicted.length, 1, "density-cap overshoot on remaining wearer must schedule eviction in materializeSheet finally");

    // 6. configActor uses actorOf(doc) for TokenDocuments so orphaned syntheticActor is ignored
    const cfgActorSrc = mainSrc.slice(
      mainSrc.indexOf("function configActor("),
      mainSrc.indexOf("function injectRingSelect(")
    );
    const sbCA = { actorOf, previewOrigDoc };
    vm.runInNewContext(cfgActorSrc, sbCA);
    const orphanedDoc = { documentName: "Token", actorId: "gone", actorLink: false, baseActor: null, actor: { id: "gone" } };
    assert.equal(sbCA.configActor({ actor: orphanedDoc.actor }, orphanedDoc), null);

    // 7. injectRingSelect partial re-render does NOT force-enable already-disabled controls when isEditable flips true
    const injSrc = mainSrc.slice(
      mainSrc.indexOf("function injectRingSelect("),
      mainSrc.indexOf("function syncPrototypeConfigWindows(")
    );
    const disabledBtn = { disabled: true };
    const disabledSel = { disabled: true, closest: () => ({ querySelector: () => disabledBtn }) };
    const sbInj = {
      MODULE_ID: "multiple-rings",
      booted: true,
      featureOK: true,
      FLAG_PATH: "flags.multiple-rings.ringAppearance",
      HTMLElement: class {},
      configDocument: () => null,
      enhanceSubjectVideoPicker() {},
      closeRingGalleryForApp() {},
      console: { warn() {} }
    };
    vm.runInNewContext(injSrc, sbInj);
    sbInj.injectRingSelect({ isEditable: true, element: { querySelector: () => disabledSel } }, null);
    assert.equal(disabledSel.disabled, true, "partial render must not force-enable disabled select");
    assert.equal(disabledBtn.disabled, true, "partial render must not force-enable disabled gallery button");

    // 8. Ring Gallery corrupt thumb recovery + detached windowId wiring
    const gallerySrc = fs.readFileSync(path.join(__dirname, "../scripts/ring-gallery.mjs"), "utf8");
    assert.match(gallerySrc, /val instanceof Blob && val\.size > 0/);
    assert.match(gallerySrc, /if \(fromCache && cacheKey && !signal\?\.aborted\)/);
    assert.match(gallerySrc, /function ownerWindowContext\(ownerApp\)/);
    assert.match(gallerySrc, /window:\s*\{\s*windowId\s*\}/);

    // 9. syncConfigPreviewSubjectVideos wired into updateToken, refreshActorSubjectVideos, deleteActorDelta, and syncSceneTokenRings
    const previewSyncCalls = mainSrc.match(/syncConfigPreviewSubjectVideos\(/g) ?? [];
    assert.ok(previewSyncCalls.length >= 8, "syncConfigPreviewSubjectVideos must be defined and called across token/actor/delta/effect hooks");
  } finally {
    globalThis.foundry = prevFoundry;
    globalThis.CONST = prevConst;
    globalThis.game = prevGame;
  }
});

test("Round 26 (behaviour): setPropertyClonedPath Array/Proxy/SKIPPED_PROPS, single-cast normalizeFlagsOn, non-mutating cloneCastableChild, custom class wrapper, ForcedReplacement(undefined) tokens, DAE disableEffects, _preventActorDeltaAccess, preview-clone origDoc hidden/delta sync, failed plannedOrder compaction, and cross-window gallery rebind re-render", async () => {
  const prevFoundry = globalThis.foundry;
  const prevConst = globalThis.CONST;
  const prevGame = globalThis.game;
  const prevDAE = globalThis.DAE;
  const OPERATOR_VALUE = Symbol("DataFieldOperatorValue");
  class DataFieldOperator {
    constructor(v) { this[OPERATOR_VALUE] = v; }
    static get(v) { return v instanceof DataFieldOperator ? v[OPERATOR_VALUE] : v; }
  }
  class ForcedDeletion extends DataFieldOperator {}
  class ForcedReplacement extends DataFieldOperator {
    static create(v) {
      return new Proxy(new ForcedReplacement(v), {
        ownKeys: (t) => (t[OPERATOR_VALUE] && typeof t[OPERATOR_VALUE] === "object" ? Reflect.ownKeys(t[OPERATOR_VALUE]) : []),
        get: (t, p, r) => (Reflect.has(t, p) ? Reflect.get(t, p, r) : t[OPERATOR_VALUE]?.[p]),
        set: (t, p, val) => { if (t[OPERATOR_VALUE] && typeof t[OPERATOR_VALUE] === "object") { t[OPERATOR_VALUE][p] = val; return true; } return false; },
        getOwnPropertyDescriptor: (t, p) => (t[OPERATOR_VALUE] && typeof t[OPERATOR_VALUE] === "object" ? Reflect.getOwnPropertyDescriptor(t[OPERATOR_VALUE], p) : undefined)
      });
    }
  }
  const setProp = (obj, pathStr, val) => {
    const parts = pathStr.split(".");
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!(parts[i] in cur) || !cur[parts[i]] || typeof cur[parts[i]] !== "object") cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = val;
  };
  let daeDisableEffects = false;
  globalThis.foundry = {
    abstract: { DataModel: class DataModel {} },
    documents: { TokenDocument: { _preventActorDeltaAccess: false } },
    data: { operators: { OPERATOR_VALUE, DataFieldOperator, ForcedDeletion, ForcedReplacement } },
    utils: { setProperty: setProp, hasProperty: () => false }
  };
  globalThis.CONST = { VIDEO_FILE_EXTENSIONS: Object.freeze({ webm: "video/webm" }) };
  globalThis.game = {
    actors: new Map(),
    scenes: new Map(),
    packs: new Map(),
    user: { isGM: false },
    settings: { get: (m, k) => (m === "dae" && k === "disableEffects" ? daeDisableEffects : false) }
  };

  try {
    // 1. setPropertyClonedPath traverses Arrays & Proxy ForcedReplacement and guards SKIPPED_PROPS
    const arrWrap = {
      _id: "t1",
      flags: { toObject() { return { ...this }; }, myMod: { arr: [{ a: 1 }] } },
      "flags.myMod.arr.0.b": 2
    };
    rewriteEmptyRingAppearanceInPayload(arrWrap, { isCreate: false });
    assert.deepEqual(arrWrap.flags.myMod.arr, [{ a: 1, b: 2 }]);

    const proxyWrap = {
      _id: "a1",
      "==prototypeToken": { toObject() { return { ...this }; }, ring: ForcedReplacement.create({ enabled: true }) },
      "==prototypeToken.ring.subject.texture": "a.webm"
    };
    rewriteSubjectVideoInPayload(proxyWrap, { prefix: "prototypeToken", isCreate: false });
    assert.equal(proxyWrap["==prototypeToken"].flags["multiple-rings"].subjectVideo, "a.webm");

    const protoPoll = {
      _id: "t1",
      flags: { toObject() { return { ...this }; }, keep: 1 },
      "flags.__proto__.polluted": true
    };
    rewriteEmptyRingAppearanceInPayload(protoPoll, { isCreate: false });
    assert.equal(({}).polluted, undefined);
    assert.equal(protoPoll.flags.keep, 1);

    // 2. Single-cast normalizeFlagsOn (never invokes toObject()/toJSON() twice on same node)
    let castCount = 0;
    const singleCast = {
      _id: "t1",
      flags: { toObject() { castCount++; return { other: 1, toJSON() { castCount++; return {}; } }; } }
    };
    rewriteEmptyRingAppearanceInPayload(singleCast, { isCreate: false });
    assert.equal(castCount, 1, "normalizeFlagsOn must cast each wrapper at most once");
    assert.equal(singleCast.flags.other, 1);

    // 3. Non-mutating cloneCastableChild on nested plain objects & prototypeToken.flags
    const inner = { toObject() { return { fixed: 1 }; }, a: { x: 1 } };
    rewriteEmptyRingAppearanceInPayload({ _id: "t1", flags: { "multiple-rings": inner }, "flags.multiple-rings.a.y": 2 }, { isCreate: false });
    assert.deepEqual(inner.a, { x: 1 }, "caller nested object inside wrapper must not be mutated");

    // 4. Custom class wrapper returning { ...this } preserves trailing flat keys
    class CustomWrap {
      constructor(d) { Object.assign(this, d); }
      toObject() { return { ...this }; }
    }
    const cwOrig = new CustomWrap({ a: 1 });
    const cwPayload = { _id: "t1", flags: cwOrig, "flags.multiple-rings.ringAppearance": "packA" };
    rewriteEmptyRingAppearanceInPayload(cwPayload, { isCreate: false });
    assert.equal("multiple-rings" in cwOrig, false, "custom class instance must not be mutated");
    assert.equal(cwPayload.flags["multiple-rings"].ringAppearance, "packA");

    // 5. ForcedReplacement.create(undefined) on Scene.tokens is NOT coerced into an array
    const frUndefToks = { _id: "s1", tokens: ForcedReplacement.create(undefined), "tokens.0.ring.subject.texture": "a.webm" };
    rewriteSubjectVideoOperation({ documentName: "Scene" }, { data: [frUndefToks] }, "data");
    assert.ok(frUndefToks.tokens instanceof ForcedReplacement);
    assert.equal(DataFieldOperator.get(frUndefToks.tokens), undefined);

    // 6. DAE disableEffects suppresses unstamped final phase promotion
    globalThis.DAE = {
      ValidSpec: { actorSpecs: { union: { allSpecsObj: { "token.flags.multiple-rings.ringAppearance": { phase: "final" } } } } }
    };
    const daeActor = {
      appliedEffects: [
        { active: true, system: { changes: [{ key: "flags.multiple-rings.ringAppearance", type: "override", phase: "initial", priority: 100, value: "packA" }] } },
        { active: true, system: { changes: [{ key: "token.flags.multiple-rings.ringAppearance", type: "override", phase: "initial", priority: 50, value: "packB" }] } }
      ]
    };
    daeDisableEffects = false;
    assert.equal(resolveEffectOverride(daeActor, k => k.endsWith("ringAppearance")), "packB");
    daeDisableEffects = true;
    assert.equal(resolveEffectOverride(daeActor, k => k.endsWith("ringAppearance")), "packA");

    // 7. actorOf returns null (not unmodified baseActor) when _preventActorDeltaAccess is true on lazy delta with overrides
    const baseA = { id: "a1", effects: [{ system: { changes: [{ key: "flags.multiple-rings.subjectVideo", value: "a.webm" }] } }], items: [] };
    globalThis.game.actors.set("a1", baseA);
    globalThis.foundry.documents.TokenDocument._preventActorDeltaAccess = true;
    const initLazyTok = {
      documentName: "Token", actorId: "a1", actorLink: false, isLazyDelta: true,
      baseActor: baseA, _source: { delta: { effects: [{ name: "override" }], items: [] } },
      actor: null
    };
    assert.equal(actorOf(initLazyTok), null, "must not leak unmodified baseActor during Game#initializeDocuments");
    globalThis.foundry.documents.TokenDocument._preventActorDeltaAccess = false;

    // 8. applyDerivedSubjectVideo respects origDoc.hidden & origDoc unlinked actor for preview clones
    const origHidden = { documentName: "Token", actorLink: false, hidden: true, actor: null, _source: {} };
    const cloneDoc = {
      documentName: "Token", actorLink: false, hidden: false,
      ring: { enabled: true, subject: { texture: "secret.webm" } },
      _source: { ring: { subject: { texture: "static.png" } }, flags: { "multiple-rings": { subjectVideo: "secret.webm" } } }
    };
    applyDerivedSubjectVideo(cloneDoc, { origDoc: origHidden });
    assert.equal(cloneDoc.ring.subject.texture, "static.png", "preview clone must hide video when origDoc.hidden becomes true for non-GM");

    // 9. Cross-window gallery rebind triggers content re-render after move & failed plannedOrder compacts
    const gallerySrc = fs.readFileSync(path.join(__dirname, "../scripts/ring-gallery.mjs"), "utf8");
    assert.match(gallerySrc, /this\._pendingMove = false;\s*if \(!this\._closing\) this\.render\(\{ force: true \}\);/);
    assert.match(mainSrc, /\(!packHasWearers\(id, wearers\) \|\| isFailed\(id\)\)/);

    // 10. Round 27: Map/Set Scene.tokens discards trailing flat keys, WeakMap wrapper without flat keys is not wiped, previewOrigDoc unifies hidden/AE resolution
    const mapScene = {
      tokens: new Map([["t1", { _id: "t1", name: "Orig", ring: { subject: { texture: "old.png" } } }]]),
      "tokens.0.ring.subject.texture": "injected.webm",
      "tokens.0.name": "PWNED"
    };
    rewriteSubjectVideoOperation({ documentName: "Scene" }, { updates: [mapScene] }, "updates");
    assert.equal("tokens.0.ring.subject.texture" in mapScene, false, "trailing flat keys on coerced Map must be discarded");
    assert.equal("tokens.0.name" in mapScene, false);
    assert.equal(mapScene.tokens[0].name, "Orig");

    const wm = new WeakMap();
    class WeakFlags {
      constructor(d) { wm.set(this, d); }
      toObject() { return structuredClone(wm.get(this) ?? {}); }
    }
    const wfPayload = { _id: "t1", ring: { subject: { texture: "hero.png" } }, flags: new WeakFlags({ "multiple-rings": { subjectVideo: "keep.webm" } }) };
    rewriteSubjectVideoInPayload(wfPayload, { doc: { _source: { flags: { "multiple-rings": { subjectVideo: "keep.webm" } } } }, isCreate: false });
    assert.equal(wfPayload.flags["multiple-rings"].subjectVideo, "keep.webm", "WeakMap wrapper with no trailing flat keys must not be cloned or wiped");

    const origTokDoc = { id: "tOrig", documentName: "Token", hidden: true, actorLink: true };
    const cloneTok = { _previewType: "config", _original: { document: origTokDoc } };
    const cloneTokDoc = { documentName: "Token", _object: cloneTok };
    assert.equal(previewOrigDoc(cloneTok), origTokDoc);
    assert.equal(previewOrigDoc(cloneTokDoc), origTokDoc);
  } finally {
    globalThis.foundry = prevFoundry;
    globalThis.CONST = prevConst;
    globalThis.game = prevGame;
    globalThis.DAE = prevDAE;
  }
});

test("Live QA fixes: unregistered packs do not pollute failedSheets, standalone openGallery applies to controlled tokens, and gallery scrolls selected card into view", async () => {
  const gallerySrc = fs.readFileSync(path.join(__dirname, "../scripts/ring-gallery.mjs"), "utf8");

  // 1. applyRingContextInner skips materializeSheet for unregistered packs, still bakes registered unindexed packs
  const applyFn = mainSrc.slice(
    mainSrc.indexOf("function applyRingContextInner("),
    mainSrc.indexOf("\nfunction featureDetect(")
  );
  const bakedCalls = [];
  const warned = [];
  const sb1 = {
    MODULE_ID: "multiple-rings",
    booted: true,
    worldConfigId: "coreSteel",
    materialized: new Set(["coreSteel"]),
    sheetFrameIds: new Map([["coreSteel", new Set(["coreSteel:med"])]]),
    warnedUnknownPacks: new Set(),
    lastUsed: new Map(),
    lastPackOf: new Map(),
    appliedScaleCaps: new Map(),
    moduleContext: { allowed: null, renderPack: null },
    CONFIG: { Token: { ring: { getConfig: (id) => (id === "registeredBroken" ? { id } : undefined) } } },
    tokenDocOf: (t) => t.document,
    getEffectiveRingId: (doc) => doc.ringId,
    isFailed: () => false,
    usePendingOrWorldFallback: () => {},
    materializeSheet: (id) => { bakedCalls.push(id); return Promise.resolve(false); },
    bakedVariantsOf: () => new Set(),
    redrawToken: () => {},
    console: { warn: (...a) => warned.push(a.join(" ")) }
  };
  vm.runInNewContext(`${applyFn}; applyRingContextInner({ name: "Sara", document: { ringId: "removedPack" } }); applyRingContextInner({ name: "Bob", document: { ringId: "registeredBroken" } });`, sb1);
  assert.deepEqual(bakedCalls, ["registeredBroken"], "unregistered pack must not trigger materializeSheet/failedSheets, while registered broken pack still does");
  assert.equal(warned.length, 2);

  // 2. registerApi().openGallery standalone defaults to controlled tokens (selectedId + batch update for owned tokens only)
  const regFn = mainSrc.slice(
    mainSrc.indexOf("function registerApi("),
    mainSrc.indexOf('\nHooks.once("init", registerApi);')
  );
  const openedOpts = [];
  const sceneUpdates = [];
  const sceneA = {
    updateEmbeddedDocuments: (type, updates) => { sceneUpdates.push({ type, updates }); return Promise.resolve(); }
  };
  const sb2 = {
    MODULE_ID: "multiple-rings",
    FLAG_PATH: "flags.multiple-rings.ringAppearance",
    booted: true,
    atlasCtx: null,
    worldConfigId: "coreSteel",
    resolveDefaultPackId: () => "coreSteel",
    window: {},
    game: { modules: new Map([["multiple-rings", {}]]) },
    globalThis: {
      canvas: {
        tokens: {
          controlled: [
            { document: { id: "t1", isOwner: true, parent: sceneA, getFlag: () => "csRingsCircus" } },
            { document: { id: "t2", isOwner: false, parent: sceneA, getFlag: () => "csRingsCircus" } }
          ]
        }
      }
    },
    normalizeRingValue: (v) => (typeof v === "string" ? v.trim() : ""),
    printStatus: () => {},
    buildStatus: () => ({ packList: [] }),
    retryFailed: () => {},
    evictUnplaced: () => {},
    replanAndRefresh: () => {},
    getGalleryEntries: () => [],
    drawBakedRingThumb: () => false,
    openRingGallery: (o) => { openedOpts.push(o); return o; },
    console: { warn: () => {} }
  };
  vm.runInNewContext(`${regFn}; registerApi();`, sb2);
  sb2.window.MultipleRings.openGallery();
  assert.equal(openedOpts.length, 1);
  assert.equal(openedOpts[0].selectedId, "csRingsCircus", "standalone openGallery highlights shared ring of controlled tokens");
  openedOpts[0].onSelect("coreBronze");
  assert.deepEqual(JSON.parse(JSON.stringify(sceneUpdates)), [{ type: "Token", updates: [{ _id: "t1", "flags.multiple-rings.ringAppearance": "coreBronze" }] }], "standalone onSelect updates only owned controlled tokens");

  // Explicit onSelect overrides standalone behavior
  let customPicked = null;
  sb2.window.MultipleRings.openGallery({ onSelect: (id) => { customPicked = id; } });
  openedOpts[1].onSelect("coreSteel");
  assert.equal(customPicked, "coreSteel");
  assert.equal(sceneUpdates.length, 1, "explicit onSelect must not mutate controlled tokens");

  // 3. RingGalleryApp._replaceHTML scrolls selected visible card into view and Default card renders actual default ring preview
  assert.match(gallerySrc, /selectedCard\.scrollIntoView\?\.\(\{\s*block:\s*"nearest",\s*inline:\s*"nearest"\s*\}\)/);
  assert.match(gallerySrc, /const defaultEntry = this\._ctx\.defaultPackId \? \(this\._entryById\.get\(this\._ctx\.defaultPackId\) \?\? null\) : null;/);

  // 4. resolveDefaultPackId prefers valid actor prototype ring for placed TokenDocument, falls back to worldConfigId
  const resolveDefFn = mainSrc.slice(
    mainSrc.indexOf("function resolveDefaultPackId("),
    mainSrc.indexOf("\nfunction registerApi(")
  );
  const sbDef = {
    worldConfigId: "coreSteel",
    sheetFrameIds: new Map([["coreSteel", new Set()], ["csRingsArmor2x", new Set()]]),
    previewOrigDoc: () => null,
    actorOf: (doc) => doc._actor ?? null,
    getOwnRingId: (doc) => doc?._ownRing ?? null
  };
  vm.runInNewContext(
    `${resolveDefFn}
    var rProto = resolveDefaultPackId({ documentName: "Token", _actor: { prototypeToken: { _ownRing: "csRingsArmor2x" } } });
    var rMissingProto = resolveDefaultPackId({ documentName: "Token", _actor: { prototypeToken: { _ownRing: "removedPack" } } });
    var rPrototypeSheet = resolveDefaultPackId({ documentName: "PrototypeToken", _actor: { prototypeToken: { _ownRing: "csRingsArmor2x" } } });`,
    sbDef
  );
  assert.equal(sbDef.rProto, "csRingsArmor2x");
  assert.equal(sbDef.rMissingProto, "coreSteel");
  assert.equal(sbDef.rPrototypeSheet, "coreSteel");

  // 5. SettingsConfig core.dynamicTokenRing enhances select with source groups and gallery button (showDefault: false)
  assert.match(mainSrc, /function enhanceWorldRingSetting\(app, element\)/);
  assert.match(mainSrc, /Hooks\.on\("renderSettingsConfig"/);
  assert.match(mainSrc, /Hooks\.on\("closeSettingsConfig"/);
  assert.match(gallerySrc, /if \(this\._ctx\.showDefault !== false\)/);
});
