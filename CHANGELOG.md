# Changelog

## 14.4.1

- Fixed compatibility with Dynamic Active Effects (DAE) in Foundry VTT v13: register `flags.multiple-rings.ringAppearance` as a proper `ValidSpec` instance with `_fieldSpec`, `_label`, `_description`, numeric `forcedMode` (`CONST.ACTIVE_EFFECT_MODES.OVERRIDE`), and `derivedSpecs` entries so opening Active Effects no longer throws `Cannot read properties of undefined (reading 'includes')`.
- Preserved DAE v14 compatibility (`ValidSpec.modeName`, string `"override"` mode, `"final"` phase, dynamic ring options getter).

## 14.4.0

- Isolated top-layer (`config.overlays`) shader colors from dynamic ring effects and added PIXI mesh tint/alpha support.
- Improved Showstopper compatibility and early PIXI batch renderer registration.
- Added per-variant atlas density caps, resize animation stability, and safe rollback on aborted atlas rebuilds.
- Added support for Foundry v14 `token.flags.multiple-rings.ringAppearance` Active Effects and safer token flag persistence.
