# AGENTS.md

Guidance for coding agents working on this repository. Deep technical
reference (engine internals, TermDOM gotchas, pipeline invariants):
**[DEVELOPMENT.md](DEVELOPMENT.md)**.

Keep this file lean: session-essential facts only. Design rationale,
measurements, and implementation gotchas belong in DEVELOPMENT.md —
link here, don't inline.

## Project

MixShell — console-based music player (Node.js, ESM). Terminal UI
(`@b9g/termdom`), ffmpeg decode, album art, visualizer, SQLite library,
MPRIS. Deliberately simple UX: arrows + Enter + single-letter shortcuts.

## Commands

```bash
npm start                # run (node src/index.js)
npm test                 # mocha, test/*.test.js
npm run lint             # biome check .
npm run lint:fix         # biome check --write .
```

## Code style

- Tabs, LF (`.editorconfig`)
- Biome (`biome.json`, pinned devDependency); run lint before finishing
- Disabled rules: `complexity/noForEach`, `style/noParameterAssign`, `style/useDefaultParameterLast`
- ES modules throughout (`"type": "module"`); use `import`/`export`
- Tests use the injectable-constructor pattern (`dbPath`/`parse`/`run`/`platform`/`now`) — keep it (DEVELOPMENT.md §Testing)

## Architecture

Init order in `src/index.js` (strict):

0. `src/alsa-setup.js` — first import on Linux; sets `ALSA_CONFIG_PATH` so the `speaker` binding's module-load open of ALSA `default` can't SIGABRT (see DEVELOPMENT.md §ALSA)
1. **Config** — loaded first, provides defaults
2. **Playlist** — no dependencies
3. **Player** — needs Playlist + Config
4. **Browser** — needs media dir
5. **Library** — SQLite via better-sqlite3, `~/mixshell/library.db`
6. **UI** — needs all above
7. **MPRIS** — fire-and-forget after UI; every failure path logs one debug line and returns null
8. **Media keys** — macOS helper, same contract, opt-in via `mediaKeys`

All components are EventEmitters; wiring is event-driven.

| Component  | File                                               | Role                                                                                                                                                   |
| ---------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Player     | `src/components/player.js`                         | Facade over pluggable audio engine (`src/engines/`, config `audioEngine`); device resolve/probe/fallback; mute; volume                                 |
| Engines    | `src/engines/ffmpeg.js`, `webaudio.js`, `index.js` | ffmpeg→speaker (default); Web Audio alternative. Factory per config                                                                                    |
| Playlist   | `src/components/playlist.js`                       | Queue, shuffle/repeat; load via `loadTracks` (open-not-merge)                                                                                          |
| Browser    | `src/components/browser.js`                        | Dir navigation + `collectAudioFiles` recursive add-all                                                                                                 |
| Library    | `src/components/library.js`                        | Scan, play log, favourites, durations, group/sort queries                                                                                              |
| MPRIS      | `src/components/mpris.js`                          | MPRIS2 D-Bus (optional `dbus-next`)                                                                                                                    |
| Media keys | `src/components/mediakeys.js`                      | macOS media keys + Now Playing via an `osascript` JXA helper (`src/mediakeys/`); opt-in `mediaKeys`                                                    |
| UI         | `src/ui/`                                          | `app.js` bootstrap → `controller.js` orchestrator; panels per tab (`listView`, `artPane`, `libraryPanel`, `settingsPanel`, `playlistPanel`, `subtabs`) |
| Config     | `src/components/config.js`                         | JSON settings incl. `settingsViews` getter driving settings screens                                                                                    |

Key map lives in `src/constants.js`; themes/shortcuts/viz constants in `src/ui/constants.js`.

## Critical invariants

Breaking any of these breaks things silently. Full rationale in
DEVELOPMENT.md.

1. Visualizer draws **only on the cellgrid** `#vizCanvas` — no per-rect 2d fills, no kitty pixel path (art stays on the plain-2d `#artCanvas`; the engine's auto fallback is the capability layer) → §Art & visualizer
2. `PLAYLIST_EXTENSIONS` stays separate from `AUDIO_EXTENSIONS`; `isAudioFile` must keep rejecting containers → §Utilities
3. `body { min-height: 100vh }`, footer height, and `.panel.active` calc heights move together; document must stay exactly one viewport tall → §TermDOM
4. The keydown guard at the top of the controller handler must stay — without it consumed keys also scroll panels → §TermDOM
5. Key-capture prompts (playlist save, filter, library search) intercept above digit/global key handlers → §UI
6. Library walks/scans yield to the event loop every 50 entries so the TUI keeps painting → §Library
7. Never interpolate caller strings into Library SQL — sorts resolve through the `TRACK_SORTS`/`GROUP_SORTS` allowlists → §Library
8. ALSA contract: every device id the enumerator produces must stay openable under `src/alsa-pulse.conf`; `pcm.pulse` keeps `@args [ DEVICE ]`, `alsa.conf` include stays first → §ALSA

## Dependencies

`@b9g/termdom` (TUI), `@ffmpeg-installer/ffmpeg` + `speaker` (default audio), `better-sqlite3` (library), `commander` (CLI), `fft.js` (FFT), `music-metadata` + `id3js` (tags), optional: `dbus-next` (MPRIS), `node-web-audio-api` (webaudio engine). macOS media keys need no package (in-box `osascript`).

## Conventions

- Development happens on `develop`
- Issues: local numbered backlog — one Markdown file per issue,
  `issues/{NNN}-{slug}.md` (next free integer, zero-padded to 3 digits +
  kebab-case slug; format template: `issues/EXAMPLE.md`). Done →
  `issues/completed/`, preserving the filename; parked →
  `issues/deferred/` with a `Status: deferred` note saying what unblocks
  it. The tree is gitignored except `EXAMPLE.md`. Don't delete resolved
  files — they record what was considered and how it was resolved.
