#!/usr/bin/env node

import './alsa-setup.js';
import { Command } from 'commander';
import { Browser } from './components/browser.js';
import { Config } from './components/config.js';
import { Library } from './components/library.js';
import { Player } from './components/player.js';
import { Playlist } from './components/playlist.js';
import { startUI } from './ui/app.js';

// Initialize the program
const program = new Command();

program
	.name('mixshell')
	.description('Console-based music player')
	.version('1.0.0')
	.option('-d, --directory <path>', 'specify media directory')
	.option('-p, --playlist <path>', 'load playlist file')
	.parse(process.argv);

const options = program.opts();

// Initialize components
const config = new Config();
config.load();

// Set directory from command line or use default from config
const mediaDirectory = options.directory || config.get('mediaDirectory');

// Initialize player and playlist
const playlist = new Playlist();
const player = new Player(playlist, config);

// Load playlist if specified
if (options.playlist) {
	playlist.load(options.playlist);
}

// Initialize browser with the media directory
const browser = new Browser(mediaDirectory);

// Initialize the media library (SQLite index — issues/023)
const library = new Library({ config });

// Initialize UI with all components
const ui = await startUI({ player, playlist, browser, config, library });

// Scan the configured library directories on start if asked to
if (config.get('libraryScanOnStart') && library.isConfigured()) {
	library.scan().catch(() => {});
}

// Handle process exit
process.on('SIGINT', () => {
	ui.cleanup();
	player.stop();
	config.save();
	library.close();
	process.exit(0);
});
