# MixShell

A console-based music player. MixShell renders a full terminal UI (@b9g/termdom):
browse your library, play everything ffmpeg can decode (MP3, FLAC, WAV, OGG,
m4a, …), see album art and a live visualizer — all without leaving the
terminal.

## Installation

**Requires Node.js 22.12.0 or newer.** This floor is declared in `engines` and is
set by `commander`, not by Node itself — npm warns on install below it rather than
failing, so an older Node usually installs fine and then breaks at runtime with a
module error instead.

```sh
npm install -g @trippnology/mixshell
```

That is the whole flow for the default setup — the static ffmpeg binary and
all audio backends ship as npm prebuilds. Two dependencies are *optional*
(npm tolerates their install failing, MixShell runs without them):

- `dbus-next` — MPRIS2 media-key/desktop integration (Linux desktops; see below)
- `node-web-audio-api` — the alternative audio engine (see "Audio engines")

## Usage

```sh
mixshell                          # start in your home directory
mixshell -d /path/to/music        # start in a media directory
mixshell -p ./playlist.json       # load a saved playlist
```

Keys are shown in the footer: `Space` play/pause, `n`/`p` next/previous,
`s` stop, `m` mute, `↑`/`↓` volume, `←`/`→` seek, `w` save playlist,
`1`–`6` switch tabs, `q` quit. `Enter` plays what's under the cursor;
`Alt+Enter` queues it. In the browser, `a` queues every audio file under
the browsed directory, including subdirectories.

Terminals that distinguish modified keys (kitty, Ghostty, tmux, and
xterm via its extended-keys protocol) also accept `Shift+Enter` and
`Ctrl+Enter` as queue-at-bottom / queue-after-current, and `Ctrl+J` as
queue-after-current everywhere. Elsewhere the `Alt` spellings are the
only ones that work — older terminals can't tell Shift+Enter from plain
Enter, and mixshell won't guess.

## Audio engines

MixShell has two playback backends. Switch in **Settings → General →
Audio Engine**; the choice is saved and takes effect on the next play.

| | `ffmpeg` (default) | `webaudio` |
|---|---|---|
| Pipeline | static ffmpeg child process → PCM pipe → `speaker` | Web Audio graph (`node-web-audio-api`, Rust/cpal) |
| System deps | none — ffmpeg is bundled by npm | Linux: a JACK-compatible audio server (`pipewire-jack`); macOS/Windows: none |
| Formats | anything ffmpeg decodes | MP3/FLAC/WAV/OGG/m4a (symphonia) |
| Memory | streams; constant | decodes the whole file to RAM (~21 MB per minute of stereo audio) |
| Audio device | `MIXSHELL_AUDIO_DEVICE` env var | fixed to the system default |

Why pick one: `ffmpeg` is the safe default — zero system dependencies and
constant memory. `webaudio` renders on cpal's real-time audio thread (extra
headroom against UI-load glitches) and uses the Web Audio API's sample-exact
clock; it's also the fallback when `speaker`'s native build fails on an odd
platform. Both backends passed the same transport/visualizer test suite, and
held-key-repeat playback is glitch-free on both.

**Linux note for `webaudio`:** the prebuilt binaries use the JACK audio
API. Most desktops that run PipeWire just need the `pipewire-jack` package.
On Debian/Ubuntu that package installs its `libjack` outside the dynamic
loader's search path, so context creation fails with `DeviceUnavailable`
until you either launch under the wrapper:

```sh
pw-jack mixshell
```

or make it permanent:

```sh
sudo cp /usr/share/doc/pipewire/examples/ld.so.conf.d/pipewire-jack-x86_64-linux-gnu.conf /etc/ld.so.conf.d/
sudo ldconfig
```

If the engine can't create a context (or `node-web-audio-api` didn't
install), the current track is skipped with an error message and playback
continues — switch back to `ffmpeg` and nothing else changes.

## Desktop integration (Linux)

MixShell registers on D-Bus as `org.mpris.MediaPlayer2.mixshell` (MPRIS2), so
hardware media keys, `playerctl`, and desktop tray controls work while it runs:

```sh
playerctl -p mixshell status
playerctl -p mixshell play-pause
playerctl -p mixshell next
playerctl -p mixshell volume 0.8
```

The `dbus-next` dependency is optional — on non-Linux systems, headless
sessions, or if the module is missing, MixShell logs a debug line and runs
exactly as before. Nothing else about startup changes.

## Where MixShell keeps its data

All user state lives in one directory, `~/mixshell/` (`mixshell/config.json`
for settings, `mixshell/library.db` for the media library index). Back it up,
move it, or delete it as a unit. Set the `MIXSHELL_DIR` environment variable
to relocate it.

## Contributing

1. Fork it!
2. Create your feature branch: `git checkout -b my-new-feature develop`
3. Commit your changes: `git commit -am 'Add some feature'`
4. Push to the branch: `git push origin my-new-feature`
5. Submit a pull request :D

## History

TODO: Write history

## Credits

TODO: Write credits

## License

UNLICENSED
