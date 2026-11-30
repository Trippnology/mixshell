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

	// What the UI sees at each 'stop': idle means the splash, the "no
	// track" status and a hidden seek row.
	function activeAtStops() {
		const seen = [];
		player.on('stop', () => seen.push(player.isActive));
		return seen;
	}

	it('stays active between two tracks when one ends', () => {
		setup(3);
		player.isPlaying = true;
		const seen = activeAtStops();

		player.engine.emit('ended');

		assert.deepEqual(seen, [true]);
	});

	it('stays active between two tracks on next and previous', () => {
		setup(3);
		player.isPlaying = true;
		const seen = activeAtStops();

		player.next();
		player.previous();

		assert.ok(seen.length >= 2);
		assert.ok(seen.every(Boolean));
	});

	it('goes idle when the last track ends', () => {
		const { playlist } = setup();
		playlist.select(1);
		player.isPlaying = true;
		const seen = activeAtStops();

		player.engine.emit('ended');

		assert.strictEqual(seen.at(-1), false);
		assert.strictEqual(player.isActive, false);
	});

	it('goes idle on a plain stop and when every track fails', () => {
		setup(1);
		player.isPlaying = true;
		const seen = activeAtStops();

		player.stop();
		player.isPlaying = true;
		player.engine.emit('error', new Error('boom'));

		assert.strictEqual(seen[0], false);
		assert.strictEqual(player.isActive, false);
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

describe('Player device fallback (issues/047)', () => {
	afterEach(() => {
		delete process.env.MIXSHELL_AUDIO_DEVICE;
	});

	it('retries on the default device instead of skipping when the selected device fails to open', () => {
		const made = makePlayer(2);
		// The failing id must be the config-sourced one for the stored
		// preference to be cleared.
		made.player.config.get = (key) => {
			if (key === 'volume') return made.player.config.volume;
			if (key === 'audioDevice') return 'pulse:foo';
			return undefined;
		};
		const unavailable = [];
		made.player.on('deviceUnavailable', (id) => unavailable.push(id));
		made.player.engine.emit(
			'error',
			Object.assign(new Error('Failed to open output device'), {
				device: 'pulse:foo',
			}),
		);
		assert.strictEqual(made.playCount(), 1, 'same track retried via play()');
		assert.strictEqual(made.playlist.currentIndex, 0, 'cursor never advanced');
		assert.deepStrictEqual(unavailable, ['pulse:foo']);
		assert.strictEqual(made.player.failCount, 0, 'no failure chain');
		assert.strictEqual(
			made.player.config.data.audioDevice,
			null,
			'stored preference cleared so the settings row shows Default',
		);
		made.player.cleanup();
	});

	it('toasts each device id once per session but retries every failure', () => {
		const made = makePlayer(2);
		const unavailable = [];
		made.player.on('deviceUnavailable', (id) => unavailable.push(id));
		for (let i = 0; i < 2; i++) {
			made.player.engine.emit(
				'error',
				Object.assign(new Error('Failed to open output device'), {
					device: 'pulse:foo',
				}),
			);
		}
		assert.deepStrictEqual(unavailable, ['pulse:foo']);
		assert.strictEqual(made.playCount(), 2);
		made.player.cleanup();
	});

	it('leaves the stored preference alone when the failing device came from MIXSHELL_AUDIO_DEVICE', () => {
		const playlist = new Playlist();
		const config = makeConfig();
		config.data.audioDevice = 'hw:1,0';
		config.get = (key) => (key === 'volume' ? config.volume : config.data[key]);
		const player = new Player(playlist, config);
		player.engine = fakeEngine();
		player.bindEngine();
		process.env.MIXSHELL_AUDIO_DEVICE = 'hw:1,0';
		const unavailable = [];
		player.on('deviceUnavailable', (id) => unavailable.push(id));
		let retries = 0;
		player.play = () => retries++;
		player.engine.emit(
			'error',
			Object.assign(new Error('Failed to open output device'), {
				device: 'hw:1,0',
			}),
		);
		assert.deepStrictEqual(unavailable, ['hw:1,0']);
		assert.strictEqual(retries, 1, 'same track retried');
		assert.strictEqual(
			config.data.audioDevice,
			'hw:1,0',
			'env override is session-only — config untouched',
		);
		player.cleanup();
	});

	it('plain engine errors keep the skipFailed path', () => {
		const made = makePlayer(2);
		const unavailable = [];
		made.player.on('deviceUnavailable', (id) => unavailable.push(id));
		made.player.engine.emit('error', new Error('boom'));
		assert.deepStrictEqual(unavailable, []);
		assert.strictEqual(made.playlist.currentIndex, 1, 'advanced to next track');
		made.player.cleanup();
	});

	it('probes the configured device before building the engine', async () => {
		const playlist = new Playlist();
		const config = makeConfig();
		config.data.audioDevice = 'pulse:broken';
		config.data.audioEngine = 'ffmpeg';
		config.get = (key) => (key === 'volume' ? config.volume : config.data[key]);
		const probes = [];
		const player = new Player(playlist, config, null, {
			// Fake mirrors the real probeDevice: one probe per id, cached.
			probeDevice: (id) => {
				if (!probes.includes(id)) probes.push(id);
				return Promise.resolve(false);
			},
		});
		const unavailable = [];
		player.on('deviceUnavailable', (id) => unavailable.push(id));
		assert.strictEqual(await player._resolveDeviceForPlay(), null);
		assert.deepStrictEqual(probes, ['pulse:broken']);
		assert.deepStrictEqual(unavailable, ['pulse:broken']);
		// Second call: the probe cache answers, no repeat probe or toast.
		assert.strictEqual(await player._resolveDeviceForPlay(), null);
		assert.deepStrictEqual(probes, ['pulse:broken']);
		assert.deepStrictEqual(unavailable, ['pulse:broken']);
		player.cleanup();
	});

	it('passes a usable device through untouched', async () => {
		const playlist = new Playlist();
		const config = makeConfig();
		config.data.audioDevice = 'hw:CARD=X,DEV=0';
		config.data.audioEngine = 'ffmpeg';
		config.get = (key) => (key === 'volume' ? config.volume : config.data[key]);
		const player = new Player(playlist, config, null, {
			probeDevice: async () => true,
		});
		assert.strictEqual(await player._resolveDeviceForPlay(), 'hw:CARD=X,DEV=0');
		player.cleanup();
	});

	it('skips the probe for the webaudio engine (no device selection)', async () => {
		const playlist = new Playlist();
		const config = makeConfig();
		config.data.audioDevice = 'pulse:broken';
		config.data.audioEngine = 'webaudio';
		config.get = (key) => (key === 'volume' ? config.volume : config.data[key]);
		let probed = 0;
		const player = new Player(playlist, config, null, {
			probeDevice: async () => {
				probed++;
				return false;
			},
		});
		assert.strictEqual(await player._resolveDeviceForPlay(), 'pulse:broken');
		assert.strictEqual(probed, 0);
		player.cleanup();
	});

	it('canaries the system default before the first speaker load', async () => {
		const playlist = new Playlist();
		const config = makeConfig();
		config.data.audioEngine = 'ffmpeg';
		config.get = (key) => (key === 'volume' ? config.volume : config.data[key]);
		const probes = [];
		const player = new Player(playlist, config, null, {
			probeDevice: (id) => {
				probes.push(id);
				return Promise.resolve(id !== 'default');
			},
			speakerLoader: () => ({}),
		});
		const fallbacks = [];
		player.on('engineFallback', (from) => fallbacks.push(from));
		// Broken system default → webaudio takes over for the session.
		await player._ensureSpeakerLoadable();
		assert.strictEqual(player._forcedEngine, 'webaudio');
		assert.deepStrictEqual(probes, ['default']);
		assert.deepStrictEqual(fallbacks, ['ffmpeg']);
		// ensureEngine honours the force on the next play.
		player.ensureEngine();
		assert.strictEqual(player.engineName, 'webaudio');
		// The canary result is cached — no re-probe on later calls.
		await player._ensureSpeakerLoadable();
		assert.deepStrictEqual(probes, ['default']);
		player.cleanup();
	});

	it('keeps ffmpeg when the system default canary passes', async () => {
		const playlist = new Playlist();
		const config = makeConfig();
		config.data.audioEngine = 'ffmpeg';
		config.get = (key) => (key === 'volume' ? config.volume : config.data[key]);
		const player = new Player(playlist, config, null, {
			probeDevice: async () => true,
			speakerLoader: () => ({}),
		});
		await player._ensureSpeakerLoadable();
		assert.strictEqual(player._forcedEngine, null);
		player.ensureEngine();
		assert.strictEqual(player.engineName, 'ffmpeg');
		player.cleanup();
	});

	it('skips the system-default canary for the webaudio engine', async () => {
		const playlist = new Playlist();
		const config = makeConfig();
		config.data.audioEngine = 'webaudio';
		config.get = (key) => (key === 'volume' ? config.volume : config.data[key]);
		let probed = 0;
		const player = new Player(playlist, config, null, {
			probeDevice: async () => {
				probed++;
				return false;
			},
		});
		await player._ensureSpeakerLoadable();
		assert.strictEqual(player._forcedEngine, null);
		assert.strictEqual(probed, 0);
		player.cleanup();
	});

	it('falls back to webaudio when the speaker module cannot load (issues/067)', async () => {
		const playlist = new Playlist();
		const config = makeConfig();
		config.data.audioEngine = 'ffmpeg';
		config.get = (key) => (key === 'volume' ? config.volume : config.data[key]);
		let loads = 0;
		const player = new Player(playlist, config, null, {
			probeDevice: async () => true,
			speakerLoader: () => {
				loads++;
				const err = new Error("Cannot find module 'speaker'");
				err.code = 'MODULE_NOT_FOUND';
				throw err;
			},
		});
		const fallbacks = [];
		const debug = [];
		player.on('engineFallback', (...args) => fallbacks.push(args));
		player.on('debug', (msg) => debug.push(msg));
		await player._ensureSpeakerLoadable();
		assert.strictEqual(player._forcedEngine, 'webaudio');
		assert.deepStrictEqual(fallbacks, [['ffmpeg', 'speaker-unavailable']]);
		assert.strictEqual(debug.length, 1, 'exactly one debug line');
		player.ensureEngine();
		assert.strictEqual(player.engineName, 'webaudio');
		// Once per session: no re-load or re-toast on later plays.
		await player._ensureSpeakerLoadable();
		assert.strictEqual(loads, 1);
		assert.deepStrictEqual(fallbacks, [['ffmpeg', 'speaker-unavailable']]);
		player.cleanup();
	});

	it('keeps ffmpeg when the speaker module loads (issues/067)', async () => {
		const playlist = new Playlist();
		const config = makeConfig();
		config.data.audioEngine = 'ffmpeg';
		config.get = (key) => (key === 'volume' ? config.volume : config.data[key]);
		let loads = 0;
		const player = new Player(playlist, config, null, {
			probeDevice: async () => true,
			speakerLoader: () => {
				loads++;
				return {};
			},
		});
		const fallbacks = [];
		player.on('engineFallback', (...args) => fallbacks.push(args));
		await player._ensureSpeakerLoadable();
		await player._ensureSpeakerLoadable();
		assert.strictEqual(loads, 1, 'load attempted once');
		assert.strictEqual(player._forcedEngine, null);
		assert.deepStrictEqual(fallbacks, []);
		player.cleanup();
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
		const first = new Player(
			playlist,
			makeDeviceConfig({ audioDevice: 'hw:1,0' }),
		);
		assert.strictEqual(first.device, 'hw:1,0');

		process.env.MIXSHELL_AUDIO_DEVICE = 'hw:9,9';
		player = new Player(
			new Playlist(),
			makeDeviceConfig({ audioDevice: 'hw:1,0' }),
		);
		assert.strictEqual(player.device, 'hw:9,9');
		// The reassignment orphans `first` — its 1s status interval would
		// keep mocha's event loop alive forever.
		first.cleanup();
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
