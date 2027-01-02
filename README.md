# CC Corners

Control Center corner radius customization, iOS 18-style module blur, and optional background blur for `jinsb` (v1.6.0).
Source: `https://prodana00-sys.github.io/control-center-setting-v1/repo.json`

## What It Does

`CC Corners` adjusts corner radii and curves on Control Center modules, replaces Liquid Glass plates/effects with classic `UIBlurEffect` layers when enabled, keeps vertical sliders aligned with their tile bounds, and adds a single backdrop layer behind Control Center with zeroing/reset logic on close. Layout and tap reapplication hooks are built directly into the tweak (no toggle in settings).

## Settings & Features

- **Enabled** (`enabled`, default: `true`) — Master on/off switch for the tweak; turning it off rolls back tracked changes and removes injected blur views.
- **Round buttons, %** (`radius`, default: `100`) — Corner radius percentage for small round buttons and toggles.
- **Capsules (focus), %** (`capsuleRadius`, default: `100`) — Corner radius percentage for capsule-shaped controls (such as Focus rows/pills).
- **Brightness / volume, %** (`verticalRadius`, default: `45`) — Corner radius percentage for vertical sliders; full-height layers and masks follow the tile while partial fills stay clipped without step artifacts.
- **Large modules, %** (`largeRadius`, default: `40`) — Corner radius percentage for large tiles (including Now Playing / media containers, while keeping inner controls safe).
- **Continuous corners** (`continuous`, default: `true`) — Uses continuous (`squircle`) corner curves when radius is below `99%`, switching to circular at `99–100%`.
- **Clip content** (`clip`, default: `true`) — Enables `masksToBounds` on rounded layers so inner content stays inside the module shape.
- **Set Liquid Glass shape** (`glass`, default: `true`) — Applies matching `UICornerConfiguration` radii when available on glass-capable views.
- **iOS 18 blur instead of glass** (`ios18Blur`, default: `false`) — Swaps or covers glass renderers and expanded panel cards with reusable `UIVisualEffectView` blur layers.
- **Blur: 0 ultra thin, 1 thin, 2 regular** (`material`, default: `1`) — Selects the dark blur material style (`16` / `17` / `18`) used for module and panel replacements.
- **Background blur** (`bgBlurEnabled`, default: `false`) — Inserts a single `UIVisualEffectView` backdrop inside `SBControlCenterWindow` and resets it on close/rollback to avoid lingering blur.
- **Background blur style: 0 ultra thin, 1 thin, 2 regular, 3 dark** (`bgBlurStyle`, default: `0`) — Chooses the blur style for the full-window Control Center backdrop.
- **Background dimming, %** (`bgDim`, default: `15`, range `0–70`) — Adds a dark tint overlay inside the backdrop's `contentView`.
- **Debug log** (`debug`, default: `false`) — Logs one-time diagnostics (`start`, `ok`, `panel`, `background`, `probe`, `err`) when enabled.

## Repository Structure

- `packages/CCCorners/`: the `jinsb` tweak (`package.json`, `tweak.js`, optional `icon.png`)
- `build.py`: validates `packages/`, builds `public/` with `jinsb`'s `make_source.py`
- `theos/`: optional Logos skeleton (jailbreak only)
- `repo.example.json`: shape of the generated index

## Notes

- Bump `version` in `packages/CCCorners/package.json` on every release; otherwise `jinsb` will not offer an update.
- Turn the tweak off and respring before updating.
- Keep competing Control Center blur tweaks (such as `ccblurrestore`) disabled while testing.
- Private UIKit / Control Center class names and transition hooks can vary across iOS builds.
