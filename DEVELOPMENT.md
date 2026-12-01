# DEVELOPMENT.md

Technical reference for MixShell contributors (human and agent). The short
version for agents lives in [AGENTS.md](AGENTS.md).

## Getting started

Requirements:

- Node.js **22.12.0 or newer** (declared in `engines`; set by `commander` —
  npm warns on older Nodes rather than failing, so an older Node usually
  installs fine and then breaks at runtime with a module error)
- Linux/macOS/Windows. The static ffmpeg binary ships as an npm prebuild;
  the default engine's `speaker` module is the only dependency that
  compiles from source at install time. On Windows it needs Visual Studio
  Build Tools (the "Desktop development with C++" workload) and Python.
  Without them, `speaker` is skipped (it is an optional dependency) and
  the player falls back to the `webaudio` engine at first play.

```sh
npm install
npm start          # node src/launch.js
npm start -- -d /path/to/music
```

Optional dependencies (npm tolerates their install failing; MixShell runs
without them):

- `dbus-next` — MPRIS2 media-key/desktop integration (Linux desktops)
- `node-web-audio-api` — the alternative audio engine. Its prebuilt
  binaries use the JACK API on Linux: most PipeWire desktops just need the
  `pipewire-jack` package. On Debian/Ubuntu the package installs its
  `libjack` outside the dynamic loader's search path, so context creation
  fails with `DeviceUnavailable` until you launch under `pw-jack mixshell`
  or copy the package's `ld.so.conf.d` example file (see README).

### Install caveats

`package.json` uses npm 12's `allowScripts` allowlist to run only the native
builds we need: `speaker` (optional; skipped if no toolchain exists) and
`better-sqlite3` (13.2.0 ships prebuilds and declares no install script, so
no gyp build runs). npm ignores an `.npmrc`
`allow-scripts` setting while that field exists. `usocket` is deliberately
_not_ allowed: it is an optional native Unix-socket transport for
`dbus-next`, its `node-gyp@7` dependency fails on Node 26 with `gyp ERR!
Completion callback never invoked!`, and its runtime calls the removed
`util.isError`. `node-gyp@13.1.0` is a direct dependency (and the
`overrides` pin) so local installs get a helper new enough for Node 26
and Visual Studio 2026. The pin shapes local installs only: `overrides`
are read from the install root, so `npm install -g` used to get npm's own
older bundled helper — end users now get the direct dependency instead.
dbus-next falls back to `net.Socket`, so MPRIS works
with the `usocket@0.3.0 scripts blocked` warning from `npm ci` — do not
approve that script.

The `test`/`lint` scripts call `node node_modules/<pkg>/bin/...` directly.
A `node_modules` carried over from Windows has cmd-shims in `.bin` that
`exec node.exe` and fail on Linux, and npm on Linux will not replace
non-symlink shims. If a script dies with `exec: node.exe: not found`,
delete `node_modules` and run `npm ci`.

User state lives in one directory, `~/mixshell/` (`config.json`,
`library.db`). Relocate with the `MIXSHELL_DIR` environment variable.

Debug logging: pass `--debug-log-path <file>` — `DBG()` (in
`src/utils/debug.js`) appends to it. Most failure paths (MPRIS, media
keys, device enumeration, engine fallback) log exactly one debug line.
The debug tab in
the UI is likewise developer tooling, hidden behind the `--debug` flag
(footer tab range becomes `1-5` without it).

## Testing

```sh
npm test           # mocha + chai, test/*.test.js
```

Convention across the suite: **injectable constructor options** instead of
module mocking. Components take their external effects as options and tests
pass fakes:

- `Library` injects `dbPath` and `parse` (JSON reviver)
- `audioDevices` / `durationProbe` / `Player` inject `run` (child-process
  exec) and `platform`
- audio engines inject `now` (wall clock, for sink-lead EMA tests)
- `Config` injects `platform` (OS-dependent settings rows);
  `startMediaKeys` injects `spawn`, `platform` and `readyTimeoutMs`

Keep the pattern for new components: anything a test can't otherwise
control (fs paths, process spawns, time) should be a constructor option.
Mocha picks up `test/*.test.js` by default glob.

The run is also sandboxed away from the real `~/mixshell`: `.mocharc.json`
loads `test/support/stateDir.js` before any spec, and it points
`MIXSHELL_DIR` (sampled once, at import, by `src/constants.js`) at a
throwaway temp directory. A test that reaches a real `Config` therefore
cannot clobber the user's `config.json`, `session.json` or `library.db`.
The sandbox is a backstop, not an excuse: stub `config.save` in tests that
don't assert persistence.

## Lint / format

Biome (`biome.json`, pinned devDependency): `npm run lint` /
`npm run lint:fix`. Tabs + LF are enforced by `.editorconfig` too. Three
rules are disabled in `biome.json`: `complexity/noForEach`,
`style/noParameterAssign`, `style/useDefaultParameterLast` — don't churn
existing code to satisfy them.

Run lint before finishing any change.

## Architecture deep dive

Init order in `src/index.js` is strict (AGENTS.md has the one-line list).
All core components are EventEmitters; wiring is event-driven. The details
below are the load-bearing internals.

### Player (`src/components/player.js`)

Facade over the pluggable audio engine (`src/engines/`, `audioEngine`
config key, factory in `src/engines/index.js`). The ffmpeg backend
(`src/engines/ffmpeg.js`) spawns the `@ffmpeg-installer/ffmpeg` static
binary (`-nostdin`, always s16le/44100/2ch on stdout) piped through a gain
transform to `speaker`; for analysis the extractor is position-addressed
(issues/034): buffering only (chunk deque, never concatenated) plus a 12ms
timer that gathers one `audioData` chunk per tick at the audible position —
playing wall time in stream coordinates, 2048-byte-aligned, clamped to
arrived bytes; cadence is timer-paced and sync is exact by construction
because the sink queue _is_ the amount by which the arrival head runs ahead
of the wall clock, so wall time in stream coords IS what is audible now, no
matter how burstily bytes arrive (the early due-gate/floor-gate designs all
inherited the sink's burst cadence — four rounds of gate tuning proved the
tap must be driven by position, not by arrivals). `_trim` drops what the
read pointer has passed (pool ≈ the sink lead; fixed 3s cap only matters if
the pointer stalls; naming gotcha: the pointer is `_readPtr` — `_read`
collides with stream-machinery internals). Position = (seek offset + PCM
bytes pushed − learned sink lead) ÷ 176400 (byte counter carries no wall
clock); seek kills + respawns with `-ss` before `-i`.

Sink-lead sync: the audible output lags the decode tap by everything
buffered downstream (stream pipes + speaker queue + device buffer, ~1s on
PulseAudio setups), so the engine measures `lead = raw byte position −
wall-clock playing time` (paused time excluded, 1.5s warmup per respawn,
EMA τ≈4s applied only in ≥140ms steps so the position clock ignores the
decode-pipe/queue fill-drain sawtooth, clamp [0, 2s], injectable `now` for
tests) and feeds it back two ways: `position` subtracts it (clock/MPRIS
match what is heard; Player.seek reports the clamped target, not the
mid-refill engine position), and `'ended'` fires after the learned delay so
auto-advance waits out the speaker tail (stop/seek cancels); the analysis
tap needs no lead — it reads at wall time, the same identity the estimator
measures, so a fresh pipeline reads from byte 0 immediately and pause holds
the read clock via `hold()`/`resumeClock()`. The learned `leadBytes` is a
device property — it persists across tracks/seeks within the engine
instance. The webaudio engine needs none of this (its tap reads at
`context.currentTime`).

Mute (issues/029) stores `preMuteVolume` and drives the engine gain to 0
directly — never through `setVolume`, which would persist 0 into the
config; any explicit `setVolume` lifts the mute. `Player.ensureEngine()`
(issues/021) rebuilds the engine at the top of `play()` when `audioEngine`
changed — a switch takes effect on the next play, a paused track keeps its
engine, and the swap inherits `muted ? 0 : volume`. Output device
(issues/042): the factory carries `device` through to both engines; Player
resolves it (`MIXSHELL_AUDIO_DEVICE` overrides config `audioDevice`, null =
system default) and `ensureEngine` also rebuilds when the resolved device
changed — same next-play contract; play() now resolves through
`_resolveDeviceForPlay()` (issues/047), which out-of-process-probes the
device (`aplay` canary in `src/utils/audioDevices.js`, probe injectable via
the 4th constructor option) and falls back to the system default with one
`deviceUnavailable` toast when the backend cannot open it — an
engine-tagged sink open failure (`err.device`, issues/047) poisons the
probe cache and retries the same track instead of skipFailed, so a
broken/unplugged device degrades to default rather than flooding the TUI
with ALSA stderr per track; the fallback also clears the config-sourced
`audioDevice` (settings row truthfully shows Default; a
`MIXSHELL_AUDIO_DEVICE` override never rewrites the user's config).
Reality check on the `speaker` backends: Linux (ALSA) honours device
strings (`hw:CARD=x,DEV=n`, `pulse:<sink>`); macOS CoreAudio and Windows
winmm ignore/can't match them (default-only, documented in
`src/utils/audioDevices.js`).

`Player._ensureSpeakerLoadable()` canaries the ALSA `default` device before
the first `speaker` load and forces the webaudio engine for the session on
failure (`engineFallback` event → controller toast), converting the
module-load SIGABRT (see §ALSA) into a graceful fallback.

Track changes pass through a stopped state: every path (`ended`, the
`trackChanged` listener, `next`/`previous`, `skipFailed`, `play()` itself)
stops the engine, and `play()` then awaits the device probe and the
metadata read before `isPlaying` is true again. `stop({ changing: true })`
marks that gap in `isChanging`, cleared when `play` emits or the change
falls through to a plain `stop()`. The UI's idle checks (splash, status
line, seek row) read `isActive` (`isPlaying || isChanging`), so the
outgoing track's art and footer stay up until the next one's arrive.
MPRIS and the macOS helper still report the stop.

### WebAudio engine (`src/engines/webaudio.js`, issues/021)

`decodeAudioData` (whole file → RAM, ~21MB/min stereo float32; documented,
not gated) → source → gain → destination. Context created lazily on first
play (`sampleRate: 44100` + `latencyHint: 'playback'`); `node-web-audio-api`
is lazy-required per play (optional dep missing → `error` event, never a
crash). Position = `context.currentTime - startedAtTime + startOffset`;
**pause = `context.suspend()`** (a paused seek restarts the source on
resume). Programmatic stop/seek bump an epoch that `onended`/decode
closures check (the Rust port fires `onended` on manual stop, like a
browser). Viz tap: 12ms timer interleaves L/R `copyFromChannel` floats read
at the playback position (never `getChannelData` — unreliable upstream);
same cadence as ffmpeg's extractor so ballistics transfer. Gotchas: Linux
binaries are JACK-feature builds — need JACK/pipewire-jack (on Debian
launch under `pw-jack` or add its `ld.so.conf.d` example file), else every
context construction throws DeviceUnavailable → `error` → skipFailed; real
devices ignore the `sampleRate: 44100` request (analyzer ballistics adapt
via the `format` event); no device selection (`MIXSHELL_AUDIO_DEVICE` gets
one debug note, then ignored); `stop()` suspends the context to park the
cpal render loop.

### Playlist (`src/components/playlist.js`)

Queue management with shuffle/repeat modes. Persistence lives in the IO
layer (`src/utils/playlistIO.js`, issues/028); `loadTracks` is the
open-a-playlist entry point. Emits events for track changes.

### Browser (`src/components/browser.js`)

Directory navigation for browsing and adding audio files (extension
allowlist in `src/constants.js`). Tracks navigation history.
`collectAudioFiles(dir)` (issues/039) is the recursive collector for the
folder-level `a` Add all: depth-first, per-directory alphabetical, yields
to the event loop every 50 entries (library-walk precedent), descends only
real directories (Dirent `isDirectory()` is false for symlinks, so links
never escape the tree), skips unreadable dirs and dot-prefixed entries, and
never collects playlist containers (`isAudioFile` already rejects them).

### Library (`src/components/library.js`)

SQLite-backed media library (issues/023, `~/mixshell/library.db` via
better-sqlite3 — all state lives in `STATE_DIR`, issues/030). Incremental
scan of `libraryDirs` (mtime+size skip; the synchronous walk/stat passes
yield to the event loop every 50 entries so the TUI keeps painting,
issues/031); append-only `plays` log + denormalised `play_count`. Query
surface: `groupBy`, `tracksWhere`, `search` (escaped LIKE), `mostPlayed`,
`recentlyAdded`, `recentlyPlayed`, `favourites` (issues/045),
`recordPlay`, `toggleFavourite` (index un-indexed files via the
`ensureTrack` bootstrap so a star is never lost; the scan upsert
deliberately omits the `favourite` column, so rescans never reset it),
`favouritePaths` (drives the browser/playlist `★` icon columns via the
controller's `favPaths` Set, refreshed on every `updated` — which also
re-slices drill snapshots through `libraryPanel.reslice()` since track rows
now carry the flag), `countForRoot` (escaped-LIKE prefix + separator, so
`/music` cannot count `/music2`), `durationsByPaths`/`learnDurations`
(issues/046 duration cache: one batched `json_each` read for the playlist
totals header, only `duration > 0` rows; learned writes are guarded to
empty durations so they never clobber what the scan parsed — staleness
stays the scan's job), `scan`, `close`; events
`scanProgress`/`scanDone`/`updated`.

The `favourite` column has an in-place `ALTER TABLE` migration (pragma
`table_info` check) — first schema bump since issues/023.
Years/genres group NULL/empty under an `'Unknown'` sentinel that
round-trips through `tracksWhere`. Sort controls (issues/033): query
methods take a trailing `sort = { key, dir }` spec resolved through the
`TRACK_SORTS`/`GROUP_SORTS` allowlists — lookup-only, unknown keys fall
back to the built-in default order; **never interpolate caller strings into
SQL**. Constructor injects `dbPath`/`parse` for tests.

### MPRIS (`src/components/mpris.js`)

MPRIS2 D-Bus service on `org.mpris.MediaPlayer2.mixshell` (issues/029) via
dbus-next's non-decorator `Interface.configureMembers()` (its decorator API
needs Babel). Methods Play/Pause/PlayPause/Stop/Next/Previous/Seek/
SetPosition; `LoopStatus`↔`playlist.repeat`, `Shuffle`↔`playlist.shuffle`,
`Volume` = `muted ? 0 : volume` (setter routes `player.setVolume`, lifts
mute); `Metadata` from `buildMetadata()` (pure, exported for tests). State
pushes ride player/playlist events → `emitPropertiesChanged`; `Seeked`
fires on Player's `seek` event. Quit → shared `shutdown()` in
`src/index.js` (SIGINT's handler too). dbus-next is optionalDependencies
(pure JS, no native build). `close()` must `removeAllListeners('message')`
on `bus._connection` before `disconnect()` or the daemon's name-release
traffic hits a closed stream (async uncaught throw) — recheck on dbus-next
upgrade. Every failure path (non-Linux, missing `dbus-next`, no session
bus, name taken) logs one debug line and returns null.

### Media keys (`src/components/mediakeys.js`)

The macOS counterpart to MPRIS (issues/048), with the same contract:
opt-in (`mediaKeys` setting), fire-and-forget right after the MPRIS call
in `src/index.js`, and every failure path (disabled, non-darwin, no
`osascript`, helper crash or timeout before `ready`) logs one debug line
and returns null. `buildState()` (pure, exported) maps the player onto the
helper's state line through MPRIS's `buildMetadata()`, so Now Playing and
`playerctl` always show the same title/artist/album/duration. Linux keeps
using MPRIS; Windows has no helper yet.

The platform piece is a **helper process**, not a native module:
`src/mediakeys/macos-nowplaying.js` is a JavaScript for Automation (JXA)
script run by the in-box `/usr/bin/osascript -l JavaScript`. No npm
package, no compiler, and a helper crash can't take MixShell down. The
protocol is one JSON object per line over the child's stdio. Parent →
helper: `state` (full snapshot on play/pause/resume/stop/metadataUpdate/
seek and on every 1 Hz `timeUpdate` — Now Playing advances its own scrubber
from the playback rate, the ticks only correct drift). Helper → parent:
`ready`, `command` (play/pause/toggle/stop/next/previous) and `seek`
(absolute seconds). MixShell never closes the helper by hand: process exit
closes the pipe, and the helper sees EOF, clears the card and exits.
`close()` (for tests) drops the player listeners and ends stdin, killing
the helper after 2 s if it is still there.

JXA notes — the bridge is the tricky part, so keep these invariants:

- No blocks. Commands are bound with `addTargetAction(target, 'sel:')`
  onto an `ObjC.registerSubclass` class; stdin is read with
  `NSFileHandle.readInBackgroundAndNotify` plus an `NSNotificationCenter`
  observer selector.
- Command actions return `MPRemoteCommandHandlerStatus`: declared
  `'long long'` in `types`, returning `0` (success). `addTargetAction`
  raises "Unsupported action method signature" on a `void` action, which
  kills the helper before `ready`.
- The stdin buffer is an `NSMutableData` (`appendData`). `NSData` is
  immutable and has no append, so the remainder after each line is
  wrapped back with `NSMutableData.dataWithData`.
- `NSApplication.sharedApplication` must exist and get activation policy
  `2` (Prohibited — no Dock icon), or macOS routes media keys to another
  app.
- `MPNowPlayingInfoCenter` is the public API (not private `MediaRemote`).
  The info dict needs a playback rate (1 playing, 0 otherwise) or the
  Control Center scrubber never advances, and `setPlaybackState` follows
  every `setNowPlayingInfo`.
- Info-dict keys are the framework's own `$` constants
  (`$.MPMediaItemPropertyTitle`, …) used as-is. Their exported strings are
  easy to get wrong and a wrong key fails silently, so there are no
  hand-typed fallbacks; a missing constant kills the helper into the
  one-debug-line path. Same reason there are no per-version guards: every
  `MPRemoteCommandCenter` command the script touches exists since macOS
  10.13, older than Node 22's floor (10.15).
- In JXA, zero-argument methods are property accesses
  (`$.NSData.data`, `fh.readInBackgroundAndNotify`) and `long`s arrive as
  strings — hence `Number(...)` around lengths and ranges.
- Inbound lines are split on newline _bytes_ (`NSData.rangeOfData…`)
  before UTF-8 decoding, so a chunk boundary inside a codepoint can't
  corrupt a title.
- The script ends with `main();` returning undefined so `osascript`
  prints nothing of its own to stdout.

`test/macos-nowplaying.test.js` runs the helper's source in `node:vm`
against a fake ObjC bridge. That catches typos and protocol bugs, **not**
bridge semantics — a fake must give every object an `isNil()` and return
objects (not functions) for zero-arg methods, or the script's own
`try/catch` swallows the resulting `TypeError` and the test fails in a
confusing place. Real bridge behaviour still needs a Mac: the helper was
last run on macOS 27.0 (keys, Now Playing card, pause, stop and EOF). The
fake refuses a `void` action and has no append on `NSData`, the two
bridge mistakes that run found.

### UI (`src/ui/`)

TermDOM-based interface (`@b9g/termdom`). `app.js` bootstraps (loads
`index.html` + `style.css`, attaches terminal); `controller.js`
orchestrates (events, keys, panel rendering, tab/cursor state, and the
Ctrl+F filter mode — issues/040: browser/playlist tabs only; render-time
slice with a filtered-index → real-index map that mid-filter actions and
closeFilter resolve through; arrows/page keys fall through so the filtered
list stays walkable, plain Enter commits and closes); `listView.js` owns
windowed lists (windowing, per-container scroll listeners, row `dblclick`
→ `onActivate` — issues/044: second click of an engine-synthesized
double-click runs the tab's Enter action via `activateRow`, modifiers
mirror Alt/Ctrl+Enter, settings/debug stay click-only and the playlist save
prompt suppresses it); `artPane.js` owns the art/viz canvas pipeline (dual
canvases — art always plain-2d with engine-managed fallback, cellgrid
canvas shared by the viz modes and charset art styles, art fit + paint,
viz frames, FPS overlay, issues/035); `libraryPanel.js` owns the library
view stack, drill navigation, search input and sort state (issues/033: `S`
cycles / `D` flips per view-kind; drill-stack levels carry
`{ baseLabel, query }` so a cycle re-queries the snapshot; the breadcrumb
suffix `· ↓ Year` keeps the order visible); `settingsPanel.js` owns the
settings sub-screens (rows come from Config's `settingsViews` getter) **and
the `applySelected()` config switch** (keyed on the selected row's path;
view-key-only side effects — theme body class, art repaint — come back as
injected callbacks), plus the Library → Library Dirs root list (issues/031:
live `libraryDirs` rows with `countForRoot` counts, permanent
`Add directory…` hint row; `Del` asks Y/N to remove then offers a rescan,
`←` ascends and restores the cursor); `playlistPanel.js` owns the playlist
save prompt (key-capture mode with in-place cursor, `PROMPT_PARKED_KEYS`)
and the open flow (`openBrowser`/`openFile`); the controller renders the
prompt line and routes keys through the panel; the playlist header carries
queue totals (issues/046: `N tracks · total · left · k unknown` via the
`durations` service — cache-only reads per render, `left` walks the
shuffle order minus elapsed, and `timeUpdate` refreshes the header text
only, 1 Hz, so the list window never moves); playlist rows append the
known length (`name · 3:45`, same cache, unknown rows get none — the
Ctrl+F haystack stays name+path); `subtabs.js` is the shared sub-screen
tab-row factory — routes click and `[`/`]` paths through one `set` →
`onChange` so view-switch side effects live only there; `ui/constants.js`
holds UI data (TABS, VIZ_MODES, VIZ_BARS, shortcuts, THEMES, ART_STYLES,
OVERSCAN/EDGE); `visualizer/` renders the viz modes; `dom.js` exposes
`makeEl(document)`. Tabs switch via keys 1-6 or mouse click. Sub-screen
panels (`.panel-subtabs`) pin an inner row of view tabs above their list,
with the list inside a `.panel-scroll` wrapper.

Key-capture modes (playlist save prompt, Ctrl+F filter, library search)
sit **above** the digit/global key handlers — every printable key must land
in the text input, so `1-6`/`q`/`s`/`n`/`p` must not fire while a prompt is
open. Any new text-input mode needs the same interception.

### Config (`src/components/config.js`)

`node:fs` + JSON, persists user settings to `config.json`. Settings
sub-screens are the `settingsViews` getter. Row labels interpolate config
values, so the getter must be re-read per render — the panel snapshot is
only safe for view keys/labels. `audioDevice` (issues/042, default `null` =
system default) is the stored speaker backend string; the "Output device"
settings row (first under Settings > General) cycles `Default` + the
session's enumerated devices — Enter enumerates (async, "Listing output
devices…" toast) then cycles, the label interpolates `friendlyDeviceName()`
(raw string fallback while the cache is cold). A real `<select>` was tried
and reverted: termdom's select keydown is the event's default action (arrow
`preventDefault` breaks it), the top-layer picker drops DOM focus, and the
windowed renderer would need move-never-detach paint just to keep it alive
— cycle won on keyboard ergonomics.

### Screens and keyboard shortcuts

Defined in `src/constants.js` (screens: main, browser, playlist, library,
settings, debug — read the file for the full key map). Non-obvious
gotchas:

- Ctrl+F (issues/040) opens filter-as-you-type on the browser/playlist
  tabs — the deviation from the issue's type-to-search keeps plain letters
  firing shortcuts (`f` favourite, `1-6` tabs, `q`…). While filtering,
  printable/Backspace/Delete/Home/End/Left/Right edit the query (save-prompt
  precedent, visible in the panel title as `· Filter: "…"▌`); arrows/
  PageUp/Down fall through so the filtered list stays walkable; Esc clears
  and closes; leaving the tab clears. Plain Enter closes the filter first
  so the action runs on the restored real cursor; Alt/Shift/Ctrl+Enter
  queue the filtered selection without closing. The filter is a
  render-time slice with a filtered→real index map — it never mutates
  `Browser.entries`/`Playlist.tracks` (playlist `u`/`d` move on real
  indexes; the filtered cursor stays put). Ctrl+F again while open is
  swallowed; issues/043 Home/End list jumps must respect the input-mode
  interception.
- ENTER (play view) clears + replaces the playlist with all tracks in the
  browser dir / library level and plays the selected track; dirs/groups
  still drill (issues/039 revision: Enter on a directory keeps drill-in —
  the folder-tree play mode was reverted, `a` Add all is the recursive
  path).
- Alt+ENTER (queue at bottom) / Alt+J (queue after current) keep working
  everywhere; Shift+Enter (queue bottom) and Ctrl+Enter (queue next)
  joined as alternates on terminals whose keyboard protocol reports the
  modifier (termdom 0.2.6, issues/completed/036) — legacy terminals encode
  them as bare `\r` and keep meaning play, and the decoder never invents
  `shiftKey` for it (verified in `decodeKeyToken`, so the 025 hazard stays
  closed). Ctrl+J (queue next) is legacy-safe on every terminal: legacy
  `\n` decodes truthfully as ctrl+j. Footer hints stay on the Alt
  spellings.
- S/D (library sort cycle/direction-flip, issues/033) are capitals because
  lowercase `s` is the global stop; typed capitals go to the search query
  instead, which inherits the session track sort.
- Playlist-tab `w`/`o` (issues/completed/028): the save prompt is a
  key-capture mode installed above the digit/global handlers — every
  printable key lands in the path text, so it must intercept before `1-6`
  tab switching and the `q`/`s`/`n`/`p` globals.
- Footer seek bar (issues/038, completed): `#seekRow` (`<progress>` +
  clock) is the first footer row. `#seekRow.hidden { display: none }`
  hides it when stopped but keeps its row blank, so the footer's count —
  packed local lines + packed global lines + seek + status — never
  changes when playback starts. `#footer { justify-content: flex-end }`
  pins rows to the bottom; body padding, `#footer` and `.panel.active`
  heights all derive from the row counts JS sets on `:root` (issues/066).
  Fill is driven from `renderSeekBar()` (plain
  DOM per timeUpdate, 1 Hz playing / frozen paused — never canvas).
  Click-to-seek computes the fraction from `clientX` against
  `#seekBar`'s own `getBoundingClientRect()` — the engine's hit test
  retargets shadow bar/track parts to the host, but part rects are not
  stable denominators. Bar colours ride the engine's pseudo-element
  hooks: `::-webkit-progress-bar` = track (muted),
  `::-webkit-progress-value`/`::-moz-progress-bar` = fill (accent).

## TermDOM notes

Running on `@b9g/termdom` 0.2.7.

- 0.2.6 kitty graphics: in kitty/Ghostty, images and canvases draw as real
  pixels instead of half blocks (new engine default; `images: "cells"` /
  `canvas: "cells"` on `new TermDOM()` opts out; tmux needs
  `allow-passthrough`). Investigated + shipped (issues/035): a plain-2d
  canvas DOES ride the pixel path — the engine ships its bitmap as a kitty
  graphics image at the box's full cell-px resolution (zlib-deflated RGBA,
  cached per version), falls back to a half-block raster silently (no
  kitty, or a box over the engine's `MAX_PLACEHOLDER_CELLS = 297` cells
  per axis). Album art always draws on a plain-2d canvas — no capability
  switching in MixShell, the engine's auto fallback is the capability layer
  (verified kitty native + Konsole fallback, issues/035). The visualizer
  stays on the cellgrid — the kitty path re-uploads the whole bitmap per
  frame (no dirty rects), ruinous at animation cadence. Per-frame
  re-encode also means a static art canvas is one upload per change — the
  exact shape art needs.
- 0.2.6 color readback: computed colours come back as CSS Color 4 writes
  (`#f00` → `rgb(255, 0, 0)`). `vizColor()` in `src/ui/artPane.js` passes
  readbacks straight to canvas `fillStyle`, which parses either form —
  never compare a readback against a literal hex. The `#000000` = engine
  "default fg" theme gotcha (§Theming) concerns writes; re-verify the
  terminal-theme inverse-video selection after any engine upgrade.
- 0.2.6 keys: Escape, Ctrl+Enter, Shift+Enter and Ctrl+Tab arrive as
  distinct keys on kitty-protocol/tmux/xterm terminals (Alt remains the
  only universally safe modifier — the 025 bindings were revived as
  issues/completed/036 after verifying in the engine source that legacy
  terminals report no spurious modifiers on Enter); Shift+A–Z report
  `shiftKey` everywhere. 0.2.6 also dropped the
  `linebreak`/`bidi-js`/`arabic-persian-reshaper` deps (smaller install).
- Key names are DOM-style: `' '`, `'Enter'`, `'ArrowUp'`, `'PageUp'`,
  `'Delete'`
- Never `await term.attach()` before registering keydown listeners
- Cell size is public API: `await term.measureCell()` resolves
  `{width, height}` or `null` (never the engine's 8×16 guess), and a
  `cellchange` event announces every new measurement. Caveat: returns
  `null` until the attach settles, so `app.js` passes the un-awaited
  `term.attach()` promise into the controller, which chains `measureCell()`
  on it. The controller holds the aspect in `state.cellRatio` (default 2)
  and re-fits art/viz on change.
- 0.2.x scrolls on Space, arrows, PageUp/Down, Home/End unless the keydown
  handler calls `preventDefault()`. The keydown guard at the top of the
  handler in `src/ui/controller.js` cancels exactly the keys we consume and
  must stay: without it every play/volume/page press also scrolls the
  active panel. It deliberately skips ctrl/meta/alt combos so Ctrl-C (exit
  130) and Ctrl+Z (suspend; stops the whole process group since 0.2.1)
  keep their engine defaults.
- Wheel → scrollback handoff (issues/015): since 0.2.5 the engine hands the
  mouse to the terminal's scrollback only over the shell's rows above the
  page; a full-screen app (`body { min-height: 100vh }`, document fills the
  viewport from row 0) has no such rows, so the tick MixShell used to leak
  (frame scrolled off-screen, document hidden) is structurally gone. The
  former non-passive `wheel` edge guard in `src/ui/listView.js` was removed
  in the 0.2.5 upgrade, verified interactively on Konsole + tmux
  (issues/completed/015). If a future engine version reintroduces chaining
  (or an app page ever leaves shell rows above it), restore the guard from
  issues/015 — it had to `preventDefault` exactly the unconsumable ticks
  (both edges of the active panel's `.panel-scroll` scroller, plus anywhere
  not over a panel) and never swallow a tick a scroller could consume.
- Alternate screen (issues/069): `src/ui/app.js` calls
  `document.documentElement.requestFullscreen()` synchronously right after
  kicking off `term.attach()`. TermDOM switches to the alternate screen
  (`?1049h`) only while the document has a fullscreen element, and the
  first render otherwise paints on the main screen — the prompt scrolls
  away and stays gone after `?1049l`. On 0.2.7 `attach()` marks the
  document visible before that first render, so the early call is
  accepted; never move it after the awaited attach. Exit paths hand the
  terminal back through `dispose()`, which skips the whole-document
  reprint when closing fullscreen: `handleError` awaits it, `quit()`
  reaches it through `win.close()`, and `SIGTERM` shares the `SIGINT`
  shutdown. A hard kill (`kill -9`) leaves the terminal on the alternate
  screen. The layout break that rejected fullscreen on 0.1.3 (nodes
  created or display-flipped after fullscreen enter stay height 0,
  `issues/completed/001`) does not reproduce on 0.2.7: verified under a
  pty — a new node and a display flip both measure 1 row. Known on kitty
  (0.2.7): after exit the shell prompt returns on the bottom row. The
  engine's `disengage` writes the panic `?1047l` (no cursor restore) before
  the queued `?1049l`, and kitty ignores a bare `?1049l` once the main
  screen is back; reported upstream (bikeshaving/termdom).
- `devicePixelRatio`: since 0.2.5 the default `"auto"` guesses 2 when the
  reported cell is taller than 24 px, making CSS pixels half a cell on such
  terminals (pages render ~2x there). MixShell's cell math is
  scale-invariant — `measureCell`/`cellchange` feed a `height/width` aspect
  and the cellgrid divides box by cell px, both in CSS px — so nothing
  changes, verified on the dev Konsole (11×25 px cells;
  issues/completed/018 — the >24px heuristic did not misfire on it, but the
  release notes also claim "Konsole keeps ratio 1", so treat other
  large-font 1x terminals as unverified). If cols/rows ever halve somewhere,
  pass `devicePixelRatio: 1` to `new TermDOM()` in `src/ui/app.js` (same
  precedent as the `colorDepth` workaround).
- `body { min-height: 100vh }` is load-bearing: the document must be at
  least one viewport tall or the frame anchors below the shell prompt and
  the fixed footer paints past the screen bottom, scrolling the terminal
  and desyncing the renderer (tab-switch corruption). Bounded panels
  (`height: calc(100vh - 7px)`) keep the document exactly one viewport
  tall. Since 0.2.3 a scrolling flex item's min-size is content-free (CSS
  Flexbox §4.5), so `.panel-scroll` shrinks to the container by spec —
  re-verify if the engine changes flex sizing.
- Fixed chrome (`position: fixed` header/footer) is fine once the above
  holds; the engine repaints it every frame at viewport rows.
- Color: 0.2.x asks the terminal instead of reading `COLORTERM`, which
  Konsole/Alacritty/VS Code/Warp answer wrong (drop to 256 colors).
  `src/ui/app.js` forces `colorDepth: 24` when `COLORTERM` says truecolor.
- Input bursts are coalesced per pass and back-to-back wheel notches arrive
  as one summed `wheel` event (0.2.3); the keydown guard reads state, not
  per-event deltas, so it is unaffected.

### List virtualization

Lists are virtualized (`render`/`paintWindow` in `src/ui/listView.js`):
only a window of `.list-item` rows is in the DOM, bracketed by two
`.list-spacer` divs whose inline heights keep the scroller at full list
height. Invariants:

- `.list-item` stays exactly one row (`white-space: nowrap; overflow:
  hidden`) — window math assumes fixed-height rows.
- Each active panel is a non-scrolling flex-column shell; the breadcrumb
  and sub-tab row sit pinned above the list, structurally outside the
  scrollable flow. The title's `margin-bottom: 1px` reserves the clear
  line rows cannot enter. `viewportRows()` measures the chrome above the
  port (sub-tab row and title, each +1 margin row) — measured, not
  assumed, because labels wrap on narrow terminals.
- Selection-driven reveals use `scrollIntoView({ block: "nearest" })` —
  the option is load-bearing: the spec default `block: "start"` top-aligns
  the row on every keypress and can push a document scroll into the
  `min-height` invariant above.
- Each `.panel-scroll` wrapper carries a `scroll` listener that re-derives
  `first` from `scrollTop` (read only, never written). Element `scroll`
  does not bubble (only the document's), hence per-container; containers
  are static markup, so listeners bind once at `init()` and never leak. It
  catches scrolls no wheel event announces — the reveal from
  `scrollIntoView`, clamps, programmatic scrolls.
- `listWindows` carries a per-container `scroll` baseline (the offset the
  current slice was derived from); the listener no-ops when the panel
  hasn't moved — without it the reveal's own scroll event reads as user
  movement and repaints a second time, shifting the selection further off
  the window edge.
- Tabs are `<button>` elements in the header; panels toggle via
  `.panel`/`.panel.active` display only — never rebuild chrome or swap
  panel nodes on tab switch.
- Keep footer rows and panel content bounded: `overflow: hidden` on
  `#footer div`. Rows wrap deliberately now (issues/066):
  `packShortcuts()` packs each row in JS and `renderShortcuts()` emits one
  `.shortcut-line` per line. The footer's height comes from the
  line count — see Responsive layout.

### Responsive layout

Aim for responsive layout rather than hard-coded values, wherever
practical. The engine implements the web layout model — flexbox, `vh`,
`calc()`, custom properties — so the responsive techniques of the web are
the default tools here; a literal size is the workaround, not the other
way round.

- **One source per size.** A size that other sizes depend on is
  calculated once in JS. Everything that relies on it derives from that
  number and keeps its default proportions. Never repeat it as a literal
  somewhere else: copies drift.
- **Derive, don't copy.** A JS budget takes the real value instead of a
  constant that happens to match the CSS — calculated from what was
  rendered, or measured. Both have a precedent: `viewportRows()` in
  `src/ui/listView.js` measures the rows above the port, "measured, not
  assumed"; `boxRows` in `src/ui/artPane.js` no longer works from the
  window — issues/066 retired that in favour of the next bullet: it
  reads the laid-out box.
- **Let the layout size what depends on its surroundings.** A budget
  knows only what JS tells it; the layout knows the real chrome. Where
  an element must fill the rows left around it, flexbox does that
  (`flex: 1 1 auto; min-height: 0`) and JS reads the result back after
  layout. issues/066 moved the art box and the idle splash to this rule.
  The art box's computed height assumed a three-row track meta block and
  cut the track info whenever a long value wrapped; the splash's was
  computed from the window and stops fitting once the header wraps. The
  old caution against it — "reading the panel mid-layout is unstable" —
  was re-measured on 0.2.7: the box's rect is correct straight after the
  change that sized it. The cellgrid still lags a render (see Art
  sizing), so the poll stays. Key a canvas's refit on the size read back
  from it, never on the window's: the canvas now changes size whenever
  the chrome does.
- **Fixed chrome may stay literal** where deriving it is not practical:
  the `#content` border. The header's one row is not such a case: its
  tab bar wraps on narrow terminals, so its height is a row count too —
  `Math.round(#tabs.getBoundingClientRect().height)`, re-measured on
  every render (issues/066).
- **Check it headless.** The engine renders without a terminal: a
  `ProcessLike` stand-in whose `stdout` has `columns` and `rows` and
  discards writes goes into `transportFromProcess()`, the document is
  built as `src/ui/app.js` builds it, and `renderANSI()` returns the
  screen as text (`getBoundingClientRect()` gives the boxes; one cell is
  one pixel). The footer and header measurements in issues/066 were made
  that way. Two traps: a unitless custom property is dropped inside
  `calc()` — set it as `4px`, not `4`; and `src/ui/index.html` ships the
  footer rows empty (`renderShortcuts()` fills them), so fill them
  before measuring — an empty row has height 0. A third:
  `win.requestAnimationFrame` exists headless but never fires without
  `attach()`, and `renderANSI()` does not flush it, so a headless test
  injects a `win` whose `requestAnimationFrame` calls back (the factories
  in `src/ui/` take `win`). Make it a `Proxy` that binds every other
  member to the real window: on an object made with `Object.create(win)`
  the engine's `getComputedStyle` throws `TypeError: Illegal invocation`.

The footer is the case in point. issues/066 retired the hard-coded
heights. `renderShortcuts()` packs both footer rows and sets
`--footer-rows` to `local lines + global lines + 2` (seek, status);
`--header-rows` is measured from `#tabs`. Both land on `:root` as px lengths
and drop straight into `calc()` for `body` padding,
`#header`, `#footer`, `.panel.active` and `.toast` in
`src/ui/style.css`. `viewportRows()` in `src/ui/listView.js` takes
`win.innerHeight - footerRows - headerRows - 2` minus its measured chrome;
`boxRows` in `src/ui/artPane.js` and `fit()` in `src/ui/splash.js` read
their flex-sized boxes back. The seek row hides with
`#seekRow.hidden { display: none }` but its row stays reserved; the art
box no longer assumes a three-row meta block, so a long title no longer
gets clipped. `#seekBar { flex: 1 1 auto }` is the model for the row:
the bar takes the width left beside the clock. Headless tests in
`test/layout.test.js` hold every tab to one screen line per row and every
shortcut to one visible occurrence (see "Check it headless" above).

## Art & visualizer pipeline

**All viz modes draw on the cellgrid `#vizCanvas` — never reintroduce
per-rect 2d fills** (every `fillRect` rasterizes a full-canvas mask: 32
bars at 1440p ≈ 180ms/frame and audio starvation), **and never move the
viz onto the kitty pixel path either** (issues/035 measurement: the engine
re-uploads the whole canvas bitmap per version bump — ~1MB+ RGBA
deflate+base64 per frame at animation cadence). Album art stays on the
plain-2d `#artCanvas` — the engine's auto fallback (kitty pixels vs
half-block raster) is the capability layer; there is no `<img>` in the art
pipeline. All five renderers — bars, waveform, VU, circles and cube —
share `#vizCanvas` (always cellgrid, separate node from the art canvas);
they are mutually exclusive with album art.

### Art sizing

`#artBox` (plain div with border + 1px padding) wraps `#artCanvas` +
`#vizCanvas`; `fitArtSize()` (in `src/ui/artPane.js`) sets only the
wrapper's inline width from `win.innerWidth` — the panel's flex rule gives
it the rows left under the track meta (issues/066). Invariants (measured on the
0.2.0 engine): the engine clamps `max-width`/`max-height` independently on
replaced elements and `object-fit` letterboxes on cell-rounded natural
sizes — both reasons the `<img>` path was replaced by canvas `drawImage`;
padding+border on a replaced element yield an unpredictable box (hence the
plain-div wrapper); and the cellgrid context re-derives `cols`/`rows` a
frame or more after the wrapper resizes, so the cell renderer's paint
polls until the grid matches the fit (`renderArt`'s rAF loop — the bitmap
art path needs no poll: its bitmap is version-stamped and the engine
rescales it on relayout). The wrapper's height is no longer computed at
all: `.art { flex: 1 1 auto; min-height: 0 }` lets the panel size it and
`boxRows()` reads the rows back after layout (issues/066); measured on
0.2.7, the grid then follows the box and a long meta block pushes the box
down instead of being clipped. A border-only box leaves the canvas zero
high — `drawArtPixels` skips the draw then. Width stays inline and snug
around the art; art smaller than the box is letterboxed centered, never
stretched; the viz wrapper is sized to the bars, not the bars to the
wrapper: `fitVizBox()` picks `numBars` (quality cap vs the 2-cell bar +
1-cell gap stride that fits the width budget) and sets width `3n-1+4` so
`bars.js` divides the grid into identical-width bars (Bresenham
placement: 1-cell gaps, widths ±1 whenever cols isn't a fit), with
`maxBars` in the refit key so quality changes resize the box without a
terminal resize. Both refits share `artAvailW` (from `win.innerWidth`) but
take the row budget from the laid-out box; `renderArt` nulls `vizKey` after
resizing the wrapper or the next `drawViz` would keep the art-sized box.

### Idle splash (`src/ui/splash.js`, issues/049)

While nothing is playing (startup, or after stop — a paused track keeps
its art) `renderMain` hides the art box and shows `#splashCanvas`, a
cellgrid letter field modeled on the canvas behind opencode.ai/font's
wordmark: random letters cut from the wordmark ("mixshel") fill the grid
(seeded per cell by a sin hash, so refits keep surviving letters), the
centre row spells "mixshell" locked at ink, and a mouse-driven energy
field flips letters through the cycle and climbs a faint → ink → accent →
inverted ladder, with ripples off moves/clicks and a pointer halo. One
plain terminal character per cell — same sanctioned animation path as the
viz, never 2d fills or kitty pixels. Mouse frames emit only dirty cells
(per-cell diff), and the rAF loop runs only while the pointer or ripples
are live; the `mousemove`/`mouseleave`/`click` listeners attach only
while the splash is visible, which is also what keeps termdom's mode-1003
hover reporting off during playback. The grid re-fit polls for the
cellgrid's delayed cols/rows re-derivation like `renderArt`, keyed on the
canvas's own size + cell ratio + theme colors so a theme switch repaints
and a chrome change refits. issues/066 replaced the inline
`targetCols`/`targetRows` budgets with
`flex: 1 1 auto; min-height: 0; width: 100%`; `fit()` reads that box after
layout. Measured on 0.2.7, the grid then follows the canvas.

### Visualizer modes

`src/ui/visualizer/` renders the modes: a facade owns analysis state and
one mode registry; every module draws only on the cellgrid `#vizCanvas`
(invariant 1 — see `visualizer/grid.js`). The renderers are mutually
exclusive with album art. The per-rect 2d bitmap path was removed: every
`fillRect` there rasterized a full-canvas mask (O(bitmap px) per rect —
32 bars at 1440p ≈ 180ms and audio starvation), so only cellgrid writes
remain, including the cube's half-block glyphs.

#### Bars

Full-width spectrum, low frequencies left → high right. Bar count is the
quality cap vs the 2-cell bar + 1-cell gap stride that fits the width
budget; `fitVizBox()` sizes the wrapper to `3n-1+4` so the grid divides
into identical bars. Placement distributes cols across bars exactly —
each bar takes its Bresenham share of the non-gap cells, widths ±1 —
because rounding `stride×i` made gaps vary 0-3 cells and
`floor(stride×⅔)` flipped to 1-cell bars near the 3-cell stride boundary
(an 87-col terminal drew 2-cell bars where a 131-col one drew 1-cell).
Bar values are log-spaced bands (hearing is logarithmic: bar 0 spans a
few bins, the last spans hundreds), each bar the peak magnitude in its
band with log10 height scaling; bin 0 (DC) is skipped and edges forced
strictly increasing so every bar owns a distinct bin. Multiplier tiers
(500/250/125 at ≤16/≤32/more bars) keep a full mix spanning the range —
per-bin peaks on real music run ~0.02 (vs a pure tone's 0.12), so K=250
at 19 bars reads ~78% with headroom for transients. Tops quantize to
half-rows through the shared half-grid; the vertical gradient quantizes
to horizontal bands (flat colours only on the grid), accent at the
bottom rising to playing at the top, capped at 12 bands (fewer read as
coarse steps on a meter). Empty `frequencyBins` blank the bars, like
waveform — the analyzer empties bins when spectrum analysis is off, so
this shows around startup and mode switches.

#### Waveform

Mirrored spectrum on the grid: contiguous 1-cell columns, low left →
high right, from the same bar values as bars. Each column grows from the
mid cell's centre line outward in half-row steps through the shared
half-grid, so the bars gradient folds — band 0 (accent, the bars' base
colour) caps the mid cell, playing sits at both extremes symmetrically.
No stride/gap and no `maxBars` cap: the cap exists to stretch gapped
bars, while contiguous columns already fill the width. Full-scale
columns mirror about the mid row (odd row counts leave a half-cell tip
at each edge; even counts stop short of the top). Empty bins blank.

#### VU

Stereo vertical level meter, first in the cycle after album art, on a
square canvas (the registry's `box: 'square'`, shared with circles and the
cube). Two bars ~50% width each read the analyzer's per-channel envelopes
raw and absolute (VU-reference gain ×5 lives in the analyzer — no
auto-gain, which would read maxed at every steady volume); missing
channel data mirrors the mono envelope. Gradient runs playing at the
bottom to accent at the top, one band per row (the bars 12-band cap
reads as coarse steps — the eye tracks the top edge).

VU is deliberately excluded from the half-block pipeline: the always-on
worst case, a solid near-full fill across the canvas every frame, where
per-cell emits starve audio at 4K even as plain `fillRect`s (~17k
single-cell ops/frame ≈ 500k+ context calls/s; termdom's `fillText` —
grapheme segmentation + bidi per call — makes the half-grid glyph path
far worse). It draws whole-row fill runs (O(rows) wide fills), with a
single-band fallback on system colour names; bars/waveform keep the
half-grid because their coverage rides the music and band-uniform cells
keep per-cell emit cost at bars-mode levels. Do not reintroduce per-cell
VU rendering — the regression test "stays off the half-block pipeline"
locks it.

A dB scale (0/-3/-6/-10/-20, `DB_TICKS` in `vu.js`, tick d at level
10^(d/20) of the height) sits in the centre gap (widest label length
plus two margin cells, so 5 cells for `-10`/`-20`), drawn with cellgrid
`fillText`, skipped under 10 rows — behind that gate ticks stay
on-canvas and distinct (min spacing 1.85 rows). Tick rows use the same
`rows − round(level·rows)` math as the bar tops; no track/background
columns — bars only, on the cleared canvas.

#### Circles

Two centred rings (kick accent, snare playing), radii from per-band
pulse levels, edges fading to theme bg over ~2 cells in three colour
steps (the cellgrid has no alpha); snare paints last and wins overlap,
idle collapses to a tiny base ring. Onsets run once per analysis payload
on two bands defined as bin fractions of Nyquist: kick ≈ 40-160Hz,
snare ≈ 1.5-6kHz (bass fundamentals stay out of the kick band, cymbal
wash out of the snare band). Edges come from `onsetBandEdges(binCount,
sampleRate)` — fftSize changes the bin count, not the bin→Hz scale, so
the Hz range holds at every quality preset and at any reported rate
(the analyzer defaults to 44100); payloads without a sample rate fall
back to 44100. The kick is tonal — a couple of hot bins — so its metric
is the band peak; a snare is broadband, energy spread over ~100 bins
each ~25× tinier, so its metric is the band mean. `stepBand` gates on
positive flux (sustained material rides the level, never gates) against
a lock-in top with instant attack and τ ≈ 4s decay, comparing against
the pre-attack value so rising hits read at true strength; arming
requires a dip below the last hit's plateau or a 400ms timeout, so a
sustained tone's slow attack can't re-trigger past the 120ms refractory
window. Floors scale with the metric's range (kick's peak-bin magnitudes
run ~25× the snare's band-mean). Pulse strength is relative to the
pre-hit top (strongest recent hit = full radius, weaker ones scaled).
Level uses a fast trailing EMA (τ ≈ 0.06s) so dips between hits survive;
release τ is shorter for snare than kick. Rings rasterize per half-row
through the shared half-grid — per-half distance test, |d−1| quantized
against the fade width into a colour band — which loses the whole-row
staircase; later writes win overlaps, so kick is painted before snare.

#### Cube

One wireframe, square box branch shared with circles/VU, tumbling on two
analysis-clock angles (rotation is stepped in `update()` from the
analyzer's dtSec, so it never stalls between draws and stays draw-FPS
independent). Its half-edge scales with a single pulse level fed by
_both_ circles onset bands — any hit lifts the pulse to the hit's
strength (τ = 0.3s release), and the most recent hit's band picks the
edge colour (kick → accent, snare → playing). `cube.js` rotates
the ±1 corners (X then Y), perspective-divides at FOV 4 (> √3, so the
divide stays finite), and budgets the half-edge at maxR/2 — the widest
projected corner reach is ~1.92 half-edges at FOV 4 (magnification peaks
with the corner just off-axis), so every rotation stays on-grid; the row
span divides by the cell ratio like the rings so faces read square.
Edges rasterize far-to-near into a half-row buffer (`makeHalfGrid` +
`halfLine`, Bresenham in half-row space, bounds-guarded; later writes
win slots, so a shared cell can keep a far half beside a near half) and
`emitHalfCells` turns each cell's half pair into the cheapest cellgrid
op — `fillRect` for a uniform cell, a `▀`/`▄` glyph over the cleared
cell for a single half (the VU dB scale relies on the same cleared-bg
behind glyphs), bg fill + `▀` when the halves differ. That is 2×
vertical resolution at O(cells) writes, still pure cell ops — the
2d-bitmap ban (invariant 1) is about the O(bitmap) rasterizer, not
glyph compositing. Far edges dim halfway to the theme bg for a depth
cue, and unparseable system colour names collapse the palette to one
flat band.

#### Shared raster and colour helpers

`grid.js` owns the half-grid (`makeHalfGrid`, `halfLine`, `emitHalfCells`)
used by bars, waveform, circles and cube; VU is the exception. `color.js`
parses hex/rgb() theme values, builds gradients and ring fades, and
provides the one band lookup that collapses unparseable system colour
names to a single band for all five renderers.

Adding a mode touches three registration points: `VIZ_MODES`
(`ui/constants.js`), the `visualizerMode` config default
(`src/constants.js`), and one `MODES` entry in
`src/ui/visualizer/index.js` (`needsSpectrum`, `box`, `update`, `draw`).
`MODES` drives the dispatch, spectrum need and box shape — no per-mode
branches remain in the controller, art pane or facade.

### Audio analysis (`src/utils/audioAnalyzer.js`)

FFT (Hann window, fft.js). `visualizerQuality` splits in two: analysis
fftSize here (`QUALITY_PRESETS`), render bar count in `VIZ_BARS` (via
`setMaxBars()`). Ballistics are time-normalized per fftSize (preset speed)
and per wall-clock delta measured in `process()` (lump-invariant: the
chunk's dtSec is divided across its windows, so a burst of N windows in one
chunk steps exactly like N evenly spaced ones). The sub-window remainder
carry is UNCONDITIONAL — gating it on "this chunk completed a window"
starves the FFT path at high quality (2048-sample window vs 512-sample
chunks = no window ever assembles; issues/034 freeze). The
`visualizerSmoothing` setting maps ×2/×3 onto attack/release
responsiveness (default 0.3 → attack τ ≈ 60ms; capped 0.95) — the raw
setting read sluggish once the position-addressed tap (issues/034) started
delivering smooth cadence; before that, starve gaps hit the 0.5s dtSec
clamp and bars snapped per burst, which masked the slow ballistics.
`setSpectrumEnabled(false)` skips the FFT for amplitude-only modes (VU) —
the controller's `syncVizNeeds()` flips it from the active mode's
`needsSpectrum` flag; the analyzer never knows mode names. `readSamples()`
also returns per-channel sums of squares. The `analysis` payload carries
`frequencyBins`, `amplitude`, `amplitudeL`/`amplitudeR` (same ballistics
as the mono envelope) and `sampleRate` (Hz, default 44100), which the
onset bands use to map Hz → bins at any fftSize.

## ALSA

`src/alsa-setup.js` is the first import on Linux: it sets
`ALSA_CONFIG_PATH` to `src/alsa-pulse.conf` unless the user provided one.
The app conf includes `/usr/share/alsa/alsa.conf`, then overrides
`default`/`pulse` → the pulse plugin. This exists because the `speaker`
binding opens the literal ALSA `default` at module-load time
(`get_formats()` in `binding.c`) and SIGABRTs the process (NULL-pcm assert)
when that open fails; with a broken system `default` (card 0 without a
device 0 — dmix ENOENT), requiring `speaker` kills the app.

**Contract:** every id the device enumerator produces (`pulse:<sink-name>`,
`hw:CARD=x,DEV=n`) must stay openable under this conf — `pcm.pulse` must
keep its `@args [ DEVICE ]` and the `alsa.conf` include must stay first,
or device selection breaks back into "every device fails → fallback"
(probe canary children inherit `ALSA_CONFIG_PATH`, so they see the same
conf the speaker open will see).

Residual: the binding also asserts when the `default` open fails at load
for any other reason (e.g. the pulse server wedged) —
`Player._ensureSpeakerLoadable()` canaries `default` before the first
speaker load and forces the webaudio engine for the session on failure
(`engineFallback` event → controller toast), converting the crash into a
graceful fallback.

## Utilities

- `src/utils/cellart.js` — `cellAspect()` (pixel ratio → cell-space from
  the measured cell size — never assume 2:1), `sampleCells()`,
  `sniffImageMime()`.
- `src/utils/id3.js` — ID3 metadata reading via `id3js`.
- `src/utils/relaunch.js` + `src/launch.js` (the `bin` and `npm start`
  entry) keep native warnings off the TUI. The `speaker` binding's mpg123
  output writes to stderr from C (about 60 "buffer underflow" lines a
  second while paused on CoreAudio; ALSA's per-track complaints on
  Linux), which no JavaScript can intercept and the engine cannot know to
  repaint. When stderr is a terminal (not on Windows, not under `2>file`)
  the launcher runs `src/index.js` as a child with stderr piped, stdin and
  stdout inherited. It keeps the last 16 KB the child wrote, runs of
  identical lines folded, and prints that only when the child fails — any
  exit but 0 and 130 (the engine's Ctrl-C), or a signal — so a crash
  report still reaches the terminal. It exits with the child's code, or
  dies of the child's signal, and forwards SIGINT/SIGTERM/SIGHUP for a
  `kill` aimed at it alone. Ctrl-Z needs no code: the engine stops the
  whole process group, launcher included. Run on macOS 27.0 under a
  pseudo-terminal: play/pause/resume put 209 warning lines on the
  terminal before and none after; Ctrl-C, Ctrl-Z + `fg`, a thrown error
  and `kill -TERM` of the launcher all end or resume both processes.
  `node src/index.js` still runs the player directly.
- `src/utils/format.js` — `formatTime()` (mm:ss playback clock),
  `formatLongTime()` (m:ss → h:mm:ss aggregate display, issues/046).
- `src/utils/debug.js` — `DBG()` (appends to the `--debug-log-path` file
  when set).
- `src/utils/playlistIO.js` — Playlist container I/O (issues/028):
  `serializeM3u`/`serializePls` (EXTINF/Title labels from
  `Library.trackInfoByPaths` with filename fallback, paths relativized
  under `baseDir`), `parseM3u`/`parsePls` (relative entries resolve
  against the playlist file's dir; `file://` URLs, CRLF, BOM, PLS
  numbering gaps all tolerated), `readPlaylistFile` (ext sniff incl.
  legacy `.json`), `filterLoadable` (missing/non-audio entries → skip
  count, never a hard failure). `PLAYLIST_EXTENSIONS` is separate from
  `AUDIO_EXTENSIONS` — containers are parse targets, never decodeable
  (`isAudioFile` must keep rejecting them). Loading is "open, not merge":
  `Playlist.loadTracks` replaces the queue, parks the cursor on track 1,
  emits `updated` only (never `trackChanged` — the player must stay
  quiet). UI: `w` in the playlist tab opens an editable save prompt
  (key-capture mode like the library search — it sits above the
  digit/global key handlers so filenames can contain `q`/`w`/digits; it
  owns a cursor, so Left/Right/Home/End/Backspace/Delete edit the path in
  place; leaving the tab cancels), format picked by the
  `playlistSaveFormat` setting row; `o` opens the browser tab wherever the
  user left it — playlist files (`≡`) load via Enter from any directory,
  and `w` pre-fills the save prompt with that same browsed directory (save
  and open share the browser's location; nothing is rooted in the state
  dir).
- `src/utils/audioDevices.js` — Output device enumeration (issues/042,
  Linux only — macOS/Windows documented default-only, see the module
  header for the backend reality check): `listOutputDevices()` (pactl long
  form + `aplay -l`, each optional — pactl missing falls to aplay alone,
  merged `pulse:` + `hw:` ids, session cache, injectable
  `platform`/`run` for tests), `friendlyDeviceName()` (cache lookup for
  settings-row labels). Never throws; empty/failure = debug line.
  `src/index.js` warms the cache fire-and-forget at startup so the
  settings row shows friendly names. Device gate (issues/047):
  `probeDevice(id)` opens the device out-of-process
  (`aplay -D <id> /dev/null`, LC_ALL=C, `/dev/null` never reads as WAV so
  aplay always exits nonzero — the failure _phase_ discriminates:
  open-phase failures print `audio open error`, data failures
  `read_header`), because the real open happens in-process where ALSA
  prints errors straight to the terminal and ruins the TUI; missing aplay
  counts as usable, injected `run` bypasses the module-level probe cache
  (Player passes its own fake via constructor options).
  `markDeviceBroken(id)` poisons the cache when the speaker backend itself
  hits an open failure mid-session, `resetDeviceProbe(id)` clears a
  verdict so the next play re-probes (the settings row's re-pick path uses
  it — a replugged device heals instead of staying default until restart).
  Enumeration filters probed-broken devices; everything failing keeps the
  unfiltered list.
- `src/utils/folderArt.js` — Folder-art fallback (display only):
  `findFolderArt(dir)` reads `cover`/`folder` × `jpg/jpeg/png`
  (case-insensitive, one readdir pass, cover > folder, jpg > jpeg > png)
  and returns `{ data }` in the music-metadata image shape or null;
  per-directory session cache (misses cached too — tests isolate via
  unique tmp dirs), never throws. The controller's `lookupFolderArt`
  (fires after `metadataUpdate` for tracks without embedded art) applies
  it with a staleness guard and repaints only when art is visible
  (albumart mode, or any mode stopped/paused — mirrors `renderMain`'s
  branch); the library scan and MPRIS never touch it.
- `src/utils/durationProbe.js` + `src/components/durations.js` — Playlist
  duration totals (issues/046): `probeDuration()` reads a track's length
  from the bundled ffmpeg's input header (`-nostdin -i <file>` prints
  `Duration: H:MM:SS.ms` to stderr, then exits nonzero on the missing
  output file — header-length read, never decodes; injectable `run` like
  audioDevices). The `durations` service (created by the controller)
  probes **only the tracks currently queued** on playlist `updated`
  (debounced 300 ms, concurrency 3, session negative cache so broken files
  are never re-probed) and writes through `Library.learnDurations`;
  playback learns its own duration in the controller's `play` handler.
  `totals()` is a synchronous cache-only read; `left` subtracts the
  elapsed part passed by the caller. `quit()` stops the service before
  `library.close()`.

## Theming

Every colour in `src/ui/style.css` reads a semantic CSS variable from
`:root` (`--fg`, `--bg`, `--accent`, `--muted`, `--playing`, `--sel-bg`,
`--sel-fg`, `--border`) — no colour literals outside `:root` and theme
blocks. A theme is one `body.theme-{name}` block assigning those vars; to
add one: write the block in `style.css`, then add the name to `THEMES` in
`src/ui/constants.js` (drives the body-class toggle in `applyTheme()` and
the settings-panel cycle order). Gotchas: the `terminal` theme uses CSS
system colours — its selection (Highlight/HighlightText) paints as inverse
video, so `.list-item.selected span` must also carry the selection
background (background-colour is not inherited; the engine derives inverse
per element). `#000000` stores as engine "default fg" — use a theme bg hex
for dark selection foregrounds.

## Conventions

- Development happens on the `develop` branch.
- Audio playback requires speaker support — may not work in all terminal
  environments. Album art display is optional and requires embedded image
  data (or a folder-art fallback file).
- **Issues**: the file lifecycle and folder rules live in
  [AGENTS.md](AGENTS.md) → **Conventions** (single source of truth, so
  agents can't miss them).
- Many components cite their originating issue (e.g. "issues/034") — the
  file in `issues/` (usually under `completed/`) carries the full design
  history for that behaviour.
- **Responsive layout**: a size that other sizes depend on is calculated
  once in JS and derived from, never repeated as literals — see
  **TermDOM notes → Responsive layout**.
