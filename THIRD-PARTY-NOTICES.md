# Third-party notices

The project's own licence is in `LICENSE` (AGPL-3.0-or-later). This file records the
third-party work that ships or is fetched into the running interface, with its licence.

## Icons - Keyline Icons (MIT)

The interface uses icons from Keyline Icons. Only the icons this build actually uses are
included, as path data in `public/app/icons.js`:

    layout-dashboard, git-pull-request, chart-column, settings, sun, moon, check

`bell` (Alerts) and `open-book` (Lessons) were drawn for this project rather than taken from
Keyline Icons, so no further licence applies to them.

Keyline Icons is MIT licensed. The licence text:

    MIT License

    Permission is hereby granted, free of charge, to any person obtaining a copy
    of this software and associated documentation files (the "Software"), to deal
    in the Software without restriction, including without limitation the rights
    to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
    copies of the Software, and to permit persons to whom the Software is
    furnished to do so, subject to the following conditions:

    The above copyright notice and this permission notice shall be included in all
    copies or substantial portions of the Software.

    THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
    IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
    FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
    AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
    LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
    OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
    SOFTWARE.

## Fonts

The font files are **committed**, one folder per family in `public/app/fonts/`, each with
the licence text beside it.

**The seven Fontshare families are used with the font maker's permission, given to the project
owner (confirmed by the owner, 2026-12-14).** The ITF Free Font License text
beside each family is the font maker's published licence, kept for reference; nothing in
this repository relies on it for permission to redistribute the files. JetBrains Mono is a different matter: it is under the SIL Open Font License 1.1,
which does allow redistribution, and its text is beside it.

| Family | Used by | Folder | Licence |
|---|---|---|---|
| Array | Riso (display) | `fonts/array/` | ITF Free Font License 2.0 (17 Aug 2026) text for reference; used with the font maker's permission - `LICENCE.txt` |
| Supreme | Riso (body) | `fonts/supreme/` | as above - `LICENCE.txt` |
| Azeret Mono | Riso (figures) | `fonts/azeret-mono/` | as above - `LICENCE.txt` |
| Clash Display | Ember (display) | `fonts/clash-display/` | as above - `LICENCE.txt` |
| Satoshi | Ember (body) | `fonts/satoshi/` | as above - `LICENCE.txt` |
| Cabinet Grotesk | Tide (display) | `fonts/cabinet-grotesk/` | as above - `LICENCE.txt` |
| General Sans | Tide (body and figures) | `fonts/general-sans/` | as above - `LICENCE.txt` |
| JetBrains Mono | Ember (figures) | `fonts/jetbrains-mono/` | SIL Open Font License 1.1 - `LICENSE.txt` |

The files came from Fontshare's webfont API (the seven ITF families) and the JetBrains
Mono release (OFL). Each licence text was read from the licence holder's own page or
repository on 2026-12-11 and is reproduced beside the faces unmodified, with its source
URL at the top.

`public/app/fonts/<theme>.css` names the faces for one theme; the client asks for the active
theme's stylesheet only, so a theme loads only its own families. Every font stack in
`public/themes/*.css` ends on a system fallback, so the interface is complete even if a
face fails to load.

## Backgrounds

The three background shaders (`public/shaders/*.frag`) were written for this project. They
are not derived from anyone else's shader code: Ember's was written from public preview
videos, as `design/README.md` records.

## Runtime dependencies

None. The interface is plain ES modules and CSS served from this repository: no framework,
no bundler output, no runtime dependency, and no request to any other origin.
