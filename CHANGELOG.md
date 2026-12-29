# Changelog

## 14.6.0

- Add visual **Ring Gallery** (`ApplicationV2`) with search, source filtering, scaled 128px WebP thumbnails cached in IndexedDB, light/dark themes, multi-window support, auto-scroll to the active ring, and standalone controlled-token application via `MultipleRings.openGallery()`
- Add lossless IndexedDB cropped frame-strip cache with hover prefetch and retired-atlas blitting for near-instant ring switching without flashing the world default ring
- Modularize codebase into focused ES modules (`payload-rewrite.mjs`, `subject-video.mjs`, `ring-cache.mjs`, `ring-gallery.mjs`) and simplify atlas packing and cleanup
- Harden Active Effects / DAE resolution, Foundry v14 `ClientDatabaseBackend` payload rewriting, overlay atlas retry/eviction, preview clone sync, and unregistered pack handling
- Expand unit test coverage (54 tests) and refresh `README.md` with updated screenshots

## 14.5.3

- Optimize `syncSceneTokenRings` during effect duration checks by skipping tokens without ring-modifying ActiveEffects

## 14.5.2

- Cancel pending `requestVideoFrameCallback` when video readiness resolves or times out
- Clear `loadingSrc` reliably on generation mismatch, teardown, or load error
- Add unit tests covering video subject lifecycle and frame readiness

## 14.5.1

- Wait for decoded video frames (`waitForVideoFrameReady`) before swapping token subject textures so animated video subjects never blink blank on load
- Migrate all core and video ring wrappers exclusively to `libWrapper` and move `lib-wrapper` to required dependencies

## 14.5.0

- Added native animated video subject support (`.webm`, `.mp4`, `.m4v`, `.ogv`) directly in the standard **Subject Texture** (`ring.subject.texture`) picker in Token and Prototype Token configuration, transparently storing video paths in `flags.multiple-rings.subjectVideo` at the `ClientDatabaseBackend` layer before server `IMAGE` validation.
- Added compatibility with third-party token/appearance workflows (such as `SUtils` and `Showstopper`) via `PrototypeToken` derived data and ActiveEffect-aware subject video resolution.
- Fixed video playback when a video is assigned directly to `texture.src` with Dynamic Token Ring enabled.
- Hardened video lifecycle: preview texture borrowing and ownership transfer, muted autoplay fallback with `game.video.pending` pruning, level/visibility-scoped scene preloading, transition-token handling, and full video decoder cleanup on token destruction and scene teardown.
- Optimized ring atlas lookups and variant caching (`ringRegistryByPack`, `bakedVariantsCache`, and per-token scale caps).

## 14.4.2

- Fixed token rings disappearing or shifting when switching between scene levels in Foundry VTT v14: kept atlas budgets scoped to all levels of the active scene, synchronized token ring UVs and shaders immediately on atlas commits, and populated all `PIXI.Assets` / `promiseCache` aliases so level switches and scene preloads no longer trigger 404 fetches for the virtual spritesheet.
- Hardened atlas generation swaps, rollbacks, `activateFlow()` retries, retired texture cleanup, and third-party `CONFIG.Token.ring` coexistence, and filtered non-Token children from `canvas.tokens.preview`.
- Resolved `TokenDocument` without touching deprecated `TokenDocument#document` (Midi-QOL 14.6.9+ compatibility).

## 14.4.1

- Fixed compatibility with Dynamic Active Effects (DAE) in Foundry VTT v13: register `flags.multiple-rings.ringAppearance` as a proper `ValidSpec` instance with `_fieldSpec`, `_label`, `_description`, numeric `forcedMode` (`CONST.ACTIVE_EFFECT_MODES.OVERRIDE`), and `derivedSpecs` entries so opening Active Effects no longer throws `Cannot read properties of undefined (reading 'includes')`.
- Preserved DAE v14 compatibility (`ValidSpec.modeName`, string `"override"` mode, `"final"` phase, dynamic ring options getter).

## 14.4.0

- Isolated top-layer (`config.overlays`) shader colors from dynamic ring effects and added PIXI mesh tint/alpha support.
- Improved Showstopper compatibility and early PIXI batch renderer registration.
- Added per-variant atlas density caps, resize animation stability, and safe rollback on aborted atlas rebuilds.
- Added support for Foundry v14 `token.flags.multiple-rings.ringAppearance` Active Effects and safer token flag persistence.
