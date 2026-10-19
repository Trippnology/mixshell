import assert from 'node:assert';
import { EventEmitter } from 'node:events';

import { Player } from '../src/components/player.js';
import { Playlist } from '../src/components/playlist.js';

function makeConfig() {
	return { get: (key) => (key === 'volume' ? 0.5 : undefined) };
}

function fakeEngine() {
	const engine = new EventEmitter();
	engine.position = 0;
	engine.stop = () => {};
	return engine;
}

describe('Player', () => {
	let player;

	afterEach(() => {
		player?.cleanup();
	});

	function setup(trackCount = 2) {
		const playlist = new Playlist();
		player = new Player(playlist, makeConfig());
		player.engine = fakeEngine();
		player.bindEngine();

		const paths = Array.from(
			{ length: trackCount },
			(_, index) => `/music/track-${index}.mp3`,
		);
		playlist.addMultiple(paths);

		let plays = 0;
		player.play = () => {
			plays++;
		};

		return {
			playlist,
			playCount: () => plays,
		};
	}

	it('stops after the last track when repeat is off', () => {
		const { playlist, playCount } = setup();
		playlist.select(1);

		player.engine.emit('ended');

		assert.strictEqual(playCount(), 0);
		assert.strictEqual(player.isPlaying, false);
		assert.strictEqual(playlist.currentIndex, 1);
	});

	it('stops after the only track when repeat is off', () => {
		const { playlist, playCount } = setup(1);

		player.engine.emit('ended');

		assert.strictEqual(playCount(), 0);
		assert.strictEqual(player.isPlaying, false);
		assert.strictEqual(playlist.currentIndex, 0);
	});

	it('stops after the only track in shuffle with repeat off', () => {
		const { playlist, playCount } = setup(1);
		playlist.toggleShuffle();

		player.engine.emit('ended');

		assert.strictEqual(playCount(), 0);
		assert.strictEqual(player.isPlaying, false);
		assert.strictEqual(playlist.currentIndex, 0);
	});

	it('stops at the end of a shuffled cycle with repeat off', () => {
		const { playlist, playCount } = setup(3);
		playlist.toggleShuffle();
		playlist.next();
		playlist.next();

		player.engine.emit('ended');

		assert.strictEqual(playCount(), 0);
		assert.strictEqual(player.isPlaying, false);
	});

	it('plays the next track when one exists', () => {
		const { playlist, playCount } = setup();

		player.engine.emit('ended');

		assert.strictEqual(playCount(), 1);
		assert.strictEqual(playlist.currentIndex, 1);
	});

	it('wraps and plays when repeat is on', () => {
		const { playlist, playCount } = setup();
		playlist.select(1);
		playlist.repeat = true;

		player.engine.emit('ended');

		assert.strictEqual(playCount(), 1);
		assert.strictEqual(playlist.currentIndex, 0);
	});

	it('does not restart the last track on manual next with repeat off', () => {
		const { playlist, playCount } = setup();
		playlist.select(1);
		player.isPlaying = true;

		player.next();

		assert.strictEqual(playCount(), 0);
		assert.strictEqual(player.isPlaying, true);
		assert.strictEqual(playlist.currentIndex, 1);
	});

	it('does not restart the first track on manual previous with repeat off', () => {
		const { playlist, playCount } = setup();
		player.isPlaying = true;

		player.previous();

		assert.strictEqual(playCount(), 0);
		assert.strictEqual(player.isPlaying, true);
		assert.strictEqual(playlist.currentIndex, 0);
	});
});
