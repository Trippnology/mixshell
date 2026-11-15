import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { Player } from '../src/components/player.js';
import { Playlist } from '../src/components/playlist.js';

function makeConfig() {
	const config = {
		volume: 0.5,
		data: {},
		saves: 0,
		get: (key) => (key === 'volume' ? config.volume : undefined),
		set: (key, value) => {
			config.data[key] = value;
			return value;
		},
		save: () => {
			config.saves++;
		},
	};
	return config;
}

function fakeEngine() {
	const engine = new EventEmitter();
	engine.position = 0;
	engine.stop = () => {};
	engine.play = () => {};
	engine.seek = () => {};
	engine.setVolume = () => {};
	return engine;
}

// Shared harness: Player + fake engine + queue of trackCount paths. The
// overridden play() mirrors the real one — a started track is a playing one.
function makePlayer(trackCount = 2, { repeat = 'off' } = {}) {
	const playlist = new Playlist();
	playlist.repeat = repeat;
	const player = new Player(playlist, makeConfig());
	player.engine = fakeEngine();
	player.bindEngine();

	playlist.addMultiple(
		Array.from(
			{ length: trackCount },
			(_, index) => `/music/track-${index}.mp3`,
		),
	);

	let plays = 0;
	player.play = () => {
		plays++;
		player.isPlaying = true;
	};

	return {
		player,
		playlist,
		playCount: () => plays,
	};
}

describe('Player', () => {
	let player;

	afterEach(() => {
		player?.cleanup();
	});

	function setup(trackCount = 2) {
		const made = makePlayer(trackCount);
		player = made.player;
		return made;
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

	it('wraps and plays when repeat is all', () => {
		const { playlist, playCount } = setup();
		playlist.select(1);
		playlist.repeat = 'all';

		player.engine.emit('ended');

		assert.strictEqual(playCount(), 1);
		assert.strictEqual(playlist.currentIndex, 0);
	});

	it('replays the same track on ended under repeat one (issues/037)', () => {
		const { playlist, playCount } = setup(3);
		playlist.select(1);
		playlist.repeat = 'one';

		player.engine.emit('ended');

		assert.strictEqual(playCount(), 1);
		assert.strictEqual(playlist.currentIndex, 1, 'same track restarts');
	});

	it('skipFailed advances under repeat one instead of retrying (issues/037)', () => {
		const { playlist, playCount } = setup(3);
		playlist.select(1);
		playlist.repeat = 'one';
		player.isPlaying = true;

		player.engine.emit('error', new Error('boom'));

		assert.strictEqual(playCount(), 1);
		assert.strictEqual(playlist.currentIndex, 2, 'moved on, no retry loop');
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

describe('Player error resilience (issues/026)', () => {
	let player;

	afterEach(() => {
		player?.cleanup();
	});

	function setup(trackCount = 2, opts = {}) {
		const made = makePlayer(trackCount, opts);
		player = made.player;
		return made;
	}

	it('emits trackError and advances when the engine errors mid-playback', () => {
		const { playlist, playCount } = setup();
		player.isPlaying = true;
		const failures = [];
		player.on('trackError', (track, err) => failures.push([track, err]));
		const err = new Error('ffmpeg exited with code 1');

		player.engine.emit('error', err);

		assert.deepStrictEqual(failures, [[playlist.tracks[0], err]]);
		assert.strictEqual(playlist.currentIndex, 1);
		assert.strictEqual(playCount(), 1);
	});

	it('stops at the queue end when the last track fails with repeat off', () => {
		const { playlist, playCount } = setup();
		playlist.select(1);
		player.isPlaying = true;

		player.engine.emit('error', new Error('boom'));

		assert.strictEqual(playCount(), 0);
		assert.strictEqual(playlist.currentIndex, 1, 'no wrap');
	});

	it('stops with playbackStalled after every track failed consecutively', () => {
		const { playCount } = setup(2, { repeat: 'all' });
		player.isPlaying = true;
		const stalls = [];
		player.on('playbackStalled', (count) => stalls.push(count));

		player.engine.emit('error', new Error('boom'));
		player.engine.emit('error', new Error('boom'));

		assert.deepStrictEqual(stalls, [2]);
		assert.strictEqual(playCount(), 1, 'no play after the stall');
	});

	it('a decoded track resets the failure chain', () => {
		const { playCount } = setup();
		player.isPlaying = true;
		const stalls = [];
		player.on('playbackStalled', (count) => stalls.push(count));

		player.engine.emit('error', new Error('boom'));
		player.engine.emit('pcmData', Buffer.alloc(2048)); // track 1 proves itself
		player.engine.emit('error', new Error('boom'));

		assert.deepStrictEqual(stalls, [], 'fresh chain, queue end reached');
		assert.strictEqual(playCount(), 1);
	});

	it('does not auto-play when the engine errors while stopped', () => {
		const { playlist, playCount } = setup();

		player.engine.emit('error', new Error('boom'));

		assert.strictEqual(playCount(), 0);
		assert.strictEqual(playlist.currentIndex, 1, 'advance recorded');
	});

	it('a user-driven next() breaks the failure chain', () => {
		const { playlist } = setup(2, { repeat: 'all' });
		player.isPlaying = true;
		const stalls = [];
		player.on('playbackStalled', (count) => stalls.push(count));

		player.engine.emit('error', new Error('boom')); // failCount 1, advance
		player.next(); // user intervention → failCount 0
		player.engine.emit('error', new Error('boom')); // failCount 1 < 2 → advance

		assert.deepStrictEqual(stalls, []);
		assert.strictEqual(playlist.currentIndex, 1);
	});
});

describe('Player volume persistence (issues/027)', () => {
	let player;

	afterEach(() => {
		player?.cleanup();
	});

	it('writes the level into config and saves once the debounce flushes', () => {
		const config = makeConfig();
		const playlist = new Playlist();
		player = new Player(playlist, config);
		player.engine = fakeEngine();
		player.bindEngine();

		player.setVolume(0.8);

		assert.strictEqual(config.data.volume, 0.8);
		assert.strictEqual(config.saves, 0);

		player.cleanup();

		assert.strictEqual(config.saves, 1);
		assert.strictEqual(config.data.volume, 0.8);
	});
});

describe('Player session resume (issues/027)', () => {
	let player;
	let dir;

	afterEach(() => {
		player?.cleanup();
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	// readMetadata never throws (fallback metadata), so any existing file
	// works as a stand-in track.
	function realFile() {
		dir = mkdtempSync(path.join(tmpdir(), 'mixshell-player-'));
		const file = path.join(dir, 'track.mp3');
		writeFileSync(file, 'x');
		return file;
	}

	function setupPlayer(filePath) {
		const config = makeConfig();
		const playlist = new Playlist();
		playlist.addMultiple([filePath]);
		player = new Player(playlist, config);
		const engine = fakeEngine();
		engine.seekedTo = null;
		engine.seek = (seconds) => {
			engine.seekedTo = seconds;
		};
		player.engine = engine;
		player.bindEngine();
		return { playlist, engine };
	}

	it('seeks to the stored position once on the first play', async () => {
		const file = realFile();
		const { playlist, engine } = setupPlayer(file);
		const events = [];
		player.on('play', (_track, detail) => events.push(detail));

		player.pendingResume = { path: file, position: 12 };
		await player.play();

		assert.strictEqual(engine.seekedTo, 12);
		assert.strictEqual(player.pendingResume, null);
		assert.deepStrictEqual(events, [{ resume: true }]);
		assert.strictEqual(playlist.currentIndex, 0);
	});

	it('does not seek when a different track is played', async () => {
		const file = realFile();
		const { engine } = setupPlayer(file);
		const events = [];
		player.on('play', (_track, detail) => events.push(detail));

		player.pendingResume = { path: '/some/other.mp3', position: 12 };
		await player.play();

		assert.strictEqual(engine.seekedTo, null);
		assert.strictEqual(player.pendingResume, null);
		assert.deepStrictEqual(events, [{ resume: false }]);
	});
});

describe('Player mute (issues/029)', () => {
	let player;

	afterEach(() => {
		player?.cleanup();
	});

	function setupMute() {
		const config = makeConfig();
		const playlist = new Playlist();
		player = new Player(playlist, config);
		const engine = fakeEngine();
		engine.volumeCalls = [];
		engine.setVolume = (level) => {
			engine.volumeCalls.push(level);
		};
		player.engine = engine;
		player.bindEngine();
		return { config, engine };
	}

	it('mutes to the engine at 0 without touching the persisted volume', () => {
		const { config, engine } = setupMute();

		player.setMuted(true);

		assert.strictEqual(player.muted, true);
		assert.strictEqual(player.volume, 0.5);
		assert.strictEqual(engine.volumeCalls.at(-1), 0);
		assert.strictEqual(config.data.volume, undefined);
	});

	it('unmute restores the pre-mute volume to the engine', () => {
		const { engine } = setupMute();

		player.setMuted(true);
		player.setMuted(false);

		assert.strictEqual(player.muted, false);
		assert.strictEqual(engine.volumeCalls.at(-1), 0.5);
	});

	it('toggleMuted flips the state and emits muteChange', () => {
		const { engine } = setupMute();
		const events = [];
		player.on('muteChange', (muted) => events.push(muted));

		player.toggleMuted();
		player.toggleMuted();

		assert.deepStrictEqual(events, [true, false]);
		assert.strictEqual(engine.volumeCalls.at(-1), 0.5);
	});

	it('setMuted is idempotent at the current state', () => {
		const { engine } = setupMute();

		player.setMuted(true);
		player.setMuted(true);

		assert.strictEqual(player.muted, true);
		assert.strictEqual(engine.volumeCalls.length, 1);

		player.setMuted(false);
		player.setMuted(false);
		assert.strictEqual(player.muted, false);
		assert.strictEqual(engine.volumeCalls.length, 2);
	});

	it('an explicit volume change lifts the mute and drives the engine', () => {
		const { config, engine } = setupMute();

		player.setMuted(true);
		player.setVolume(0.3);

		assert.strictEqual(player.muted, false);
		assert.strictEqual(player.volume, 0.3);
		assert.strictEqual(engine.volumeCalls.at(-1), 0.3);
		assert.strictEqual(config.data.volume, 0.3);
	});

	it('mute survives a cleanup-time config save as the original volume', () => {
		const { config } = setupMute();

		player.setMuted(true);
		player.cleanup();

		assert.strictEqual(config.data.volume, undefined);
	});
});

describe('Player output device (issues/042)', () => {
	let player;

	afterEach(() => {
		player?.cleanup();
		delete process.env.MIXSHELL_AUDIO_DEVICE;
	});

	function makeDeviceConfig(values = {}) {
		const config = makeConfig();
		config.get = (key) => {
			if (key === 'volume') return config.volume;
			if (key === 'audioEngine') return values.audioEngine ?? 'ffmpeg';
			if (key === 'audioDevice') return values.audioDevice ?? null;
			return undefined;
		};
		return config;
	}

	it('resolves the device at construction: config value, env override wins', () => {
		const playlist = new Playlist();
		player = new Player(playlist, makeDeviceConfig({ audioDevice: 'hw:1,0' }));
		assert.strictEqual(player.device, 'hw:1,0');

		process.env.MIXSHELL_AUDIO_DEVICE = 'hw:9,9';
		player = new Player(
			new Playlist(),
			makeDeviceConfig({ audioDevice: 'hw:1,0' }),
		);
		assert.strictEqual(player.device, 'hw:9,9');
	});

	it('rebuilds the engine when audioDevice changes', () => {
		const config = makeDeviceConfig({ audioDevice: null });
		const playlist = new Playlist();
		player = new Player(playlist, config);
		const first = player.engine;

		config.get = (key) => {
			if (key === 'volume') return config.volume;
			if (key === 'audioEngine') return 'ffmpeg';
			if (key === 'audioDevice') return 'pulse:sink.one';
			return undefined;
		};
		player.ensureEngine();

		assert.notStrictEqual(player.engine, first);
		assert.strictEqual(player.device, 'pulse:sink.one');
	});

	it('keeps the engine when neither engine nor device changed', () => {
		const config = makeDeviceConfig({ audioDevice: 'hw:1,0' });
		const playlist = new Playlist();
		player = new Player(playlist, config);
		const first = player.engine;

		player.ensureEngine();

		assert.strictEqual(player.engine, first);
	});
});
