# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

MixShell is a console-based music player (TUI) built with Node.js. It provides a text-based interface for playing MP3 files with features like album art display (ASCII), playlist management, and directory browsing.

## Commands

```bash
# Run the application
npm start
node index.js

# Run with specific media directory or playlist
node index.js -d /path/to/music
node index.js -p ./playlist.json

# Run tests
npm test
```

## Code Style

- **Indentation**: Tabs (enforced by `.editorconfig`)
- **Line endings**: CRLF (Windows)
- **Formatter/Linter**: Biome (configured in `biome.json`)
  - Run `biome check .` to lint
  - Run `biome check --write .` to auto-fix issues
- Some Biome rules are disabled:
  - `complexity/noForEach` - forEach is allowed
  - `style/noParameterAssign` - parameter reassignment is allowed
  - `style/useDefaultParameterLast` - default parameters can appear anywhere

## Architecture

### Component Initialization Flow

The application follows a strict initialization order in `index.js`:

1. **Config** - Loaded first, provides defaults for other components
2. **Playlist** - Created with no dependencies
3. **Player** - Requires Playlist and Config references
4. **Browser** - Requires media directory path
5. **UI** - Requires all above components (Player, Playlist, Browser, Config)

All core components use EventEmitter for loose coupling and event-driven communication.

### Key Components

- **Player** (`src/components/player.js`): Handles MP3 decoding via `@suldashi/lame` and audio output via `speaker`. Manages playback state (play/pause/stop) and elapsed time tracking.

- **Playlist** (`src/components/playlist.js`): Queue management with shuffle/repeat modes. Persists to JSON file. Emits events for track changes.

- **Browser** (`src/components/browser.js`): Directory navigation for browsing and adding MP3s. Tracks navigation history.

- **UI** (`src/components/ui.js`): Largest component (~20K lines). Manages terminal-kit interface, keyboard input, screen transitions, and ASCII album art rendering.

- **Config** (`src/components/config.js`): Uses `fs-jetpack` for file operations. Persists user settings to `config.json`.

### Screens and Keyboard Shortcuts

Defined in `src/constants.js`:
- **Screens**: main, browser, playlist, settings, debug
- **Keys**: SPACE (play/pause), n (next), p (previous), s (stop), q (quit), UP/DOWN (volume), LEFT/RIGHT (navigate), ENTER (select)

### Utilities

- `src/utils/img2ascii.js` - Converts album art images to ASCII for terminal display
- `src/utils/id3.js` - ID3 metadata reading using `id3js` library

## Module System

This project uses ES modules (`"type": "module"` in package.json). Use `import`/`export` syntax throughout.

## Dependencies

Key external libraries:
- **terminal-kit** - Terminal UI and input handling
- **@suldashi/lame** - MP3 decoding
- **speaker** - Audio output (platform-specific, may require native compilation)
- **fs-jetpack** - Enhanced filesystem operations
- **commander** - CLI argument parsing
- **image-to-ascii** - Album art to ASCII conversion
- **id3js** - ID3 tag reading

## Development Notes

- The project uses a main branch pattern with development on `develop` branch
- Audio playback requires speaker support - may not work in all terminal environments
- Album art display is optional and requires image data embedded in MP3 files
