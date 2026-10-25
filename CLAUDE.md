# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

MixShell is a console-based music player (TUI) built with Node.js. It provides a text-based interface for playing audio files (MP3, FLAC, WAV, OGG, m4a, … via ffmpeg) with features like album art display (ASCII), playlist management, and directory browsing.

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

- **Indentation**: Tabs (enforced by `.editorconfig`)
- **Line endings**: LF (enforced by `.editorconfig`)
- **Formatter/Linter**: Biome (configured in `biome.json`, pinned in `devDependencies`)
  - Run `npm run lint` to lint
  - Run `npm run lint:fix` to auto-fix issues
- Some Biome rules are disabled:
  - `complexity/noForEach` - forEach is allowed
  - `style/noParameterAssign` - parameter reassignment is allowed
  - `style/useDefaultParameterLast` - default parameters can appear anywhere

## Architecture

### Component Initialization Flow

The application follows a strict initialization order in `src/index.js`:

1. **Config** - Loaded first, provides defaults for other components
2. **Playlist** - Created with no dependencies
3. **Player** - Requires Playlist and Config references
4. **Browser** - Requires media directory path
5. **Library** - Constructed with a Config reference (`new Library({ config })`); SQLite index + play log backend (issues/023, `~/mixshell/library.db` via better-sqlite3 — all state lives in `STATE_DIR`, issues/030)
6. **UI** - Requires all above components (Player, Playlist, Browser, Config, Library)
7. **MPRIS** - `startMpris({ player, playlist, quit })` in `src/components/mpris.js`, fire-and-forget after the UI (issues/029); every failure path (non-Linux, missing `dbus-next`, no session bus, name taken) logs one debug line and returns null

All core components use EventEmitter for loose coupling and event-driven communication.

### Key Components

- **Player** (`src/components/player.js`): Facade over the pluggable audio engine (`src/engines/`, `audioEngine` config key, factory in `src/engines/index.js`). The ffmpeg backend (`src/engines/ffmpeg.js`) spawns the `@ffmpeg-installer/ffmpeg` static binary (`-nostdin`, always outputs s16le/44100/2ch on stdout) and pipes `child → AudioDataExtractor → GainTransform (int16 gain, clamped) → speaker`. AudioDataExtractor is a byte passthrough for audio; for analysis it queues incoming bytes and a wall-clock `setInterval` (~12ms, unref'd) drains exactly one 2048-byte `audioData` slice per tick (~86 events/sec; spectrum bins refresh at the window rate, sampleRate/fftSize ≈ 43Hz at medium — bass resolution needs the long window) — ffmpeg outruns realtime, so synchronous slicing emitted whole backpressure quanta at once and the visualizer visibly crawled at 1-3fps regardless of render FPS (probe-measured: 119 events in 2ms pre-fix, 12ms gaps post-fix). Position = PCM bytes pushed ÷ 176400 (no wall clock); seek kills + respawns with `-ss` before `-i`. Manages playback state (play/pause/stop/seek) and volume; mute (issues/029) stores `preMuteVolume` and drives the engine gain to 0 directly — never through `setVolume`, which would persist 0 into the config, and any explicit `setVolume` lifts the mute. `Player.ensureEngine()` (issues/021) rebuilds the engine at the top of `play()` when the `audioEngine` config value changed — a switch takes effect on the next play, a paused track keeps its engine, and the swap inherits `muted ? 0 : volume` before rebinding (`bindEngine` is idempotent per engine instance; the old one gets `removeAllListeners()` while idle).

- **WebAudio engine** (`src/engines/webaudio.js`, issues/021): real Web Audio graph — `decodeAudioData` (whole file → RAM, ~21MB/min stereo float32; documented, not gated) → `AudioBufferSourceNode` → `GainNode` → destination. Context created lazily on first play with `sampleRate: 44100` + `latencyHint: 'playback'` (constructor throw → fallback to device rate → real failure → `error` event); the native `node-web-audio-api` module is lazy-required per play (optional dep missing → `error` event, never a crash). Position = `context.currentTime - startedAtTime + startOffset`; **pause = `context.suspend()`** (spike-verified: currentTime freezes, resume continues glitch-free — a paused seek restarts the source on resume, a plain resume keeps it). Programmatic stop/seek bump an epoch that `onended`/decode closures check (the Rust port fires `onended` on manual stop, like a browser). Viz tap: a 12ms timer interleaves L/R `copyFromChannel` floats read at the playback position (never `getChannelData` — unreliable upstream), lag-capped at 250ms; same cadence as ffmpeg's extractor so ballistics transfer. Gotchas: Linux binaries are JACK-feature builds (need JACK/pipewire-jack; on Debian the `pipewire-jack` package installs its `libjack` outside the loader path — launch under `pw-jack` or add its `ld.so.conf.d` example file, else every context construction throws DeviceUnavailable → `error` → skipFailed, same as ffmpeg on a device-less box); real devices ignore the `sampleRate: 44100` request and report their own rate (analyzer ballistics adapt via the `format` event); no device selection (`MIXSHELL_AUDIO_DEVICE` gets one debug note, then ignored); `stop()` suspends the context to park the cpal render loop.

- **Playlist** (`src/components/playlist.js`): Queue management with shuffle/repeat modes. Persists to JSON file. Emits events for track changes.

- **Browser** (`src/components/browser.js`): Directory navigation for browsing and adding audio files (extension allowlist in `src/constants.js`). Tracks navigation history.

- **Library** (`src/components/library.js`): SQLite-backed media library (issues/023, done). Incremental scan of `libraryDirs` (mtime+size skip, 4-way parse concurrency, batched upserts, prune-on-rescan; the synchronous walk/stat passes yield to the event loop every 50 entries so the TUI keeps painting, issues/031), append-only `plays` log + denormalised `play_count` (count-on-start, skips included). Query surface: `groupBy`, `tracksWhere`, `search` (escaped LIKE), `mostPlayed`, `recentlyAdded`, `recentlyPlayed`, `recordPlay`, `countForRoot` (escaped-LIKE prefix + separator, so `/music` cannot count `/music2`), `scan`, `close`; events `scanProgress`/`scanDone`/`updated`. Years/genres group NULL/empty under an `'Unknown'` sentinel that round-trips through `tracksWhere`. Sort controls (issues/033): the query methods except `recordPlay`/`countForRoot`/`scan` take a trailing `sort = { key, dir }` spec resolved through the `TRACK_SORTS`/`GROUP_SORTS` allowlists (`col` + optional `pre`/`ties`, direction suffixes the primary column; lookup-only, unknown keys fall back to the built-in default order — never interpolate caller strings into SQL); the windowed mostPlayed JOIN takes the same fragments. Constructor injects `dbPath`/`parse` for tests.

- **MPRIS** (`src/components/mpris.js`): MPRIS2 D-Bus service on `org.mpris.MediaPlayer2.mixshell` (issues/029). Root + Player interfaces at `/org/mpris/MediaPlayer2` via dbus-next's non-decorator `Interface.configureMembers()` (its decorator API needs Babel). Methods Play/Pause/PlayPause/Stop/Next/Previous/Seek/SetPosition; `LoopStatus`↔`playlist.repeat` ('Playlist'/'None'), `Shuffle`↔`playlist.shuffle`; `Volume` = `muted ? 0 : volume`, setter routes `player.setVolume` (lifts mute); `Metadata` from `buildMetadata()` (pure, exported for tests). State pushes ride player/playlist events → `Interface.emitPropertiesChanged`; `Seeked` fires on Player's `seek` event (emitted by `Player.seek`, MPRIS-originated seeks included). Quit → shared `shutdown()` in `src/index.js` (SIGINT's handler too). dbus-next is an `optionalDependencies` entry — pure JS, no native build; `usocket`'s blocked install script only costs unix-fd negotiation (unused). `close()` must `removeAllListeners('message')` on `bus._connection` before `disconnect()` or the daemon's name-release traffic hits a closed stream (async uncaught throw) — recheck on dbus-next upgrade.

- **UI** (`src/ui/`): TermDOM-based interface (`@b9g/termdom`). `app.js` bootstraps (loads `index.html` + `style.css`, attaches terminal); `controller.js` orchestrates (events, keys, panel rendering, tab/cursor state); `listView.js` owns windowed lists (windowing, per-container scroll listeners, wheel edge guard); `artPane.js` owns the art/viz canvas pipeline (cellgrid, art fit + paint, viz frames, FPS overlay); `libraryPanel.js` owns the library view stack, drill navigation, search input and sort state (issues/033: `S` cycles / `D` flips per view-kind — group roots Name·Count, all track lists share one `TRACK_SORTS` spec; drill-stack levels carry `{ baseLabel, query }` so a cycle re-queries the snapshot; the breadcrumb suffix `· ↓ Year` keeps the order visible and survives view switches, drills and rescans); `settingsPanel.js` owns the settings sub-screens (rows come from Config's `settingsViews` getter) and the Library → Library Dirs root list (issues/031: one drill level, live `libraryDirs` rows with `countForRoot` counts, permanent `Add directory…` hint row; `Del` asks Y/N to remove then offers a rescan, `←` ascends and restores the cursor, footer swaps to `SETTINGS_DIR_SHORTCUTS` while drilled); `subtabs.js` is the shared sub-screen tab-row factory (`createSubtabs({ views, el, mount, onChange })` — routes click and `[`/`]` paths through one `set` → `onChange`, so view-switch side effects like stack drops and cursor resets live only there); `ui/constants.js` holds UI data (TABS, VIZ_MODES, VIZ_BARS, shortcuts, THEMES, ART_STYLES, OVERSCAN/EDGE); `visualizer.js` renders the viz modes; `dom.js` exposes `makeEl(document)`. Header with tabs, panel content area, footer with global + tab-local shortcuts and playback status — all in normal flow (see TermDOM notes). Tabs switch via keys 1-6 or mouse click. Sub-screen panels (`.panel-subtabs` in `index.html`/`style.css`) pin an inner row of view tabs above their list, with the list inside a `.panel-scroll` wrapper: the library panel carries Artists/Albums/Genres/Years/Most Played/Recently Added/Recently Played/Search, the settings panel carries General/UI/Visualiser/Library (issues/024); both switch with `[`/`]` or click.

- **Config** (`src/components/config.js`): Uses `node:fs` + JSON for file operations. Persists user settings to `config.json`. The settings sub-screens are the `settingsViews` getter (key/label + rows per view). Row labels interpolate config values, so the getter must be re-read per render — the panel snapshot is only safe for view keys/labels.

### Screens and Keyboard Shortcuts

Defined in `src/constants.js`:
- **Screens**: main, browser, playlist, library, settings, debug
- **Keys**: SPACE (play/pause), n (next), p (previous), s (stop), m (mute), q (quit), 1-6 (tabs), [ / ] (library + settings views), UP/DOWN (volume or list nav), LEFT/RIGHT (navigate; LEFT ascends the settings dir list), ENTER (play view: clear + replace playlist with all tracks in the browser dir / library level, play the selected track — dirs/groups still drill; settings: change setting or drill into Library Dirs), Del (settings dir list: remove root behind a Y/N prompt, then offer a rescan), Alt+ENTER (queue at bottom), Alt+J (queue after current), w (playlist save), S/D (library sort cycle/direction-flip, issues/033 — capitals because lowercase `s` is the global stop; typed capitals go to the search query instead, which inherits the session track sort). Alt-only bindings because Shift/Ctrl+Enter are indistinguishable from Enter on legacy terminals (issues/completed/025).

### TermDOM notes

Running on `@b9g/termdom` 0.2.3 (upgraded from 0.1.10 via 0.2.0 and 0.2.1; see `issues/completed/004` for the image-support ask 0.2.0 shipped and `issues/completed/018` → `issues/022` for the cell-measurement ask 0.2.1 shipped; 0.2.2 was a types-only republish — nothing else changed; engine facts below re-verified in the 0.2.3 bundle, 2026-10-22).

- Key names are DOM-style: `' '`, `'Enter'`, `'ArrowUp'`, `'PageUp'`, `'Delete'`
- Never `await term.attach()` before registering keydown listeners
- The terminal's cell size is public API since 0.2.1: `await term.measureCell()` resolves `{width, height}` in terminal pixels or `null` (no terminal / no answer; it never returns the engine's 8×16 guess), and a `cellchange` event on the TermDOM announces every new measurement (first answer after `attach()`, font zoom). The controller holds the aspect in `state.cellRatio` (default 2), set from both, and re-fits art/viz on change — the old hidden probe `<img>` workaround is gone (`issues/completed/018`). Caveat: `measureCell()` returns `null` until the attach settles (`attaching` is not attached), so `app.js` passes the un-awaited `term.attach()` promise into the controller, which chains `measureCell()` on it.
- 0.2.x scrolls on keys: Space, ArrowUp/Down, PageUp/Down, Home/End scroll the focused scroller (or the document) unless the keydown handler calls `preventDefault()` — every engine default behind those keys (scrolling, button activation, Ctrl+Z suspend) is gated on `!defaultPrevented`. The keydown guard at the top of the handler in `src/ui/controller.js` cancels exactly the keys we consume (plus Enter on focused buttons) and must stay: without it every play/volume/page press also scrolls the active panel. It deliberately skips ctrl/meta/alt combos so Ctrl-C (exit 130) and Ctrl+Z (suspend until `fg`; since 0.2.1 it stops the whole process group, so it also works under launchers like npm bins) keep their engine defaults.
- Since 0.2.3, a burst of input is handled in one pass (0.2.1 gave each key/mouse/paste its own task): keys and wheel notches arriving together are coalesced per pass, and back-to-back wheel notches at one cell arrive as **one `wheel` event with the summed distance**, as browsers combine them. The keydown guard and the wheel edge guard both read state, not per-event deltas, so neither notices; a trackpad burst just scrolls a panel in one step instead of dozens.
- 0.2.3 makes a **scrolling flex item's min-size content-free** (CSS Flexbox §4.5 — shrink to the container, as browsers do). `.panel-scroll` (`flex: 1 1 auto`) is exactly that item inside the bounded panel shell, so the "document stays exactly one viewport tall" invariant below now holds by spec rather than by luck; re-verify the invariant if a future engine changes flex sizing again.
- Color: 0.2.x does not read `COLORTERM`; it asks the terminal, which Konsole/Alacritty/VS Code/Warp answer wrong (drop to 256 colors). `src/ui/app.js` replicates the old behavior with `colorDepth: 24` when `COLORTERM` says truecolor. Revisit if upstream detection improves.
- `body { min-height: 100vh }` is load-bearing: the document must always be at least one viewport tall so the engine pushes the shell prompt into scrollback and owns the screen from row 0. With a shorter document the frame stays anchored below the prompt and the fixed footer paints past the screen bottom, scrolling the terminal and desyncing the renderer (tab-switch corruption). Bounded panels (`height: calc(100vh - 6px)`) keep the document exactly one viewport tall.
- Fixed chrome (`position: fixed` header/footer) is fine once that holds; the engine repaints it every frame at viewport rows.
- Lists are virtualized (`render`/`paintWindow` in `src/ui/listView.js`): only a window of `.list-item` rows is in the DOM, bracketed by two `.list-spacer` divs whose inline `height: Npx` (px == rows) keep the panel scroller at full list height so element `scrollTop` clamping and wheel chaining behave as with a full render. Invariants:
  - `.list-item` must stay exactly one row (`white-space: nowrap; overflow: hidden` in `style.css`) — window math assumes fixed-height rows.
  - Each active panel is a non-scrolling flex-column shell (`.panel.active` is `display: flex` + `overflow: hidden`, bounded `height: calc(100vh - 6px)`): the `.panel-title` breadcrumb — and the sub-tab row when present — sit pinned above the list, structurally outside the scrollable flow, so breadcrumbs can never move with scrolling. Every list-bearing panel carries the scroll-container role on an inner `.panel-scroll` wrapper (flex-sized inside the same bounded panel height — the document stays exactly one viewport tall), and the title's `margin-bottom: 1px` reserves the clear line between breadcrumb and first row that rows cannot enter (an in-flow list margin would scroll under pinned chrome instead). The wheel guard and scroll listeners resolve that wrapper, and `viewportRows()` measures the chrome above the port (sub-tab row *and* title, each +1 margin row; measured, not assumed — view labels wrap on narrow terminals).
  - Selection-driven renders re-derive the window and reveal via the selected row's `scrollIntoView({ block: "nearest" })` — the engine walks to the panel scroller and clamps. The option is load-bearing: `scrollIntoView` honours `block`/`inline` and defaults to the spec's `block: "start"`, which top-aligns the row on every keypress and can push a *document* scroll into the `min-height` invariant above. `block: "nearest"` is the minimal reveal.
  - Scroll-driven reslicing reads the scroller's `scrollTop` and never writes it. Each scroll container — the `.panel-scroll` wrapper of every list-bearing panel — carries a `scroll` listener (`src/ui/listView.js`) that re-derives `first` from `scrollTop - top` minus `OVERSCAN`. Three engine facts make this work (frame loop: `renderOnce` → `runScrollSteps`): the `scrollTop` setter writes the offset *synchronously* (so a read straight after any write — including `scrollIntoView`'s — is final); the `scroll` event is dispatched from the frame loop *after* the paint, so the handler needs no microtask; and element `scroll` does **not** bubble (only the document's does), which is why the listener is per-container rather than on `document`. Containers are static markup, so one listener each at `init()` cannot leak and tab switch needs no rebinding. `scroll` is not in TermDOM's passive-by-default list (that list is touch/wheel on window/document/documentElement/body only). It catches scrolls no wheel event announces — the reveal from `scrollIntoView`, a clamp after a list shrinks, any future programmatic scroll — which the old wheel+microtask listener missed and left as blank rows (`issues/completed/013` measured the two neutral against each other).
  - `listWindows` carries a `scroll` baseline per container: the panel offset the current slice was derived from. It is settled in `paintWindow` and again after `renderList`'s `scrollIntoView`, and the listener no-ops when the panel has not moved since. Without it the reveal's own scroll event reads as user movement and repaints a second time, shifting the selection from `EDGE` to `OVERSCAN` rows off the window edge.
  - A wheel tick no scroll container can consume chains out of the document to the terminal's own scrollback — TermDOM's `scrollByWheel` turns mouse reporting off and sets `document.visibilityState` to `"hidden"` until the next keystroke. The result is MixShell's frame being scrolled off the screen into the shell's history. The non-passive `wheel` guard in `src/ui/listView.js` (`preventDefault`s exactly the edge ticks — both edges of the active panel's scroller, plus anywhere the pointer is not over a panel) is load-bearing: without it, wheeling up past the top of a list hands the wheel to the terminal. It must stay non-passive (an explicit `{ passive: false }` overrides TermDOM's passive-by-default on `document`/`body`) and must never swallow a tick a scroller *can* consume, since `preventDefault` also skips the engine's own scroll. The scroller is the inner `.panel-scroll` wrapper in every list-bearing panel (the guard resolves it uniformly); reading `scrollTop` off the non-scrolling panel yields top=0/max=0 and swallows every tick. `issues/015` asks upstream for a one-line opt-out.
  - Per-container window state (`first`, `top`, `scroll`) lives in `listWindows`; `top` is the list's unscrolled offset inside its panel (`getBoundingClientRect` diff + `scrollTop`, minus the window's `first` — layout flushes on demand, reads after mutation are fresh).
- Tabs are `<button>` elements inside the header (demo pattern); panels toggle via `.panel`/`.panel.active` display only — never rebuild chrome or swap panel nodes on tab switch
- Keep footer rows and panel content bounded: `overflow: hidden` on `#footer div`; long lines overflow into clipping, not layout

### Utilities

- `src/utils/cellart.js` - Pure helpers for the album-art pipeline: `cellAspect()` (pixel ratio → cell-space ratio, dividing height by the terminal's measured cell height÷width — never assume 2:1), `sampleCells()` (one-pixel-per-cell RGBA → charset cells, upstream #82's sampler) and `sniffImageMime()`. All album-art rendering — every `albumArtStyle`, including `blocks` — happens on `#artCanvas`'s `termdom-cellgrid` context in `src/ui/artPane.js`: the decoded bitmap (via `createImageBitmap`) is drawn with the engine's native half blocks (`blocks`) or downsampled to one pixel per cell and painted as luminance-picked colored glyphs (charsets). There is no `<img>` in the art pipeline
- `src/utils/audioAnalyzer.js` - FFT analysis (Hann window, fft.js). `visualizerQuality` splits in two: analysis half = `QUALITY_PRESETS` fftSize here; render half = bar count in `src/ui/constants.js`'s `VIZ_BARS` (passed via `visualizer.setMaxBars()`). Ballistics (asymmetric attack/release EMA) are time-normalized per fftSize (`attackFactor = 1-(1-f)^(fftSize/1024)`) so every preset responds at the same wall-clock speed. `setSpectrumEnabled(false)` skips the FFT for amplitude-only modes — the controller's `syncVizNeeds()` flips it per mode (bars on, everything else off); the analyzer never knows mode names. Future viz modes: add a renderer + a line in `syncVizNeeds()`; the analyzer needs nothing.
- `src/ui/visualizer.js` - Viz renderers. **All modes draw on the cellgrid** (`drawCells` → `drawBarsCells`/`drawWaveformCells`/`drawMinimalCells`, whole-cell coords; gradient modes quantize to ≤12 flat bands — system-color themes degrade to one band). The 2d bitmap context was removed from the app: its every `fillRect` rasterizes a full-canvas mask (O(bitmap px) per rect — 32 bars at 1440p ≈ 180ms/frame and audio starvation), so never reintroduce per-rect 2d fills. Bars + waveform + minimal share `#artCanvas` with album art — the modes are mutually exclusive, one canvas serves all.
- `src/utils/id3.js` - ID3 metadata reading using `id3js` library
- `src/utils/format.js` - `formatTime()` (mm:ss playback clock)
- `src/utils/debug.js` - `DBG()` (append to `$MIXSHELL_DEBUG_FILE` when set)

### Art sizing

`#artBox` (a plain `div` carrying border + 1px padding) wraps `#artCanvas`;
`fitArtSize()` (in `src/ui/artPane.js`) computes the content box from
`win.innerWidth/innerHeight` (old
`artSizeForWindow` chrome math) and sets the wrapper's inline size. Gotchas,
all measured in the 0.2.0 engine, unmentioned in 0.2.1's release notes: the
engine clamps `max-width`/`max-height`
independently on replaced elements and `object-fit` letterboxes on its own
cell-rounded natural sizes — both reasons the `<img>` path was replaced by
cellgrid `drawImage` (the grid is sized to the bitmap's exact cell aspect, so
half-block art fills it edge to edge); padding+border on a replaced element
yield an unpredictable box (hence the plain-div wrapper); and the cellgrid
context re-derives `cols`/`rows` a frame or more *after* the wrapper resizes,
so every paint polls until the grid matches the fit (`renderArt`'s rAF loop)
or glyphs land in the previous box's grid. The wrapper must never be
stretched: `drawArt` scales the bitmap to the fitted size and centers it in
the grid, but any *unknown* box excess (e.g. a `flex-grow` in the
flex-column main panel) makes the grid unpredictable and the rAF match poll
diverge — `.art` has no flex-grow; `applyArtSize` sets the size inline
(width `cols+4` border+side padding, snug to the art; height
`win.innerHeight - 13` + 2 border-only rows — the full leftover under the
3-text+2-margin track meta, so box + meta sum to exactly the panel height).
Art smaller than the box is letterboxed centered (`dy` offset in
`drawArt`), never stretched to the grid; `fitViz` targets the full box.

## Module System

This project uses ES modules (`"type": "module"` in package.json). Use `import`/`export` syntax throughout.

## Dependencies

Key external libraries:
- **@b9g/termdom** - Terminal UI (DOM API + CSS rendered to terminal)
- **@ffmpeg-installer/ffmpeg** - Static ffmpeg binary (all-format decode backend)
- **speaker** - Audio output (platform-specific, may require native compilation)
- **commander** - CLI argument parsing
- **dbus-next** - MPRIS2 D-Bus service (optionalDependencies; pure JS, Linux desktop integration issues/029)
- **node-web-audio-api** - Web Audio engine backend (optionalDependencies; native prebuilds, lazy-loaded on first play, issues/021)
- **fs-jetpack** - ~~Enhanced filesystem operations~~ removed (node:fs + JSON covers it)
- **jimp** - ~~Album art decoding~~ removed (0.2.0 native `<img>`/cellgrid rendering replaced it)
- **id3js** - ID3 tag reading

## Development Notes

- The project uses a main branch pattern with development on `develop` branch
- Audio playback requires speaker support - may not work in all terminal environments
- Album art display is optional and requires embedded image data (read from tags via music-metadata)

### Theming

Every colour in `src/ui/style.css` reads a semantic CSS variable from `:root`
(`--fg`, `--bg`, `--accent`, `--muted`, `--playing`, `--sel-bg`, `--sel-fg`,
`--border`) — no colour literals outside `:root` and theme blocks. A theme is
one `body.theme-{name}` block assigning those vars; `default` is the classless
`:root` values. To add a theme: write the block in `style.css`, then add the
name to `THEMES` in `src/ui/constants.js` (drives both the body-class toggle
in `applyTheme()` and the settings-panel cycle order). Gotchas: `terminal`
theme uses CSS system colours (Canvas/CanvasText/GrayText/LinkText) resolved
from the user's terminal palette — its selection uses Highlight/HighlightText,
which the engine paints as inverse video, so `.list-item.selected span` must
also carry the selection background (background-colour is not inherited and
the engine derives inverse per element). `#000000` stores as 0 == engine
"default fg" — use a theme bg hex for dark selection foregrounds.

## Issues

Local numbered backlog of feature requests, bugs, and improvement ideas.
One Markdown file per issue.

Filenames are `{NNN}-{slug}.md`: the next free integer zero-padded to 3 digits,
plus a short kebab-case title — e.g. `001-broken-widgets.md`, `002-add-some-feature.md`.

- `issues/{NNN}-{slug}.md` — active issue.
- `issues/completed/{NNN}-{slug}.md` — done. Moved here on completion (preserve filename).
- `issues/deferred/{NNN}-{slug}.md` — parked. Moved here with a `Status: deferred` note explaining what unblocks it.
- `issues/EXAMPLE.md` — format template. Copy to `issues/{NNN}-{slug}.md` to start a new issue.

The whole `issues/` tree is gitignored except `EXAMPLE.md` — issues are local
working state, not shared history. Don't delete completed/deferred files; they
record what was considered and how it was resolved.
