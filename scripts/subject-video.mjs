/* ------------------------------------------------------------------ */
/* Native animated video subjects inside Dynamic Token Rings          */
/* ------------------------------------------------------------------ */

import {
  MODULE_ID,
  SUBJECT_VIDEO_FLAG_PATH,
  TOKEN_SUBJECT_VIDEO_FLAG_PATH,
  actorOf,
  previewOrigDoc,
  resolveEffectOverride,
  hasVideoExtension,
  hasStoredModuleFlag,
  writeForcedDeletionFlag
} from "./payload-rewrite.mjs";

const subjectVideoState = new WeakMap(); // Token -> { src, loadingSrc, texture, owned, generation }
const activeSubjectVideoTokens = new Set(); // live Tokens holding an owned subject video texture
const borrowedByTexture = new WeakMap(); // PIXI.Texture -> Set<Token> borrowing it (owned: false)
const autoplayBlockedVideos = new WeakSet(); // <video> elements whose direct muted play() was rejected while locked
const transitionRetryTimers = new WeakMap(); // Token -> timeout id waiting for __empyreaTransition to finish

function isInEmpyreaTransition(mesh) {
  return Boolean(mesh?.texture?.baseTexture?.__empyreaTransition);
}

function clearTransitionRetry(token) {
  if (!token) return;
  const tid = transitionRetryTimers.get(token);
  if (tid !== undefined) {
    clearTimeout(tid);
    transitionRetryTimers.delete(token);
  }
}

function scheduleTransitionRetry(ring, token, attempt = 0) {
  // Poll every 50ms for the first 1s (snappy on normal transitions), then every
  // 100ms up to 11s total to cover Empyrea's 4.5s cold-load / 2-step transitions.
  if (!token || token.destroyed || !ring || attempt >= 120) return;
  if (transitionRetryTimers.has(token)) return;
  const delay = attempt < 20 ? 50 : 100;
  const tid = setTimeout(() => {
    transitionRetryTimers.delete(token);
    if (token.destroyed || !token.mesh || token.mesh.destroyed) return;
    if (isInEmpyreaTransition(token.mesh)) {
      scheduleTransitionRetry(ring, token, attempt + 1);
      return;
    }
    applySubjectVideo(ring, token.mesh);
  }, delay);
  transitionRetryTimers.set(token, tid);
}

function registerBorrower(texture, token) {
  if (!texture || !token) return;
  let set = borrowedByTexture.get(texture);
  if (!set) { set = new Set(); borrowedByTexture.set(texture, set); }
  set.add(token);
}

function unregisterBorrower(texture, token) {
  if (!texture || !token) return;
  const set = borrowedByTexture.get(texture);
  if (set) {
    set.delete(token);
    if (!set.size) borrowedByTexture.delete(texture);
  }
}

export function textureUsable(tex) {
  const bt = tex?.baseTexture;
  return !!bt && bt.valid && !bt.destroyed && !!bt.resource?.source;
}

/**
 * Own video subject path stored directly on `doc._source` (`.webm` / `.mp4` / etc.).
 * Reads `_source` first so config forms never persist an ActiveEffect-injected flag.
 */
export function getOwnSubjectVideo(doc) {
  if (!doc) return "";
  const src = doc._source ?? doc;
  const raw = foundry.utils.getProperty(src, SUBJECT_VIDEO_FLAG_PATH);
  return typeof raw === "string" ? raw.trim() : "";
}

/**
 * Effective video subject path for rendering / derived data:
 * AE override > explicit static `_source.ring.subject.texture` > own `subjectVideo` flag.
 */
export function getEffectiveSubjectVideo(doc, { aeActor = undefined } = {}) {
  if (!doc) return "";
  const actor = aeActor !== undefined ? aeActor : actorOf(doc);
  const ae = resolveEffectOverride(
    actor,
    k => k === SUBJECT_VIDEO_FLAG_PATH || k === TOKEN_SUBJECT_VIDEO_FLAG_PATH
  );
  if (ae !== undefined) return ae;
  // An explicit static subject texture on `_source` takes precedence over a stale own flag.
  const srcStatic = doc._source?.ring?.subject?.texture;
  if (typeof srcStatic === "string" && srcStatic.trim()) return "";
  // Read `_source` first so an expired/disabled `token.flags.*` AE mutation in
  // memory does not linger before `token.prepareData()` runs.
  const src = doc._source ?? doc;
  const raw = foundry.utils.getProperty(src, SUBJECT_VIDEO_FLAG_PATH);
  return typeof raw === "string" ? raw.trim() : "";
}

export function hasSubjectVideoState(token) {
  return !!token && subjectVideoState.has(token);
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
  const tracked = borrowedByTexture.get(texture);
  if (tracked) {
    for (const c of [...tracked]) {
      if (!c || c.destroyed || subjectVideoState.get(c)?.texture !== texture) {
        tracked.delete(c);
        continue;
      }
      if (c !== excludeToken) return c;
    }
  }
  const directPreview = excludeToken?._preview;
  if (directPreview && directPreview !== excludeToken && !directPreview.destroyed
    && subjectVideoState.get(directPreview)?.texture === texture) {
    return directPreview;
  }
  for (const list of [canvas.tokens?._configPreview?.children, canvas.tokens?.preview?.children]) {
    if (!list) continue;
    for (const c of list) {
      if (!c || c === excludeToken || c.destroyed) continue;
      if (subjectVideoState.get(c)?.texture === texture) return c;
    }
  }
  return null;
}

/**
 * Destroy an owned video texture, or transfer ownership to an open preview
 * clone borrowing it so the preview never points at a destroyed BaseTexture.
 */
function releaseOrTransferVideoTexture(texture, excludeToken) {
  if (!texture) return;
  const borrower = findPreviewBorrower(texture, excludeToken);
  if (borrower) {
    unregisterBorrower(texture, borrower);
    const bst = subjectVideoState.get(borrower);
    if (bst) {
      bst.owned = true;
      activeSubjectVideoTokens.add(borrower);
    }
  } else {
    releaseVideoTexture(texture);
  }
}

export function destroySubjectVideo(token) {
  if (!token) return;
  clearTransitionRetry(token);
  activeSubjectVideoTokens.delete(token);
  const st = subjectVideoState.get(token);
  if (!st) return;
  st.generation = (st.generation ?? 0) + 1;
  st.loadingSrc = null;
  const oldTex = st.texture;
  if (oldTex && !st.owned) {
    unregisterBorrower(oldTex, token);
    if (token.mesh && !token.mesh.destroyed && token.mesh.texture === oldTex) {
      token.mesh.texture = (textureUsable(token.texture) && token.texture !== oldTex)
        ? token.texture
        : (globalThis.PIXI?.Texture?.EMPTY ?? token.mesh.texture);
    }
  }
  if (st.owned && oldTex) {
    // Detach mesh before destroying BaseTexture so TokenRing#clear() never leaves
    // token.mesh.texture pointing at a destroyed GPU resource.
    if (token.mesh && !token.mesh.destroyed && token.mesh.texture === oldTex
      && !findPreviewBorrower(oldTex, token)) {
      token.mesh.texture = (textureUsable(token.texture) && token.texture !== oldTex)
        ? token.texture
        : (globalThis.PIXI?.Texture?.EMPTY ?? token.mesh.texture);
    }
    releaseOrTransferVideoTexture(oldTex, token);
  }
  st.src = null;
  st.texture = null;
  st.owned = false;
}

export function destroyAllSubjectVideos() {
  // Loop while non-empty so ownership transferred to a borrowing preview during
  // teardown is also released cleanly instead of being silently dropped by clear().
  while (activeSubjectVideoTokens.size) {
    const [token] = activeSubjectVideoTokens;
    destroySubjectVideo(token);
  }
}

export function preloadSceneSubjectVideos() {
  const loadFn = foundry.canvas?.loadTexture;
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

export function waitForVideoFrameReady(texture, timeoutMs = 500) {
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
    if (!vid.paused) return;
    if (game.video?.locked && autoplayBlockedVideos.has(vid) && hasPendingVideo(vid)) return;

    const hasDuration = Number.isFinite(vid.duration) && vid.duration > 0;
    const shouldRandomize = randomize && token?.document?.getFlag?.("core", "randomizeVideo") !== false;
    const didRandomize = shouldRandomize && hasDuration && vid.currentTime === 0;
    const offset = didRandomize ? Math.random() * vid.duration : vid.currentTime;
    if (didRandomize) {
      vid.currentTime = Math.min(Math.max(offset, 0), vid.duration);
    }
    const playOpts = (hasDuration && Number.isFinite(offset)) ? { volume: 0, offset } : { volume: 0 };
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
          Promise.resolve(game.video.play(vid, playOpts)).catch(() => { /* noop */ });
        }
      });
    } else if (vid.paused && game.video?.locked && !hasPendingVideo(vid) && typeof game.video?.play === "function") {
      autoplayBlockedVideos.add(vid);
      Promise.resolve(game.video.play(vid, playOpts)).catch(() => { /* noop */ });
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
 * load the static image first and only destroy the old video texture once
 * `mesh.texture` has been swapped onto the static image.
 */
function releaseSubjectVideoForStatic(ring, token, mesh, { skipSync = false } = {}) {
  if (isInEmpyreaTransition(mesh)) {
    scheduleTransitionRetry(ring, token);
    return;
  }
  const st = subjectVideoState.get(token);
  const meshHasTrackedVideo = Boolean(st?.texture && mesh.texture === st.texture);
  const meshHasLoadingVideo = Boolean(
    st?.loadingSrc && mesh.texture && mesh.texture !== token.texture
    && (mesh.texture === foundry.canvas?.getTexture?.(st.loadingSrc)
      || Boolean(game.video?.getVideoSource?.(mesh.texture)))
  );
  if (!st || (!meshHasTrackedVideo && !meshHasLoadingVideo)) {
    destroySubjectVideo(token);
    return;
  }
  const doc = token.document;
  const targetSrc = doc?.ring?.subject?.texture || doc?.texture?.src || null;
  const cachedStatic = (targetSrc && !hasVideoExtension(targetSrc))
    ? foundry.canvas?.getTexture?.(targetSrc)
    : null;
  if (textureUsable(cachedStatic)) {
    mesh.texture = cachedStatic;
    destroySubjectVideo(token);
    if (!skipSync) syncRingAfterVideoTexture(ring, token, mesh);
    return;
  }
  const loadFn = foundry.canvas?.loadTexture;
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
    if (isInEmpyreaTransition(token.mesh)) {
      scheduleTransitionRetry(ring, token);
      return;
    }
    if (textureUsable(staticTex)) token.mesh.texture = staticTex;
    destroySubjectVideo(token);
    syncRingAfterVideoTexture(ring, token, token.mesh);
  }).catch(() => {
    if (st.generation !== gen) return;
    st.loadingSrc = null;
    if (token.destroyed) return;
    if (token.mesh && !token.mesh.destroyed && isInEmpyreaTransition(token.mesh)) {
      scheduleTransitionRetry(ring, token);
      return;
    }
    if (token.mesh && !token.mesh.destroyed && textureUsable(token.texture) && token.texture !== st.texture) {
      token.mesh.texture = token.texture;
    }
    destroySubjectVideo(token);
  });
}

export function applySubjectVideo(ring, mesh, { skipSync = false } = {}) {
  const token = ring?.token;
  mesh ??= token?.mesh;
  if (!token || token.destroyed || !mesh || mesh.destroyed || !token.document?.ring?.enabled) {
    destroySubjectVideo(token);
    return;
  }

  const doc = token.document;
  // For TokenConfig preview clones, read non-editable `hidden` and live actor/delta
  // effects from the original document while keeping unsaved form edits on `doc._source`.
  const origDoc = previewOrigDoc(token);
  // Keep derived doc.ring.subject.texture aligned with current AE/visibility state
  // even when an ActiveEffect was removed/disabled/expired without TokenDocument#reset().
  applyDerivedSubjectVideo(doc, { origDoc });
  // Do not spin up a hardware video decoder for tokens hidden from non-GM players.
  if ((doc.hidden || origDoc?.hidden) && !game.user?.isGM) {
    releaseSubjectVideoForStatic(ring, token, mesh, { skipSync });
    return;
  }

  const aeActor = origDoc ? actorOf(origDoc) : undefined;
  const videoPath = getEffectiveSubjectVideo(doc, { aeActor });

  // Case 1: explicit subject video flag (`flags.multiple-rings.subjectVideo`)
  if (videoPath && hasVideoExtension(videoPath)) {
    // Ephemeral transition targetToken: never clone a dedicated video decoder for it.
    if (isTransientTransitionToken(token)) {
      const cachedVideo = foundry.canvas?.getTexture?.(videoPath);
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
    if (st.src === videoPath && textureUsable(st.texture)) {
      if (st.loadingSrc) {
        st.generation = (st.generation ?? 0) + 1;
        st.loadingSrc = null;
      }
      if (isInEmpyreaTransition(mesh)) {
        scheduleTransitionRetry(ring, token);
        return;
      }
      ensureVideoPlaying(token, st.texture);
      if (mesh.texture !== st.texture) {
        mesh.texture = st.texture;
        if (!skipSync) syncRingAfterVideoTexture(ring, token, mesh);
      }
      return;
    }
    if (st.loadingSrc === videoPath) return;

    // Preview clone (TokenConfig / drag preview): synchronously borrow the original
    // token's already-playing video texture so opening TokenConfig never flashes.
    const origSt = token._original ? subjectVideoState.get(token._original) : null;
    if (origSt && origSt.src === videoPath && textureUsable(origSt.texture)) {
      if (isInEmpyreaTransition(mesh)) {
        scheduleTransitionRetry(ring, token);
        return;
      }
      const prevOwned = st.owned;
      const prevTex = st.texture;
      if (prevTex && !prevOwned) unregisterBorrower(prevTex, token);
      st.generation = (st.generation ?? 0) + 1;
      st.loadingSrc = null;
      st.src = videoPath;
      st.texture = origSt.texture;
      st.owned = false;
      registerBorrower(origSt.texture, token);
      activeSubjectVideoTokens.delete(token);
      ensureVideoPlaying(token, origSt.texture);
      if (mesh.texture !== origSt.texture) {
        mesh.texture = origSt.texture;
        if (!skipSync) syncRingAfterVideoTexture(ring, token, mesh);
      }
      if (prevOwned && prevTex && prevTex !== origSt.texture) {
        releaseOrTransferVideoTexture(prevTex, token);
      }
      return;
    }

    const gen = ++st.generation;
    st.loadingSrc = videoPath;

    const cachedBase = foundry.canvas?.getTexture?.(videoPath);
    let swappedCachedBase = false;
    if (textureUsable(cachedBase) && mesh.texture !== cachedBase && !isInEmpyreaTransition(mesh)) {
      mesh.texture = cachedBase;
      swappedCachedBase = true;
      if (!skipSync) syncRingAfterVideoTexture(ring, token, mesh);
    }

    const restoreCachedBaseIfStranded = () => {
      if (!swappedCachedBase || token.destroyed || !token.mesh || token.mesh.destroyed) return;
      if (token.mesh.texture !== cachedBase || isInEmpyreaTransition(token.mesh)) return;
      const fallbackTex = textureUsable(st.texture) ? st.texture
        : (textureUsable(token.texture) ? token.texture : null);
      if (fallbackTex && fallbackTex !== cachedBase) {
        token.mesh.texture = fallbackTex;
        syncRingAfterVideoTexture(ring, token, token.mesh);
      }
    };

    const loadFn = foundry.canvas?.loadTexture;
    if (typeof loadFn !== "function") {
      st.loadingSrc = null;
      restoreCachedBaseIfStranded();
      return;
    }

    const tokenInvalid = () => token.destroyed
      || !token.mesh
      || token.mesh.destroyed
      || !token.document?.ring?.enabled
      || ((token.document.hidden || origDoc?.hidden) && !game.user?.isGM);

    Promise.resolve(loadFn(videoPath)).then(async (baseTex) => {
      if (st.generation !== gen) return;
      if (tokenInvalid()) {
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
      const bail = ({ restoreMesh = false } = {}) => {
        if (st.generation === gen) {
          st.loadingSrc = null;
          if (restoreMesh) restoreCachedBaseIfStranded();
        }
        if (owned) releaseVideoTexture(finalTex);
      };
      if (st.generation !== gen || tokenInvalid()) return bail();

      // Start playback & seek off-screen first, then wait until a frame is
      // decoded before swapping mesh.texture so the token never blinks blank.
      ensureVideoPlaying(token, finalTex);
      await waitForVideoFrameReady(finalTex);
      if (st.generation !== gen || tokenInvalid() || !textureUsable(finalTex)) {
        return bail({ restoreMesh: !tokenInvalid() });
      }

      if (isInEmpyreaTransition(token.mesh)) {
        // Defer committing while an external Empyrea transition owns mesh.texture
        // and retry once the transition clears so the video update is never lost.
        scheduleTransitionRetry(ring, token);
        return bail();
      }

      // Read current ownership/texture at commit time (not before awaits) because
      // an original token may have transferred ownership of a borrowed texture to
      // this preview while the new video was loading.
      const curOwned = st.owned;
      const curTex = st.texture;
      finalTex.baseTexture?.update?.();
      if (curTex && !curOwned) unregisterBorrower(curTex, token);
      st.loadingSrc = null;
      st.src = videoPath;
      st.texture = finalTex;
      st.owned = owned;
      if (owned) activeSubjectVideoTokens.add(token);
      else activeSubjectVideoTokens.delete(token);
      token.mesh.texture = finalTex;
      if (curOwned && curTex && curTex !== finalTex) {
        releaseOrTransferVideoTexture(curTex, token);
      }
      syncRingAfterVideoTexture(ring, token, token.mesh);
    }).catch((err) => {
      if (st.generation === gen) {
        st.loadingSrc = null;
        restoreCachedBaseIfStranded();
      }
      console.warn(`${MODULE_ID} | failed to load subject video "${videoPath}"`, err);
    });
    return;
  }

  // Case 2: video placed directly in `texture.src` with no explicit OR inferred static subject
  const hasDistinctStatic = Boolean(doc._source?.ring?.subject?.texture)
    || (doc.ring?.subject?.texture && doc.ring.subject.texture !== doc.texture?.src);
  if (token.isVideo && textureUsable(token.texture) && !hasDistinctStatic) {
    if (isInEmpyreaTransition(mesh)) {
      scheduleTransitionRetry(ring, token);
      return;
    }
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

  releaseSubjectVideoForStatic(ring, token, mesh, { skipSync });
}

export function applyDerivedSubjectVideo(doc, { origDoc = undefined } = {}) {
  if (!doc?.ring?.enabled || !doc.ring.subject) return;
  const liveOrig = origDoc !== undefined ? origDoc : previewOrigDoc(doc);
  // Never expose hidden token subject videos to non-GM clients during core's Token#_draw.
  const hiddenNonGm = doc.documentName === "Token" && Boolean(doc.hidden || liveOrig?.hidden) && !game.user?.isGM;
  const aeActor = liveOrig ? actorOf(liveOrig) : undefined;
  const sv = hiddenNonGm ? "" : getEffectiveSubjectVideo(doc, { aeActor });
  if (sv && hasVideoExtension(sv)) {
    doc.ring.subject.texture = sv;
  } else if (doc.ring.subject.texture && hasVideoExtension(doc.ring.subject.texture)) {
    // Restore core's explicit static or inferred/default subject texture when a video
    // flag or AE was removed/disabled/expired without triggering TokenDocument#reset().
    const srcStatic = doc._source?.ring?.subject?.texture;
    doc.ring.subject.texture = (typeof srcStatic === "string" && srcStatic.trim())
      ? srcStatic
      : (typeof doc._inferRingSubjectTexture === "function" ? doc._inferRingSubjectTexture() : null);
  }
}

export function syncSubjectVideoOnTokenUpdate(t, options) {
  if (!t || t.destroyed || !t.hasDynamicRing || !t.ring || !t.mesh || t.mesh.destroyed) return;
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

/**
 * Upgrade the native `ring.subject.texture` file-picker in TokenConfig /
 * PrototypeTokenConfig to accept video files (.webm/.mp4) and wire `_processFormData`
 * + live config preview updates. Runs independently of `booted` / `featureOK`.
 */
export function enhanceSubjectVideoPicker(app, element, configDocument) {
  try {
    const root = element instanceof HTMLElement ? element : app?.element ?? null;
    if (!root?.querySelector) return false;

    const doc = configDocument(app);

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
          } else if (rawSubj !== undefined) {
            const persistentDoc = app.document ?? app.actor?.prototypeToken ?? null;
            if (hasStoredModuleFlag(persistentDoc, "subjectVideo") || hasStoredModuleFlag(configDocument(app), "subjectVideo")) {
              writeForcedDeletionFlag(submitData, [], "subjectVideo", false);
            }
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
      // Set initial value without triggering AbstractFormInputElement's setter
      // (which synchronously dispatches `input` + `change` and runs _previewChanges).
      try {
        if (typeof subjectPicker._setValue === "function") {
          subjectPicker._setValue(currentVideo);
          subjectPicker._refresh?.();
        } else {
          subjectPicker.setAttribute("value", currentVideo);
          if ("_value" in subjectPicker) subjectPicker._value = currentVideo;
          const inner = subjectPicker.querySelector?.("input");
          if (inner) inner.value = currentVideo;
        }
      } catch {
        subjectPicker.setAttribute("value", currentVideo);
      }
    }
    const ringEnabledEl = root.querySelector('[name="ring.enabled"]');
    const ringEnabled = ringEnabledEl ? Boolean(ringEnabledEl.checked) : Boolean(doc?.ring?.enabled);
    const effectiveSubject = String(subjectPicker.value || subjectPicker.getAttribute?.("value") || "").trim();
    root.querySelector(".texture-src-warning")?.toggleAttribute("hidden", !(ringEnabled && effectiveSubject));
    if (!subjectPicker.__mringsVideoBound) {
      subjectPicker.__mringsVideoBound = true;
      let pickSeq = 0;
      subjectPicker.addEventListener("change", () => {
        const seq = ++pickSeq;
        setTimeout(() => {
          if (seq !== pickSeq) return;
          // PrototypeTokenConfig has no live canvas preview token; never touch other TokenConfig previews.
          const curDoc = configDocument(app);
          if (app?.isPrototype || (curDoc && curDoc.documentName !== "Token")) return;
          const pickedVal = String(subjectPicker.value ?? "").trim();
          const loadFn = foundry.canvas?.loadTexture;
          const previewToken = app?._preview?.object ?? null;
          const targetId = curDoc?.id ?? null;
          const candidates = previewToken
            ? [previewToken]
            : (targetId ? (canvas.tokens?._configPreview?.children ?? []).filter(c => c?.document?.id === targetId) : []);
          for (const t of candidates) {
            if (!t || t.destroyed || !t.hasDynamicRing || !t.ring || !t.mesh || t.mesh.destroyed) continue;
            if (pickedVal && !hasVideoExtension(pickedVal) && typeof loadFn === "function") {
              const cached = foundry.canvas?.getTexture?.(pickedVal);
              if (!textureUsable(cached)) {
                Promise.resolve(loadFn(pickedVal)).then((tex) => {
                  if (seq !== pickSeq || String(subjectPicker.value ?? "").trim() !== pickedVal) return;
                  if (t.destroyed || !t.hasDynamicRing || !t.document?.ring?.enabled || !t.ring || !t.mesh || t.mesh.destroyed) return;
                  if (textureUsable(tex)) t.mesh.texture = tex;
                  t.ring.configure(t.mesh);
                }).catch(() => {
                  if (seq === pickSeq && !t.destroyed) t.renderFlags?.set?.({ redraw: true });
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
