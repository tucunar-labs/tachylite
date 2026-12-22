# Roadmap

A ranked queue of work, so each iteration picks the next item instead of inventing one. Every item has
acceptance criteria and a "verified how" line that says what kind of evidence counts. The honesty rule
from [CONTRIBUTING.md](CONTRIBUTING.md) applies: "tested in happy-dom" and "checked in the real window"
are different claims, and the log should say which one it is.

How to work an item: do the top unblocked one, add tests, run `scripts/ship.sh "message"` (gate, commit,
push, wait for CI), then update this file. If nothing unblocked is left, or progress needs data that only
a real Obsidian can give, stop and say so instead of guessing.

Items marked **blocked: needs reference data** wait for `compat/obsidian-reference.json`, produced by the
dump plugin in `tools/obsidian-dump/` run inside a real Obsidian (steps in its README).

## Ready

### 1. Persisted reading-view folds (done)
- Stored like Obsidian 1.14.4 does (read from the real app with `OBSIDIAN_EVAL`): `localStorage["<appId>-note-fold-<path>"]` =
  `{"folds":[{"from","to"}],"lines":N}`, saved a moment after a fold changes and when the note closes, removed when no fold
  is left, ignored when the note's line count changed. `from` is the 0-based header line. Editor `to` = last hidden line
  (blank lines after the block included); reading-view `to` = `from + 1` for a heading and the line after the item and its
  sub-items for a list item. Restoring only uses `from`, so both modes read each other's saves, and switching mode carries
  the folds over. Not copied: Obsidian wrote `to: 2` for the first list item of one test note, which looks like a quirk.
- "Fold all headings and lists" now folds nested blocks too, like Obsidian (CodeMirror's own skips them).
- Seen in the real window by `scripts/smoke.sh` (step persisted-folds).

### 2. Graph bookmarks (done)
- `{ "type": "graph", "ctime", "title", "options" }` in `bookmarks.json`, exactly as Obsidian 1.14.4 wrote it (read with
  `OBSIDIAN_EVAL`): `options` is the graph settings object (same keys as `graph.json`), a blank title becomes "Untitled Graph".
  "Bookmarks: Bookmark..." on a graph view opens the "Add bookmark" dialog (Title, Bookmark group); the graph's tab menu and
  its new More options menu have "Bookmark...". Opening the bookmark reuses the open graph view (Obsidian does too), applies
  the options and writes them to `graph.json`. Seen in the real window by `scripts/smoke.sh` (step graph-bookmark).
- "Copy screenshot" is now next to "Bookmark..." in the graph's tab header and More options menus (and on the local graph,
  and when Bookmarks is disabled, where `Bookmark...` is now also hidden). It composites the graph canvas onto its container
  background and writes a PNG `ClipboardItem` via `navigator.clipboard.write`, passing the pending `toBlob` promise directly
  so WebKit keeps the click's user gesture. Tested in happy-dom (`ui/test/app.graph-screenshot.test.ts`) and seen in the real
  window by `scripts/smoke.sh` (step `graph-screenshot`, triggered with real `xdotool` key presses and read back from the X
  clipboard with `xclip -selection clipboard -t image/png -o`). Not verified against a real Obsidian 1.14.4 graph menu (exact
  item order, icon and toast wording are unconfirmed guesses; `compat/obsidian-reference.json` only records note menus).
- Checked against the real app while here: Backlinks in document in the editing view sits after the text and its bottom
  padding (inside `.cm-sizer` there, directly in the scroller here), so the position is the same.

### 3. Web viewer and Format converter core plugins (done, verified in real window on Linux)
- **Web viewer (`webviewer`):** enabled/disabled in Settings > Core plugins (off by default, matching `core-plugins.json` and
  Obsidian 1.14.4's reference dump). Opens a `webviewer` tab with a navigation/address bar (Back, Forward, Reload, URL input
  normalizing bare domains to `https://` and loopback hosts to `http://`, rejecting non-http(s) schemes, Open in browser),
  per-tab history, URL state persistence, tab-menu entries (`Open in browser`, `Copy URL`), ribbon icon, and commands
  `webviewer:open` / `webviewer:open-external` (Tachylite's own ids — the reference dump has `webviewer` disabled so it has no
  commands to compare). Pages render inside a sandboxed `<iframe>` (`allow-scripts allow-same-origin allow-forms allow-popups`,
  `referrerpolicy="no-referrer"`), so sites sending `X-Frame-Options` or restrictive CSP `frame-ancestors` refuse to embed and
  need **Open in browser**.
  - Verified how: **tested in happy-dom** (`ui/test/app.webviewer.test.ts`, `ui/test/app.core-plugins-tab.test.ts`,
    `ui/test/styles.contract.test.ts`, `ui/test/compat.reference.test.ts`) and **seen in the real Linux WebKitGTK window**
    by `scripts/smoke.sh` (step `webviewer`; screenshots `webviewer-empty.png` and `webviewer-open.png`). Verified initial
    disabled state, enabling the plugin, command and ribbon registration, opening the tab, toolbar layout and empty state,
    address bar normalization (`example.com/smoke` -> `https://example.com/smoke`, `127.0.0.1:9999/local` ->
    `http://127.0.0.1:9999/local`), sandboxed `<iframe>` attributes (`allow-scripts allow-same-origin allow-forms allow-popups`,
    `referrerpolicy="no-referrer"`), Back/Forward button states and navigation, rejecting `javascript:alert(1)` (`aria-invalid` +
    notice), Escape reset, and leaf/command cleanup on disable. **Not verified:** live page rendering inside the iframe (the
    smoke step does not serve HTTP on port 9999 or rely on external network), macOS/Windows, or comparison against Obsidian
    with `webviewer` enabled.
- **Format converter (`markdown-importer`, default off):** implemented in `ui/src/app/core/formatConverter.ts` with pure
  conversions (Roam `{{[[TODO]]}}`/`{{[[DONE]]}}` -> `- [ ]`/`- [x]`, Bear `::highlight::` -> `==highlight==`, HTML
  `<b>`/`<strong>`/`<i>`/`<em>`/`<a>` -> Markdown, and wikilink `[[note|alias]]` <-> `[alias](note.md)`), preserving YAML
  frontmatter, fenced code blocks and inline code. Exposes a preview-and-apply modal for the vault or active note, ribbon
  button and `markdown-importer:open` command. Note: Obsidian 1.14.4's `corePlugins` reference dump no longer lists
  `markdown-importer`, so enabling it introduces `markdown-importer` / `markdown-importer:open` in the reference diff.
  (`app:migrate-frontmatter` remains out of scope.)
  - Verified how: **tested in happy-dom** (`ui/test/app.format-converter.test.ts`, `ui/test/app.core-plugins-tab.test.ts`) and
    **seen in the real Linux WebKitGTK window** by `scripts/smoke.sh` (step `format-converter`; screenshot
    `format-converter-preview.png`). Verified initial disabled state, enabling the plugin, command and ribbon registration,
    opening `FormatConverterModal`, modal layout fitting the viewport, clicking **Preview** (`1 of 9 notes would change (2
    replacements).` for `ConvertMe.md` with `- {{[[TODO]]}} smoke task` -> `- [ ] smoke task` diff), preview leaving the
    note untouched on disk, closing via **Cancel**, and command cleanup on disable. **Not verified:** clicking **Convert** in
    the real window or running on macOS/Windows.

### 4. Verify the new features in the real window (done, with gaps)
- `scripts/smoke.sh` now drives the real window through: table commands, coloured highlights, Rename this heading, the
  editor context menu, Fold more/less, persisted folds, Backlinks in document (editing and reading view), stacked tabs
  (with a layout check), linked tabs, the Export to PDF dialog, canvas Jump to group and Convert to file, Bases copy,
  graph time-lapse and graph bookmarks. Screenshots go to `/tmp/tachylite-smoke-shots` (or `$SMOKE_SHOTS`) on a debug build.
- What the window showed and was fixed: stacked tabs laid their panes out vertically, off screen (now a flex row like
  Obsidian's, panes 130 to 520 px wide, close button, icon and vertical title as measured in Obsidian 1.14.4), and the
  canvas "Convert to file" name box was a small default textarea. "More options" listed its split entries before
  Reading view; it now follows Obsidian's order.
- **Seen after all (later smoke steps):** the Export to PDF button builds the print container (headings, `@page` size and margin
  CSS, `is-printing`) with `window.print` replaced by a recorder, since there is no printer; the canvas image export writes a
  real PNG (700x600 for the test board, checked by decoding it, `canvas-export.png` in the screenshots); `bases:copy-table`
  run with real key presses puts the table text on the real X clipboard (read back with `xclip`).
- **Tried against the real Obsidian 1.14.4 and could not determine:** the clipboard format of `bases:copy-table`. Twice (with
  `OBSIDIAN_EVAL`, reading `electron.clipboard`, then intercepting `navigator.clipboard.writeText` and the `copy` event) the
  command reported success but the clipboard stayed unchanged and neither hook fired, so what it copies is still a guess here.
- **Still not seen:** an actual printed PDF page, how any of this looks next to Obsidian's own output (the PDF margins, the
  canvas image and the Bases clipboard format are still guesses), and any of it on macOS or Windows.
- The graph's "Copy screenshot" menu entry is implemented and smoke-tested on Linux (see item 2); its exact order, icon and
  toast wording have not been compared against Obsidian 1.14.4, and it has not been run on macOS or Windows.
- The tab menu of a note (about 30 entries) ran past the bottom of an 800 px window
  (`open-linked-view-menu.png`); menus now scroll when taller than the window, and the smoke test checks the menu fits.
- Found by the stricter smoke check: "Open linked view" in a tab menu linked the first tab showing the same note instead of
  the tab the menu belonged to. Fixed (`buildFileMenu` takes the leaf).

## What the reference comparison still lists (run `scripts/compare-reference.sh`)

- **Out of scope:** the Sync commands and "Open version history", `app:migrate-frontmatter` (Format converter) and the mobile
  quick action.
- **`theme:switch`** exists now; the rest of the command list matches (zoom hotkeys are an intentional difference).
- **Intentional differences:** the zoom commands keep their Ctrl/Cmd +/-/0 hotkeys here (Obsidian handles those in the
  Electron menu, not as commands); the tab menu keeps "Close others", "Close tabs to the right", "Close all" and
  "Duplicate tab"; the Tags view has a context menu here (Require/Exclude tag in search, Rename tag...) where Obsidian
  has none; bookmarks have Move up/down.
- **Checked against the real app since:** pane widths and header layout in stacked mode, fold storage, the graph bookmark
  shape, and where Backlinks in document sits in the editing view.
- **Guesses still to re-check:** the image drawn by canvas export, the clipboard format of `bases:copy-table`, the margins
  in the PDF dialog, how a linked tab follows navigation, and the three outside-vault commands (`app:open-another-vault`,
  `app:open-sandbox-vault`, `app:open-file`).
- Cosmetic: the folder menu has an empty section in Obsidian (two separators in a row) where Tachylite has one.

## Needs a person at a keyboard

- Audio recording with a real microphone, and webview microphone permission.
- Middle-click paste on KDE Wayland (only verified on X11).
- macOS and Windows: CI compiles them, nobody has run them.
- A real third-party theme, and HTML pasted from a browser.

## Out of scope

- Sync and Publish (paid Obsidian services).
