# Changelog

## 14.5.1

- Integrated animated video subject selection (`.webm`, `.mp4`, etc.) directly into the native **Subject Texture** (`ring.subject.texture`) file picker in Token and Prototype Token configuration, removing the separate Subject Video row.

## 14.5.0

- Added animated video subject support (`.webm`, `.mp4`, etc.) for Dynamic Token Rings via the new **Subject Video** field (`flags.multiple-rings.subjectVideo`) in Token and Prototype Token configuration, allowing a static portrait in `texture.src` alongside an animated pop-out video subject inside any dynamic ring.
- Fixed video playback when a video is assigned directly to `texture.src` with Dynamic Token Ring enabled.
- Optimized video lifecycle: synchronous preview texture reuse in TokenConfig (no static portrait flash), in-flight load deduplication, scene preload, and full video decoder cleanup on token destruction and scene teardown.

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
