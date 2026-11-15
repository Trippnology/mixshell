# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

MixShell is a console-based music player (TUI) built with Node.js. Plays audio files (MP3, FLAC, WAV, OGG, m4a, … via ffmpeg) with album art display, playlist management, and directory browsing.

## Commands

```bash
# Run the application
npm start
node src/index.js

# Run with specific media directory or playlist
node src/index.js -d /path/to/music
node src/index.js -p ./playlist.json

# Run tests
npm test

# Lint / format (Biome)
npm run lint
npm run lint:fix
```

## Code Style

- **Indentation**: Tabs, **line endings**: LF (enforced by `.editorconfig`)
- **Formatter/Linter**: Biome (`biome.json`, pinned in devDependencies); `npm run lint` / `npm run lint:fix`
- Disabled Biome rules: `complexity/noForEach`, `style/noParameterAssign`, `style/useDefaultParameterLast`

## Architecture

### Component Initialization Flow

Strict initialization order in `src/index.js`:

1. **Config** - loaded first, provides defaults for other components
2. **Playlist** - no dependencies
3. **Player** - requires Playlist and Config references
4. **Browser** - requires media directory path
5. **Library** - `new Library({ config })`; SQLite index + play log (issues/023, `~/mixshell/library.db` via better-sqlite3 — all state lives in `STATE_DIR`, issues/030)
6. **UI** - requires all above components
7. **MPRIS** - `startMpris({ player, playlist, quit })`, fire-and-forget after the UI (issues/029); every failure path (non-Linux, missing `dbus-next`, no session bus, name taken) logs one debug line and returns null

All core components use EventEmitter for loose coupling and event-driven communication.

### Key Components

- **Player** (`src/components/player.js`): Facade over the pluggable audio engine (`src/engines/`, `audioEngine` config key, factory in `src/engines/index.js`). The ffmpeg backend (`src/engines/ffmpeg.js`) spawns the `@ffmpeg-installer/ffmpeg` static binary (`-nostdin`, always s16le/44100/2ch on stdout) piped through a gain transform to `speaker`; for analysis the extractor is position-addressed (issues/034): buffering only (chunk deque, never concatenated) plus a 12ms timer that gathers one `audioData` chunk per tick at the audible position — playing wall time in stream coordinates, 2048-byte-aligned, clamped to arrived bytes; cadence is timer-paced and sync is exact by construction because the sink queue *is* the amount by which the arrival head runs ahead of the wall clock, so wall time in stream coords IS what is audible now, no matter how burstily bytes arrive (the early due-gate/floor-gate designs all inherited the sink's burst cadence — four rounds of gate tuning proved the tap must be driven by position, not by arrivals). `_trim` drops what the read pointer has passed (pool ≈ the sink lead; fixed 3s cap only matters if the pointer stalls; naming gotcha: the pointer is `_readPtr` — `_read` collides with stream-machinery internals). Position = (seek offset + PCM bytes pushed − learned sink lead) ÷ 176400 (byte counter carries no wall clock); seek kills + respawns with `-ss` before `-i`. Sink-lead sync: the audible output lags the decode tap by everything buffered downstream (stream pipes + speaker queue + device buffer, ~1s on PulseAudio setups), so the engine measures `lead = raw byte position − wall-clock playing time` (paused time excluded, 1.5s warmup per respawn, EMA τ≈4s applied only in ≥140ms steps so the position clock ignores the decode-pipe/queue fill-drain sawtooth, clamp [0, 2s], injectable `now` for tests) and feeds it back two ways: `position` subtracts it (clock/MPRIS match what is heard; Player.seek reports the clamped target, not the mid-refill engine position), and `'ended'` fires after the learned delay so auto-advance waits out the speaker tail (stop/seek cancels); the analysis tap needs no lead — it reads at wall time, the same identity the estimator measures, so a fresh pipeline reads from byte 0 immediately and pause holds the read clock via `hold()`/`resumeClock()`. The learned `leadBytes` is a device property — it persists across tracks/seeks within the engine instance. The webaudio engine needs none of this (its tap reads at `context.currentTime`). Mute (issues/029) stores `preMuteVolume` and drives the engine gain to 0 directly — never through `setVolume`, which would persist 0 into the config; any explicit `setVolume` lifts the mute. `Player.ensureEngine()` (issues/021) rebuilds the engine at the top of `play()` when `audioEngine` changed — a switch takes effect on the next play, a paused track keeps its engine, and the swap inherits `muted ? 0 : volume`.

- **WebAudio engine** (`src/engines/webaudio.js`, issues/021): `decodeAudioData` (whole file → RAM, ~21MB/min stereo float32; documented, not gated) → source → gain → destination. Context created lazily on first play (`sampleRate: 44100` + `latencyHint: 'playback'`); `node-web-audio-api` is lazy-required per play (optional dep missing → `error` event, never a crash). Position = `context.currentTime - startedAtTime + startOffset`; **pause = `context.suspend()`** (a paused seek restarts the source on resume). Programmatic stop/seek bump an epoch that `onended`/decode closures check (the Rust port fires `onended` on manual stop, like a browser). Viz tap: 12ms timer interleaves L/R `copyFromChannel` floats read at the playback position (never `getChannelData` — unreliable upstream); same cadence as ffmpeg's extractor so ballistics transfer. Gotchas: Linux binaries are JACK-feature builds — need JACK/pipewire-jack (on Debian launch under `pw-jack` or add its `ld.so.conf.d` example file), else every context construction throws DeviceUnavailable → `error` → skipFailed; real devices ignore the `sampleRate: 44100` request (analyzer ballistics adapt via the `format` event); no device selection (`MIXSHELL_AUDIO_DEVICE` gets one debug note, then ignored); `stop()` suspends the context to park the cpal render loop.

- **Playlist** (`src/components/playlist.js`): Queue management with shuffle/repeat modes. Persistence lives in the IO layer (`src/utils/playlistIO.js`, issues/028); `loadTracks` is the open-a-playlist entry point. Emits events for track changes.

- **Browser** (`src/components/browser.js`): Directory navigation for browsing and adding audio files (extension allowlist in `src/constants.js`). Tracks navigation history.

- **Library** (`src/components/library.js`): SQLite-backed media library (issues/023). Incremental scan of `libraryDirs` (mtime+size skip; the synchronous walk/stat passes yield to the event loop every 50 entries so the TUI keeps painting, issues/031); append-only `plays` log + denormalised `play_count`. Query surface: `groupBy`, `tracksWhere`, `search` (escaped LIKE), `mostPlayed`, `recentlyAdded`, `recentlyPlayed`, `favourites` (issues/045), `recordPlay`, `toggleFavourite` (index un-indexed files via the `ensureTrack` bootstrap so a star is never lost; the scan upsert deliberately omits the `favourite` column, so rescans never reset it), `favouritePaths` (drives the browser/playlist `★` icon columns via the controller's `favPaths` Set, refreshed on every `updated` — which also re-slices drill snapshots through `libraryPanel.reslice()` since track rows now carry the flag), `countForRoot` (escaped-LIKE prefix + separator, so `/music` cannot count `/music2`), `scan`, `close`; events `scanProgress`/`scanDone`/`updated`. The `favourite` column has an in-place `ALTER TABLE` migration (pragma `table_info` check) — first schema bump since issues/023. Years/genres group NULL/empty under an `'Unknown'` sentinel that round-trips through `tracksWhere`. Sort controls (issues/033): query methods take a trailing `sort = { key, dir }` spec resolved through the `TRACK_SORTS`/`GROUP_SORTS` allowlists — lookup-only, unknown keys fall back to the built-in default order; never interpolate caller strings into SQL. Constructor injects `dbPath`/`parse` for tests.

- **MPRIS** (`src/components/mpris.js`): MPRIS2 D-Bus service on `org.mpris.MediaPlayer2.mixshell` (issues/029) via dbus-next's non-decorator `Interface.configureMembers()` (its decorator API needs Babel). Methods Play/Pause/PlayPause/Stop/Next/Previous/Seek/SetPosition; `LoopStatus`↔`playlist.repeat`, `Shuffle`↔`playlist.shuffle`, `Volume` = `muted ? 0 : volume` (setter routes `player.setVolume`, lifts mute); `Metadata` from `buildMetadata()` (pure, exported for tests). State pushes ride player/playlist events → `emitPropertiesChanged`; `Seeked` fires on Player's `seek` event. Quit → shared `shutdown()` in `src/index.js` (SIGINT's handler too). dbus-next is optionalDependencies (pure JS, no native build). `close()` must `removeAllListeners('message')` on `bus._connection` before `disconnect()` or the daemon's name-release traffic hits a closed stream (async uncaught throw) — recheck on dbus-next upgrade.

- **UI** (`src/ui/`): TermDOM-based interface (`@b9g/termdom`). `app.js` bootstraps (loads `index.html` + `style.css`, attaches terminal); `controller.js` orchestrates (events, keys, panel rendering, tab/cursor state); `listView.js` owns windowed lists (windowing, per-container scroll listeners); `artPane.js` owns the art/viz canvas pipeline (dual canvases — art always plain-2d with engine-managed fallback, cellgrid canvas shared by the viz modes and charset art styles, art fit + paint, viz frames, FPS overlay, issues/035); `libraryPanel.js` owns the library view stack, drill navigation, search input and sort state (issues/033: `S` cycles / `D` flips per view-kind; drill-stack levels carry `{ baseLabel, query }` so a cycle re-queries the snapshot; the breadcrumb suffix `· ↓ Year` keeps the order visible); `settingsPanel.js` owns the settings sub-screens (rows come from Config's `settingsViews` getter) **and the `applySelected()` config switch** (keyed on the selected row's path; view-key-only side effects — theme body class, art repaint — come back as injected callbacks), plus the Library → Library Dirs root list (issues/031: live `libraryDirs` rows with `countForRoot` counts, permanent `Add directory…` hint row; `Del` asks Y/N to remove then offers a rescan, `←` ascends and restores the cursor); `playlistPanel.js` owns the playlist save prompt (key-capture mode with in-place cursor, `PROMPT_PARKED_KEYS`) and the open flow (`openBrowser`/`openFile`); the controller renders the prompt line and routes keys through the panel; `subtabs.js` is the shared sub-screen tab-row factory — routes click and `[`/`]` paths through one `set` → `onChange` so view-switch side effects live only there; `ui/constants.js` holds UI data (TABS, VIZ_MODES, VIZ_BARS, shortcuts, THEMES, ART_STYLES, OVERSCAN/EDGE); `visualizer.js` renders the viz modes; `dom.js` exposes `makeEl(document)`. Tabs switch via keys 1-6 or mouse click. Sub-screen panels (`.panel-subtabs`) pin an inner row of view tabs above their list, with the list inside a `.panel-scroll` wrapper.

- **Config** (`src/components/config.js`): `node:fs` + JSON, persists user settings to `config.json`. Settings sub-screens are the `settingsViews` getter. Row labels interpolate config values, so the getter must be re-read per render — the panel snapshot is only safe for view keys/labels.

### Screens and Keyboard Shortcuts

Defined in `src/constants.js` (screens: main, browser, playlist, library, settings, debug — read the file for the full key map). Non-obvious gotchas:
- ENTER (play view) clears + replaces the playlist with all tracks in the browser dir / library level and plays the selected track; dirs/groups still drill.
- Alt+ENTER (queue at bottom) / Alt+J (queue after current) keep working everywhere; Shift+Enter (queue bottom) and Ctrl+Enter (queue next) joined as alternates on terminals whose keyboard protocol reports the modifier (termdom 0.2.6, issues/completed/036) — legacy terminals encode them as bare `\r` and keep meaning play, and the decoder never invents `shiftKey` for it (verified in `decodeKeyToken`, so the 025 hazard stays closed). Ctrl+J (queue next) is legacy-safe on every terminal: legacy `\n` decodes truthfully as ctrl+j. Footer hints stay on the Alt spellings.
- S/D (library sort cycle/direction-flip, issues/033) are capitals because lowercase `s` is the global stop; typed capitals go to the search query instead, which inherits the session track sort.
- Playlist-tab `w`/`o` (issues/completed/028): the save prompt is a key-capture mode installed above the digit/global handlers — every printable key lands in the path text, so it must intercept before `1-6` tab switching and the `q`/`s`/`n`/`p` globals.
- Footer seek bar (issues/038, completed): `#seekRow` (`<progress>` + clock) is footer row 3 of 4 — footer height 4px, body padding-bottom 4px, `.panel.active` height `calc(100vh - 7px)` must all move together. `#footer { justify-content: flex-end }` pins rows to the bottom so hiding the row when stopped restores the old 3-row geometry. Fill is driven from `renderSeekBar()` (plain DOM per timeUpdate, 1 Hz playing / frozen paused — never canvas). Click-to-seek computes the fraction from `clientX` against `#seekBar`'s own `getBoundingClientRect()` — the engine's hit test retargets shadow bar/track parts to the host, but part rects are not stable denominators. Bar colours ride the engine's pseudo-element hooks: `::-webkit-progress-bar` = track (muted), `::-webkit-progress-value`/`::-moz-progress-bar` = fill (accent).

### TermDOM notes

Running on `@b9g/termdom` 0.2.6.

- 0.2.6 kitty graphics: in kitty/Ghostty, images and canvases draw as real pixels instead of half blocks (new engine default; `images: "cells"` / `canvas: "cells"` on `new TermDOM()` opts out; tmux needs `allow-passthrough`). Investigated + shipped (issues/035): a plain-2d canvas DOES ride the pixel path — the engine ships its bitmap as a kitty graphics image at the box's full cell-px resolution (zlib-deflated RGBA, cached per version), falls back to a half-block raster silently (no kitty, or a box over the engine's `MAX_PLACEHOLDER_CELLS = 297` cells per axis). Album art always draws on a plain-2d canvas — no capability switching in MixShell, the engine's auto fallback is the capability layer (verified kitty native + Konsole fallback, issues/035). The visualizer stays on the cellgrid — the kitty path re-uploads the whole bitmap per frame (no dirty rects), ruinous at animation cadence. Per-frame re-encode also means a static art canvas is one upload per change — the exact shape art needs.
- 0.2.6 color readback: computed colours come back as CSS Color 4 writes (`#f00` → `rgb(255, 0, 0)`). `vizColor()` in `src/ui/artPane.js` passes readbacks straight to canvas `fillStyle`, which parses either form — never compare a readback against a literal hex. The `#000000` = engine "default fg" theme gotcha (Theming) concerns writes; re-verify the terminal-theme inverse-video selection after any engine upgrade.
- 0.2.6 keys: Escape, Ctrl+Enter, Shift+Enter and Ctrl+Tab arrive as distinct keys on kitty-protocol/tmux/xterm terminals (Alt remains the only universally safe modifier — the 025 bindings were revived as issues/completed/036 after verifying in the engine source that legacy terminals report no spurious modifiers on Enter); Shift+A–Z report `shiftKey` everywhere. 0.2.6 also dropped the `linebreak`/`bidi-js`/`arabic-persian-reshaper` deps (smaller install).
- Key names are DOM-style: `' '`, `'Enter'`, `'ArrowUp'`, `'PageUp'`, `'Delete'`
- Never `await term.attach()` before registering keydown listeners
- Cell size is public API: `await term.measureCell()` resolves `{width, height}` or `null` (never the engine's 8×16 guess), and a `cellchange` event announces every new measurement. Caveat: returns `null` until the attach settles, so `app.js` passes the un-awaited `term.attach()` promise into the controller, which chains `measureCell()` on it. The controller holds the aspect in `state.cellRatio` (default 2) and re-fits art/viz on change.
- 0.2.x scrolls on Space, arrows, PageUp/Down, Home/End unless the keydown handler calls `preventDefault()`. The keydown guard at the top of the handler in `src/ui/controller.js` cancels exactly the keys we consume and must stay: without it every play/volume/page press also scrolls the active panel. It deliberately skips ctrl/meta/alt combos so Ctrl-C (exit 130) and Ctrl+Z (suspend; stops the whole process group since 0.2.1) keep their engine defaults.
- Wheel → scrollback handoff (issues/015): since 0.2.5 the engine hands the mouse to the terminal's scrollback only over the shell's rows above the page; a full-screen app (`body { min-height: 100vh }`, document fills the viewport from row 0) has no such rows, so the tick MixShell used to leak (frame scrolled off-screen, document hidden) is structurally gone. The former non-passive `wheel` edge guard in `src/ui/listView.js` was removed in the 0.2.5 upgrade, verified interactively on Konsole + tmux (issues/completed/015). If a future engine version reintroduces chaining (or an app page ever leaves shell rows above it), restore the guard from issues/015 — it had to `preventDefault` exactly the unconsumable ticks (both edges of the active panel's `.panel-scroll` scroller, plus anywhere not over a panel) and never swallow a tick a scroller could consume.
- `devicePixelRatio`: since 0.2.5 the default `"auto"` guesses 2 when the reported cell is taller than 24 px, making CSS pixels half a cell on such terminals (pages render ~2x there). MixShell's cell math is scale-invariant — `measureCell`/`cellchange` feed a `height/width` aspect and the cellgrid divides box by cell px, both in CSS px — so nothing changes, verified on the dev Konsole (11×25 px cells; issues/completed/018 — the >24px heuristic did not misfire on it, but the release notes also claim "Konsole keeps ratio 1", so treat other large-font 1x terminals as unverified). If cols/rows ever halve somewhere, pass `devicePixelRatio: 1` to `new TermDOM()` in `src/ui/app.js` (same precedent as the `colorDepth` workaround).
- `body { min-height: 100vh }` is load-bearing: the document must be at least one viewport tall or the frame anchors below the shell prompt and the fixed footer paints past the screen bottom, scrolling the terminal and desyncing the renderer (tab-switch corruption). Bounded panels (`height: calc(100vh - 6px)`) keep the document exactly one viewport tall. Since 0.2.3 a scrolling flex item's min-size is content-free (CSS Flexbox §4.5), so `.panel-scroll` shrinks to the container by spec — re-verify if the engine changes flex sizing.
- Fixed chrome (`position: fixed` header/footer) is fine once the above holds; the engine repaints it every frame at viewport rows.
- Color: 0.2.x asks the terminal instead of reading `COLORTERM`, which Konsole/Alacritty/VS Code/Warp answer wrong (drop to 256 colors). `src/ui/app.js` forces `colorDepth: 24` when `COLORTERM` says truecolor.
- Input bursts are coalesced per pass and back-to-back wheel notches arrive as one summed `wheel` event (0.2.3); the keydown guard reads state, not per-event deltas, so it is unaffected.

Lists are virtualized (`render`/`paintWindow` in `src/ui/listView.js`): only a window of `.list-item` rows is in the DOM, bracketed by two `.list-spacer` divs whose inline heights keep the scroller at full list height. Invariants:
- `.list-item` stays exactly one row (`white-space: nowrap; overflow: hidden`) — window math assumes fixed-height rows.
- Each active panel is a non-scrolling flex-column shell; the breadcrumb and sub-tab row sit pinned above the list, structurally outside the scrollable flow. The title's `margin-bottom: 1px` reserves the clear line rows cannot enter. `viewportRows()` measures the chrome above the port (sub-tab row and title, each +1 margin row) — measured, not assumed, because labels wrap on narrow terminals.
- Selection-driven reveals use `scrollIntoView({ block: "nearest" })` — the option is load-bearing: the spec default `block: "start"` top-aligns the row on every keypress and can push a document scroll into the `min-height` invariant above.
- Each `.panel-scroll` wrapper carries a `scroll` listener that re-derives `first` from `scrollTop` (read only, never written). Element `scroll` does not bubble (only the document's), hence per-container; containers are static markup, so listeners bind once at `init()` and never leak. It catches scrolls no wheel event announces — the reveal from `scrollIntoView`, clamps, programmatic scrolls.
- `listWindows` carries a per-container `scroll` baseline (the offset the current slice was derived from); the listener no-ops when the panel hasn't moved — without it the reveal's own scroll event reads as user movement and repaints a second time, shifting the selection further off the window edge.
- Tabs are `<button>` elements in the header; panels toggle via `.panel`/`.panel.active` display only — never rebuild chrome or swap panel nodes on tab switch.
- Keep footer rows and panel content bounded: `overflow: hidden` on `#footer div`; long lines clip, not reflow.

### Utilities

- `src/utils/cellart.js` - `cellAspect()` (pixel ratio → cell-space from the measured cell size — never assume 2:1), `sampleCells()`, `sniffImageMime()`. Album art renders in `src/ui/artPane.js` on `#artCanvas` (always a plain 2d context — the engine's auto fallback handles kitty pixels vs half-block raster); the visualizer and the charset art styles share the always-cellgrid `#vizCanvas`. There is no `<img>` in the art pipeline.
- `src/utils/audioAnalyzer.js` - FFT (Hann window, fft.js). `visualizerQuality` splits in two: analysis fftSize here (`QUALITY_PRESETS`), render bar count in `VIZ_BARS` (via `setMaxBars()`). Ballistics are time-normalized per fftSize (preset speed) and per wall-clock delta measured in `process()` (lump-invariant: the chunk's dtSec is divided across its windows, so a burst of N windows in one chunk steps exactly like N evenly spaced ones). The sub-window remainder carry is UNCONDITIONAL — gating it on "this chunk completed a window" starves the FFT path at high quality (2048-sample window vs 512-sample chunks = no window ever assembles; issues/034 freeze). The `visualizerSmoothing` setting maps ×2/×3 onto attack/release responsiveness (default 0.3 → attack τ ≈ 60ms; capped 0.95) — the raw setting read sluggish once the position-addressed tap (issues/034) started delivering smooth cadence; before that, starve gaps hit the 0.5s dtSec clamp and bars snapped per burst, which masked the slow ballistics. `setSpectrumEnabled(false)` skips the FFT for amplitude-only modes — the controller's `syncVizNeeds()` flips it per mode; the analyzer never knows mode names. Future viz modes: add a renderer + a line in `syncVizNeeds()`.
- `src/ui/visualizer.js` - Viz renderers. **All modes draw on the cellgrid** — never reintroduce per-rect 2d fills (every `fillRect` rasterizes a full-canvas mask: 32 bars at 1440p ≈ 180ms/frame and audio starvation), and never move the viz onto the kitty pixel path either (issues/035 measurement: the engine re-uploads the whole canvas bitmap per version bump — ~1MB+ RGBA deflate+base64 per frame at animation cadence). Bars + waveform + minimal share `#vizCanvas` (always cellgrid, separate node from the art canvas); the modes are mutually exclusive with album art.
- `src/utils/id3.js` - ID3 metadata reading via `id3js`
- `src/utils/playlistIO.js` - Playlist container I/O (issues/028): `serializeM3u`/`serializePls` (EXTINF/Title labels from `Library.trackInfoByPaths` with filename fallback, paths relativized under `baseDir`), `parseM3u`/`parsePls` (relative entries resolve against the playlist file's dir; `file://` URLs, CRLF, BOM, PLS numbering gaps all tolerated), `readPlaylistFile` (ext sniff incl. legacy `.json`), `filterLoadable` (missing/non-audio entries → skip count, never a hard failure). `PLAYLIST_EXTENSIONS` is separate from `AUDIO_EXTENSIONS` — containers are parse targets, never decodeable (`isAudioFile` must keep rejecting them). Loading is "open, not merge": `Playlist.loadTracks` replaces the queue, parks the cursor on track 1, emits `updated` only (never `trackChanged` — the player must stay quiet). UI: `w` in the playlist tab opens an editable save prompt (key-capture mode like the library search — it sits above the digit/global key handlers so filenames can contain `q`/`w`/digits; it owns a cursor, so Left/Right/Home/End/Backspace/Delete edit the path in place; leaving the tab cancels), format picked by the `playlistSaveFormat` setting row; `o` opens the browser tab wherever the user left it — playlist files (`≡`) load via Enter from any directory, and `w` pre-fills the save prompt with that same browsed directory (save and open share the browser's location; nothing is rooted in the state dir).
- `src/utils/format.js` - `formatTime()` (mm:ss playback clock)
- `src/utils/debug.js` - `DBG()` (appends to `$MIXSHELL_DEBUG_FILE` when set)

### Art sizing

`#artBox` (plain div with border + 1px padding) wraps `#artCanvas` + `#vizCanvas`; `fitArtSize()` (in `src/ui/artPane.js`) sets the wrapper's inline size from `win.innerWidth/innerHeight`. Invariants (measured on the 0.2.0 engine): the engine clamps `max-width`/`max-height` independently on replaced elements and `object-fit` letterboxes on cell-rounded natural sizes — both reasons the `<img>` path was replaced by canvas `drawImage`; padding+border on a replaced element yield an unpredictable box (hence the plain-div wrapper); and the cellgrid context re-derives `cols`/`rows` a frame or more after the wrapper resizes, so the cell renderer's paint polls until the grid matches the fit (`renderArt`'s rAF loop — the bitmap art path needs no poll: its bitmap is version-stamped and the engine rescales it on relayout). The wrapper must never be stretched: any unknown box excess (e.g. a `flex-grow`) makes the grid unpredictable and the poll diverges, so `.art` has no flex-grow — `applyArtSize` sets the size inline, snug to the art. Art smaller than the box is letterboxed centered, never stretched; the viz wrapper is sized to the bars, not the bars to the wrapper: `fitVizBox()` picks `numBars` (quality cap vs the 2-cell bar + 1-cell gap stride that fits the width budget) and sets width `3n-1+4` so `drawBarsCells` divides the grid into identical-width bars (Bresenham placement: 1-cell gaps, widths ±1 whenever cols isn't a fit), with `maxBars` in the refit key so quality changes resize the box without a terminal resize. Both refits share the window budgets (`artAvailW`/`boxRows`); `renderArt` nulls `vizKey` after resizing the wrapper or the next `drawViz` would keep the art-sized box.

## Module System

ES modules (`"type": "module"` in package.json). Use `import`/`export` syntax throughout.

## Dependencies

- **@b9g/termdom** - Terminal UI (DOM API + CSS rendered to terminal)
- **@ffmpeg-installer/ffmpeg** - Static ffmpeg binary (all-format decode backend)
- **speaker** - Audio output (platform-specific, may require native compilation)
- **commander** - CLI argument parsing
- **dbus-next** - MPRIS2 D-Bus service (optionalDependencies; pure JS, issues/029)
- **node-web-audio-api** - Web Audio engine backend (optionalDependencies; native prebuilds, lazy-loaded on first play, issues/021)
- **id3js** - ID3 tag reading

## Development Notes

- Development happens on the `develop` branch (main branch pattern)
- Audio playback requires speaker support — may not work in all terminal environments
- Album art display is optional and requires embedded image data

### Theming

Every colour in `src/ui/style.css` reads a semantic CSS variable from `:root` (`--fg`, `--bg`, `--accent`, `--muted`, `--playing`, `--sel-bg`, `--sel-fg`, `--border`) — no colour literals outside `:root` and theme blocks. A theme is one `body.theme-{name}` block assigning those vars; to add one: write the block in `style.css`, then add the name to `THEMES` in `src/ui/constants.js` (drives the body-class toggle in `applyTheme()` and the settings-panel cycle order). Gotchas: the `terminal` theme uses CSS system colours — its selection (Highlight/HighlightText) paints as inverse video, so `.list-item.selected span` must also carry the selection background (background-colour is not inherited; the engine derives inverse per element). `#000000` stores as engine "default fg" — use a theme bg hex for dark selection foregrounds.

## Issues

Local numbered backlog of feature requests, bugs, and improvement ideas. One Markdown file per issue; filenames `{NNN}-{slug}.md` (next free integer zero-padded to 3 digits + kebab-case title).

- `issues/{NNN}-{slug}.md` — active; `issues/completed/` — done, moved here preserving filename; `issues/deferred/` — parked with a `Status: deferred` note explaining what unblocks it; `issues/EXAMPLE.md` — format template.
- The whole `issues/` tree is gitignored except `EXAMPLE.md` — local working state, not shared history. Don't delete completed/deferred files; they record what was considered and how it was resolved.
