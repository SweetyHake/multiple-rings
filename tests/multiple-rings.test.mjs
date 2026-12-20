import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mainSrc = fs.readFileSync(path.join(__dirname, "../scripts/main.js"), "utf8");

test("multiple-rings: waitForVideoFrameReady cancels rVFC and guards settled", () => {
  assert.match(mainSrc, /let rvfcId = null;/);
  assert.match(mainSrc, /vid\.cancelVideoFrameCallback\(rvfcId\)/);
  assert.match(mainSrc, /if \(!settled && vid\.readyState >= 2 && !vid\.seeking\) done\(\);/);
});

test("multiple-rings: applySubjectVideo clears loadingSrc on early bail and guards invalid cloneTexture", () => {
  // Invalid cloneTexture must not assign null/destroyed texture or mark owned=true
  assert.match(mainSrc, /if \(textureUsable\(finalTex\)\) \{\s*owned = true;\s*\} else \{\s*if \(finalTex\) releaseVideoTexture\(finalTex\);\s*finalTex = baseTex;\s*\}/);

  // Early exit due to hidden/ring-disabled/destroyed must clear loadingSrc when generation matches
  const matches = mainSrc.match(/st\.loadingSrc = null;\s*if \(owned\) releaseVideoTexture\(finalTex\);\s*return;/g) ?? [];
  assert.ok(matches.length >= 2, "async await guards should clear loadingSrc and release owned textures");

  // releaseSubjectVideoForStatic also clears loadingSrc on matching generation
  assert.match(mainSrc, /Promise\.resolve\(loadFn\(targetSrc\)\)\.then\(\(staticTex\) => \{\s*if \(st\.generation !== gen\) return;\s*st\.loadingSrc = null;/);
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
});

test("multiple-rings: retryInject clears both timers on stop()", () => {
  const start = mainSrc.indexOf("function retryInject");
  const end = mainSrc.indexOf('Hooks.on("renderTokenConfig"');
  const body = mainSrc.slice(start, end);
  assert.match(body, /clearTimeout\(stopTimer\)/);
  assert.match(body, /clearTimeout\(retryTimer\)/);
  assert.match(body, /if \(app\?\.rendered === false\) return;/);
});

/* ---- behavioural: run the real waitForVideoFrameReady against a fake <video> ---- */
function loadWaitForVideoFrameReady(video) {
  const start = mainSrc.indexOf("function waitForVideoFrameReady");
  const end = mainSrc.indexOf("function ensureVideoPlaying");
  assert.ok(start > 0 && end > start);
  const timers = [];
  const sandbox = {
    game: { video: { getVideoSource: () => video } },
    setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimeout: (t) => { if (t) t.cleared = true; },
    result: null
  };
  vm.runInNewContext(`${mainSrc.slice(start, end)}\nresult = waitForVideoFrameReady;`, sandbox);
  return { fn: sandbox.result, timers };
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
  const { fn, timers } = loadWaitForVideoFrameReady(video);
  const p = fn({}, 500);
  assert.equal(video.rvfcCallbacks.length, 1);
  assert.ok(video.listenerCount() >= 4);
  video.readyState = 2; video.seeking = false;
  video.emit("canplay");
  await p;
  assert.deepEqual(video.cancelled, [video.rvfcCallbacks[0].id]);
  assert.equal(video.listenerCount(), 0);
  assert.equal(timers.every(t => t.cleared), true);
});

test("waitForVideoFrameReady (behaviour): late rVFC after settle is a no-op (resolves once)", async () => {
  const video = fakeVideo();
  const { fn } = loadWaitForVideoFrameReady(video);
  let resolved = 0;
  const p = fn({}, 500).then(() => { resolved++; });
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

test("waitForVideoFrameReady (behaviour): timeout path cancels rVFC and removes listeners", async () => {
  const video = fakeVideo();
  const { fn, timers } = loadWaitForVideoFrameReady(video);
  const p = fn({}, 500);
  const timeout = timers.find(t => t.ms === 500);
  assert.ok(timeout);
  timeout.fn();
  await p;
  assert.deepEqual(video.cancelled, [video.rvfcCallbacks[0].id]);
  assert.equal(video.listenerCount(), 0);
});

test("waitForVideoFrameReady (behaviour): already-ready video resolves immediately without listeners; no rVFC support is fine", async () => {
  const ready = fakeVideo();
  ready.readyState = 4; ready.seeking = false;
  await loadWaitForVideoFrameReady(ready).fn({}, 500);
  assert.equal(ready.rvfcCallbacks.length, 0);
  assert.equal(ready.listenerCount(), 0);

  const noRvfc = fakeVideo({ withRvfc: false });
  const { fn } = loadWaitForVideoFrameReady(noRvfc);
  const p = fn({}, 500);
  noRvfc.readyState = 3; noRvfc.seeking = false;
  noRvfc.emit("loadeddata");
  await p;
  assert.equal(noRvfc.listenerCount(), 0);
});