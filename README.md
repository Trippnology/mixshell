# Project Name

TODO: Write a project description

## Installation

**Requires Node.js 22.12.0 or newer.** This floor is declared in `engines` and is
set by `commander`, not by Node itself — npm warns on install below it rather than
failing, so an older Node usually installs fine and then breaks at runtime with a
module error instead.

TODO: Describe the installation process

## Usage

TODO: Write usage instructions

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
