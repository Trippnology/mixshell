#!/usr/bin/env node

import './src/alsa-setup.js';
import { Command } from 'commander';
import { Browser } from './src/components/browser.js';
import { Config } from './src/components/config.js';
import { Library } from './src/components/library.js';
import { Player } from './src/components/player.js';
import { Playlist } from './src/components/playlist.js';
import { startUI } from './src/ui/app.js';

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

// Initialize the media library (scan/index backend pending — issues/023)
const library = new Library();

// Initialize UI with all components
const ui = await startUI({ player, playlist, browser, config, library });

// Handle IPC messages from parent process (if running via launcher)
if (process.send) {
	ui.log('IPC channel active - stderr messages will be filtered');

	process.on('message', (msg) => {
		if (msg.type === 'stderr-filtered') {
			ui.log(msg.message);
		}
	});
} else {
	ui.log('No IPC channel - running in direct mode (stderr filtering disabled)');
}

// Handle process exit
process.on('SIGINT', () => {
	ui.cleanup();
	player.stop();
	config.save();
	process.exit(0);
});
