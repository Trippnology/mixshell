#!/usr/bin/env node

import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import './alsa-setup.js';
import { Command } from 'commander';
import { Browser } from './components/browser.js';
import { Config } from './components/config.js';
import { Library } from './components/library.js';
import { startMediaKeys } from './components/mediakeys.js';
import { startMpris } from './components/mpris.js';
import { Player } from './components/player.js';
import { Playlist } from './components/playlist.js';
import { restoreSession, saveSession } from './components/session.js';
import { CONFIG_FILE, LIBRARY_DB_FILE, STATE_DIR } from './constants.js';
import { startUI } from './ui/app.js';
import { AudioAnalyzer } from './utils/audioAnalyzer.js';
import { listOutputDevices } from './utils/audioDevices.js';
import { DBG } from './utils/debug.js';
import { fallbackDirectory, resolveDirectoryInput } from './utils/pathInput.js';
import { filterLoadable, readPlaylistFile } from './utils/playlistIO.js';

// Initialize the program
const program = new Command();

program
	.name('mixshell')
	.description('Console-based music player')
	.version(createRequire(import.meta.url)('../package.json').version)
	.option('-d, --directory <path>', 'specify media directory')
	.option('-p, --playlist <path>', 'load playlist file')
	.option('--debug', 'show the debug tab')
	.option('--debug-log-path <path>', 'write debug output to this file')
	.parse(process.argv);

const options = program.opts();

// Internal transport only: --debug-log-path is the user-facing way to set it.
if (options.debugLogPath)
	process.env.MIXSHELL_DEBUG_FILE = options.debugLogPath;

// Initialize components
// All state lives in one directory (issues/030); create it before anything
// opens a file in it.
mkdirSync(STATE_DIR, { recursive: true });
DBG(
	`state dir ${STATE_DIR} (config: ${CONFIG_FILE}, library: ${LIBRARY_DB_FILE})`,
);

const config = new Config();
config.load();

// Set directory from command line or use default from config. Resolve -d
// before the UI sees it, so a confirmed choice is never stored relative
// (issues/051); an unusable path still reaches the picker for a notice.
const requestedDirectory = options.directory || config.get('mediaDirectory');
const resolvedStart = requestedDirectory
	? resolveDirectoryInput(requestedDirectory, { base: process.cwd() })
	: null;
const mediaDirectory = resolvedStart?.path || requestedDirectory;
const startDirectory = options.directory ? mediaDirectory : undefined;

// An unusable start directory falls back to the nearest readable ancestor
// for this session only (issues/054): never written back to the config, so
// the mount returning restores the stored path. Onboarding shows its own
// notice, so no startup toast is queued for the same problem.
let browserDirectory = mediaDirectory;
// Startup notices stay as data until the UI is up: the terminal attach
// wipes console lines (issues/063). The UI decides when to toast them —
// a first-run onboarding dialog owns the toast slot until it closes.
const startupNotices = [];
if (resolvedStart?.error) {
	browserDirectory = fallbackDirectory(resolvedStart.path, {
		home: homedir(),
	});
	if (!config.needsOnboarding()) {
		startupNotices.push(
			`Media directory unavailable: ${requestedDirectory} — showing ${browserDirectory}`,
		);
	}
	DBG(`media directory fallback: ${resolvedStart.error} → ${browserDirectory}`);
}

// Initialize player and playlist
const playlist = new Playlist();
const analyzer = new AudioAnalyzer(config);
const player = new Player(playlist, config, analyzer);

// Load playlist if specified; otherwise restore the last session
// (issues/027) — an explicit -p wins over the stored queue. Restore happens
// before the UI inits so the playlist panel paints the restored queue.
// Format sniffed by extension (issues/028); dead/foreign entries skip with
// a count; loading never starts playback.
if (options.playlist) {
	try {
		const { tracks, skipped } = filterLoadable(
			readPlaylistFile(options.playlist),
		);
		playlist.loadTracks(tracks);
		if (skipped > 0) {
			DBG(`playlist load: skipped ${skipped} dead/foreign entries`);
			startupNotices.push(`Loaded ${tracks.length} tracks, skipped ${skipped}`);
		}
	} catch (error) {
		DBG(`playlist load failed: ${error?.message ?? error}`);
		startupNotices.push(
			`Playlist load failed: ${options.playlist} — ${error?.message ?? error}`,
		);
	}
} else {
	restoreSession({
		player,
		playlist,
		onDropped: (dropped) => {
			startupNotices.push(
				`Restored ${playlist.length} tracks — ${dropped} missing files removed from the queue`,
			);
		},
	});
}

// Keep the session file fresh between quits: track changes rewrite it with
// position 0 (the new track just started); a quit overwrites with the real
// position. Crash protection, cheap enough per issues/027.
playlist.on('trackChanged', () => {
	saveSession({ player, playlist, position: 0 });
});

// Initialize browser with the media directory
const browser = new Browser(browserDirectory);

// Initialize the media library (SQLite index — issues/023)
const library = new Library({ config });

// Initialize UI with all components
const ui = await startUI({
	player,
	playlist,
	browser,
	config,
	library,
	analyzer,
	debug: options.debug,
	startDirectory,
	startupNotices,
});

// Output device enumeration (issues/042): warm the session cache so the
// settings row can label the stored device with its friendly name. The
// helper never throws and only spawns probes on platforms where the
// speaker backend honours device strings (Linux).
listOutputDevices();

// Desktop integration (issues/029): MPRIS2 on Linux — media keys, playerctl,
// tray controls. Fire-and-forget: never blocks startup, and every failure
// path inside startMpris degrades to a null handle with one debug line.
startMpris({ player, playlist, quit: shutdown }).catch((error) =>
	DBG(`mpris failed: ${error?.message ?? error}`),
);

// Media keys on macOS (issues/048): same contract as MPRIS — opt-in via the
// `mediaKeys` setting, fire-and-forget, and every failure path inside
// startMediaKeys degrades to a null handle with one debug line. The helper
// is a child process; process exit closes its stdin pipe and it exits on
// the EOF.
startMediaKeys({
	player,
	playlist,
	enabled: config.get('mediaKeys') === true,
}).catch((error) => DBG(`mediakeys failed: ${error?.message ?? error}`));

// Scan the configured library directories on start if asked to
if (config.get('libraryScanOnStart') && library.isConfigured()) {
	library.scan().catch(() => {});
}

// Shared teardown for Ctrl-C and MPRIS Quit (issues/029).
function shutdown() {
	ui.cleanup();
	player.stop();
	config.save();
	library.close();
	process.exit(0);
}

// Handle process exit. SIGTERM too: without a dispose the terminal stays
// on the alternate screen (issues/069).
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
