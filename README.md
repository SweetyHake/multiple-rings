# Multiple Rings

Per-token dynamic token rings for Foundry VTT v14.

Lets every token wear its own dynamic ring from any installed ring pack (core or module-provided). Requires [lib-wrapper](https://foundryvtt.com/packages/lib-wrapper).

![Tokens wearing different dynamic rings](screenshots/tokens-with-different-rings.png)

## Features

- Per-token and prototype ring selector grouped by source, plus a visual **Ring Gallery** with search, source filter, and scaled previews.
- Animated video subjects (`.webm`, `.mp4`, `.m4v`, `.ogv`) directly in the standard **Subject Texture** field.
- Top-layer ring overlays (`config.overlays`) drawn above the token subject.
- Pack-level ring scaling (`config.scale`) without clipping or scaling the portrait.
- Active Effects and DAE support (searchable dropdown in DAE).
- On-demand atlas packing across all scene levels, automatic unloading of unused packs, and local frame caching for fast switching.

## Usage

### Token or actor

Open **Configure Token** (or **Configure Prototype Token**) -> *Appearance* -> **Token Ring**, and pick a ring from the dropdown or the **Ring Gallery** button next to it. Single click previews on the token; double click picks and closes.

Leaving **Token Ring** on **Default** follows:

```
Active Effect -> token -> actor prototype -> world setting
```

![Ring selector in token configuration](screenshots/token-config-ring-select.png)

### Active Effects

| Key | Mode | Value |
|---|---|---|
| `flags.multiple-rings.ringAppearance` (or `token.flags.multiple-rings.ringAppearance`) | Override | ring pack id (empty = default) |

Higher phase wins first (with DAE installed, `token.flags.multiple-rings.ringAppearance` runs in `final` after `flags.*` in `initial`), then higher priority, with later effects winning ties. Disabling or removing the effect restores the previous ring.

### Video subjects

Pick `.webm`, `.mp4`, `.m4v`, or `.ogv` directly in **Subject Texture** (`ring.subject.texture`), or use a video in `texture.src` with Dynamic Token Ring enabled. Video paths are stored in `flags.multiple-rings.subjectVideo` and cleaned up when switching back to a static image.

## Atlas and memory

No settings required (disable the module to return to vanilla behavior).

- Only worn packs and the size variants used on the current scene (all levels) are baked; source images are unloaded right after baking.
- Oversized frames are capped to ~512px per grid cell for the tokens wearing them and re-bake higher if a larger token arrives.
- Cropped frames are cached locally in IndexedDB and prefetched on gallery hover so ring switching takes ~20 to 50 ms without flashing the default ring.
- Unused packs unload automatically. If the atlas runs out of room, packs scale down together (100% to 10%, world ring stays at 50% or above) and recover once space frees up.

## For pack authors

### Top-layer overlays (`config.overlays`)

Draws a third layer above the subject (`ring < subject < top layer`). Add an `overlays` block to your ring sheet JSON keyed by base frame name, pointing into the same sheet or a separate `image`:

```json
"config": {
  "overlays": {
    "dnd5e-med": { "frame": {"x": 0, "y": 1024, "w": 512, "h": 512} },
    "dnd5e-lrg": { "image": "overlays.webp", "frame": {"x": 0, "y": 0, "w": 1024, "h": 1024} }
  }
}
```

Core ignores `config.overlays`, so packs remain valid without this module. Overlays inherit token filters, tint, alpha, and ring scale while ignoring dynamic ring color and pulse effects.

### Ring scale (`config.scale`)

```json
"config": { "scale": 2 }
```

Scales the ring, background, and overlay (`0.1` to `10`, default `1`) relative to the token without changing the subject portrait. Also applied to Ring Gallery thumbnails.

## Macros and console API

```js
// Read, set, or reset a token's ring
token.document.getFlag("multiple-rings", "ringAppearance");
await token.document.update({ "flags.multiple-rings.ringAppearance": "coreBronze" });
await token.document.update({ "flags.multiple-rings.ringAppearance": "" });

// Set a video subject (automatically stored in flags.multiple-rings.subjectVideo)
await token.document.update({ "ring.subject.texture": "tokens/hero-idle.webm" });

// Console API (game.modules.get("multiple-rings").api / window.MultipleRings)
MultipleRings.status();            // atlas fill, per-pack scales, caps, and variants
MultipleRings.packs();             // per-pack array from status()
MultipleRings.openGallery();       // open the Ring Gallery (applies to controlled tokens)
await MultipleRings.retryFailed(); // retry failed packs without reload
await MultipleRings.evictNow();    // unload unused packs now
await MultipleRings.replan();      // re-plan and rebuild the atlas
```
