# Design reference

The signed-off interface design (owner, 2026-12-11; decisions D21 and D22). The dashboard is built to match these files. They are a reference, not shipped code: the real interface lives in the Worker's static assets.

| File | What it is |
|---|---|
| `reference/structure.js`, `structure.css` | Every page, tab, state and action, with the exact wording. Plain on purpose. It reads two data objects (`window.__ME__`, `window.__POD__`) that are not in this repo, because they held real accounts' public data. |
| `reference/effects.js`, `effects.css` | The design layer shared by all themes: theme and mode switching, the background canvas (pointer, click, scroll and mode as inputs), page-arrival choreography, count-up, sliding markers for menu and tabs, chart fill on scroll, loading bar, the Sync progress state, toast timer. |
| `reference/themes/riso.*` | **Riso** (default; opens dark since the owner's change of 2026-12-13): two-ink dithered print meets 8-bit. Hard outlines, block shadows, pixel headline type, stepped motion; every change of state passes through a dither screen. |
| `reference/themes/ember.*` | **Ember** (opens dark): smoked amber glass over hexagon cells lit by an aurora, a molten rim travelling round each panel. |
| `reference/themes/tide.*` | **Tide** (opens dark): frosted glass on folding silk, soft radii, tiles that tilt to the pointer. |

Each theme is one CSS file scoped by `html[data-variant]` with a dark and a light token set, and one fragment shader.

## Rules the build keeps
- Text and anything readable always sits on a surface, never straight on the moving background. Text colours are neutral; a theme's colour lives in borders, marks, charts and the background.
- Drawers, dialogs and toasts have a near-solid surface.
- Reduced-motion setting: no animation, one still background frame. No WebGL: a flat ground colour.
- Timings: ease `cubic-bezier(.22,1,.36,1)`, 250 ms in, 150 ms out, overshoot `cubic-bezier(.34,1.35,.64,1)`.

## Assets and their licences
- **Icons:** Keyline Icons, MIT. Only the icons in use are copied in, with the licence notice.
- **Fonts:** from Fontshare (Array, Supreme, Azeret Mono, Clash Display, Satoshi, Cabinet Grotesk, General Sans) and JetBrains Mono (OFL). The Fontshare families are used with the font maker's permission, given to the project owner (see `THIRD-PARTY-NOTICES.md`); each family is committed with its licence text beside it. Every font stack still falls back to a system face.
- **Backgrounds:** written for this project. Ember's was written from two public preview videos, not from anyone's shader code.
