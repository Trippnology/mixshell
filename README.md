# MixShell

A console-based music player that is deliberately easy to use. No vim
keybindings, no command language, no modes to learn — browse with the
arrow keys, press `Enter` to play, and every shortcut is labelled in the
footer. If you can use a file manager, you already know how to drive it.

Under the hood it renders a full terminal UI
([@b9g/termdom](https://github.com/bikeshaving/termdom)): plays everything
ffmpeg can decode (MP3, FLAC, WAV, OGG, m4a, …), shows album art and a
live visualizer — all without leaving the terminal.

![MixShell's Main tab showing album art and keyboard shortcuts in the footer](assets/mixshell-screenshot.png)

MixShell is in beta. It works well for its author on Linux, but has had few
other users yet. Feedback, bug reports, and macOS reports (see
[Media keys](#macos)) are very welcome at
[github.com/Trippnology/mixshell/issues](https://github.com/Trippnology/mixshell/issues).

## Installation

You'll need [Node.js](https://nodejs.org) 22.12.0 or newer (check with
`node --version`). Then:

```sh
npm install -g @trippnology/mixshell
```

That's it — everything else MixShell needs, including its own copy of
ffmpeg, is downloaded automatically during install.

## Usage

```sh
mixshell                          # start in your saved media directory, or home on first run
mixshell -d /path/to/music        # start in a media directory
mixshell -p ./playlist.json       # load a saved playlist
```

Everything on screen can be reached with the arrow keys and `Enter`, and
the keys you can press are always listed in the footer. The global keys:
`Space` play/pause, `n`/`p` next/previous, `s` stop, `m` mute. `1`–`5`
switch tabs in the order shown in the header (`6` with `--debug`); `q`
quits. The arrow keys depend on the tab: `↑`/`↓` volume and `←`/`→` seek
on Main; `↑`/`↓` select on Playlist, Library, Browser and Settings;
`←`/`→` Back/Open on Browser, step ±1 on Settings. `w` save playlist is
on Playlist only.

`Enter` plays what's under the cursor; `Alt+Enter` adds it to the queue
instead. In the browser, `a` adds every audio file under the browsed
directory — including subdirectories. Press `g` to type a directory path
(relative paths start from the directory you're viewing), `←` to go back or
up, and `→` to open the highlighted folder.

By default, queueing the first track into an empty queue starts it playing
straight away. To queue tracks without playback starting, switch off
**Settings → General → Auto-play First Queued** (or set
`"play_when_first_track_queued": false` in `~/mixshell/config.json`). The
change takes effect immediately.

## Sound

MixShell ships two ways to play sound. The default works everywhere with
no extra setup, so you can skip this section unless something won't play
or you like tinkering. Switch in **Settings → General → Audio Engine** —
the choice is saved and takes effect the next time you press play.

|              | `ffmpeg` (default)                 | `webaudio`                                    |
| ------------ | ---------------------------------- | --------------------------------------------- |
| Extra setup  | none                               | Linux: needs `pipewire-jack` (see below)      |
| File types   | anything ffmpeg can decode         | MP3, FLAC, WAV, OGG, m4a                      |
| Memory use   | streams the file, stays constant   | loads the whole file into memory (~21 MB/min) |
| Sound device | pick any output device in Settings | system default only                           |

Which to pick? The default is the safe choice: no system dependencies,
small memory footprint, and any output device. The `webaudio` option can
play a little more smoothly when the terminal is busy, and it's the
automatic fallback on unusual platforms where the default's audio library
won't build. Both engines pass the same test suite, and holding down a
key to scroll fast through your library is glitch-free on both.

If `webaudio` can't start a sound session (for example, its optional
package didn't install), the current track is skipped with an error
message and playback carries on — switch back to `ffmpeg` and nothing
else changes.

## Media keys and desktop remote control

### Linux

On a Linux desktop your keyboard's media keys (play/pause, next,
previous), `playerctl`, and desktop tray controls work while MixShell is
running:

```sh
playerctl -p mixshell status
playerctl -p mixshell play-pause
playerctl -p mixshell next
playerctl -p mixshell volume 0.8
```

This uses the optional `dbus-next` package, which normally installs
automatically. If it's missing — or you're on a headless machine —
MixShell simply runs without it. Nothing else changes.

### macOS

Your keyboard's media keys and the Control Center playback controls
drive MixShell while it runs, and Now Playing shows the current track.

It's off by default. Switch it on in **Settings → General → Media Keys**
(or set `"mediaKeys": true` in `~/mixshell/config.json`) and restart
MixShell. The setting only appears on macOS; elsewhere the
`"mediaKeys": false` line in `config.json` does nothing.

There's nothing to install — no npm package and no compiler. MixShell
runs a small built-in helper through macOS's own `osascript`. If the
helper can't start, MixShell logs one debug line and runs as usual.

This was written without access to a Mac and is untested on real
hardware. Reports from macOS users — working or not — are very welcome.

### Windows

Not supported yet. The API to target is SMTC (System Media Transport
Controls); pull requests welcome.

## Where MixShell keeps its data

All your settings and library data live in one folder, `~/mixshell/`.
Back it up, move it, or delete it as a unit. To put it somewhere else,
set the `MIXSHELL_DIR` environment variable.

## Troubleshooting and advanced setup

**Node version.** Below Node 22.12.0, npm only _warns_ during install —
it finishes anyway, and MixShell then fails at startup with a module
error. If you see that, update Node rather than debugging the error.

**Optional dependencies.** Two npm packages MixShell uses are marked
optional — npm tolerates their install failing and MixShell runs without
them: `dbus-next` (media keys, above) and `node-web-audio-api` (the
`webaudio` engine, above).

**Keys in different terminals.** kitty, Ghostty, tmux, and xterm (via its
extended-keys protocol) also accept `Shift+Enter` (queue at bottom) and
`Ctrl+Enter` (queue after current track); `Ctrl+J` works as
queue-after-current in any terminal. Other terminals can't tell
`Shift+Enter` from plain `Enter`, so MixShell doesn't guess — use the
`Alt` spellings there.

**Choosing a sound device.** Settings → General → Output device opens a list
of your output devices; pick one with `↑`/`↓` and `Enter`. `←`/`→` on the row
step through devices directly. As an override (for scripts and launchers),
the default engine also honours the `MIXSHELL_AUDIO_DEVICE` environment
variable, e.g. `MIXSHELL_AUDIO_DEVICE=pulse:my-sink mixshell`.

**`webaudio` on Linux (JACK).** The `webaudio` prebuilts use the JACK
audio API. Most desktops running PipeWire just need the `pipewire-jack`
package. On Debian/Ubuntu that package installs its `libjack` outside the
dynamic loader's search path, so starting a session fails with
`DeviceUnavailable` until you either launch under the wrapper:

```sh
pw-jack mixshell
```

or make it permanent:

```sh
sudo cp /usr/share/doc/pipewire/examples/ld.so.conf.d/pipewire-jack-x86_64-linux-gnu.conf /etc/ld.so.conf.d/
sudo ldconfig
```

## Contributing

Start with [DEVELOPMENT.md](DEVELOPMENT.md) — it covers setup, testing,
architecture, and the conventions (and gotchas) that keep changes from
breaking things silently. Coding agents should read [AGENTS.md](AGENTS.md),
the condensed version of the same document.

1. Fork it!
2. Create your feature branch: `git checkout -b my-new-feature develop`
3. Commit your changes: `git commit -am 'Add some feature'`
4. Push to the branch: `git push origin my-new-feature`
5. Submit a pull request :D

## History

MixShell began on 2 March 2025 as a small terminal MP3 player built on
[terminal-kit](https://github.com/cronvel/terminal-kit), with album art
drawn as ASCII. terminal-kit served it well for a year and a half, but
TermDOM came along and was a lot more enjoyable to work with: HTML, CSS and
a real DOM, in the terminal. The UI was rewritten on TermDOM in August 2026.

The rest followed quickly: ffmpeg decoding and a SQLite library (October
2026), MPRIS and media keys, a second audio engine, native album art, and
five visualizer modes.

## Credits

MixShell was created by [Trippnology](https://trippnology.com/), but it would not be possible without:

- **[Brian Kim](https://github.com/brainkim)** — author of
  [TermDOM](https://github.com/bikeshaving/termdom), the terminal UI engine
  MixShell is built on.
- **[titanism](https://github.com/titanism)** ([Forward Email](https://forwardemail.net)) —
  TermDOM's `<img>` and `<canvas>` support
  ([PR #125](https://github.com/bikeshaving/termdom/pull/125)), which
  MixShell's album art is drawn with.

## License

MIT — see [LICENSE](LICENSE).
