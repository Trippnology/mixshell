import assert from 'node:assert';
import { spawn as nodeSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import readline from 'node:readline';

import { buildState, startMediaKeys } from '../src/components/mediakeys.js';

// Stand-in for the platform helper. Speaks the same line protocol; FAKE picks
// the behaviour. Runs as a real child process so the stdio plumbing — pipes,
// EOF, exit codes — is what gets exercised.
function fakeHelper() {
	const scenario = process.env.FAKE;
	const send = (message) =>
		process.stdout.write(`${JSON.stringify(message)}\n`);
	if (scenario === 'crash') {
		process.stderr.write('kaboom\n');
		process.exit(3);
	}
	if (scenario === 'fail') {
		send({ type: 'error', message: 'boom' });
		process.exit(1);
	}
	// 'silent' never reports ready.
	if (scenario !== 'silent') send({ type: 'ready' });
	if (scenario === 'keys') {
		setTimeout(() => {
			for (const message of [
				{ type: 'command', name: 'play' },
				{ type: 'command', name: 'toggle' },
				{ type: 'command', name: 'bogus' },
				{ type: 'seek', position: 42.5 },
				{ type: 'seek', position: 'x' },
			])
				send(message);
			process.stdout.write('not json\n');
		}, 20);
	}
	if (scenario === 'die') setTimeout(() => process.exit(7), 20);

	let buffer = '';
	process.stdin.setEncoding('utf8');
	process.stdin.on('data', (chunk) => {
		buffer += chunk;
		for (;;) {
			const index = buffer.indexOf('\n');
			if (index < 0) break;
			const line = buffer.slice(0, index);
			buffer = buffer.slice(index + 1);
			if (line) send({ type: 'echo', line: JSON.parse(line) });
		}
	});
	process.stdin.on('end', () => process.exit(0));
}
const FAKE_HELPER = `(${fakeHelper.toString()})()`;

const TRACKED_EVENTS = [
	'play',
	'pause',
	'resume',
	'stop',
	'metadataUpdate',
	'seek',
	'timeUpdate',
];

function makePlayer() {
	const calls = [];
	const player = new EventEmitter();
	Object.assign(player, {
		isPlaying: false,
		isPaused: false,
		position: 0,
		duration: 0,
		metadata: null,
	});
	for (const name of [
		'play',
		'pause',
		'togglePlayPause',
		'stop',
		'next',
		'previous',
		'seek',
	])
		player[name] = (value) => calls.push([name, value]);
	return { player, calls };
}

const makePlaylist = () => ({
	current: { path: '/music/album/a.mp3', name: 'a.mp3' },
	currentIndex: 2,
});

// startMediaKeys() against the fake helper: records every spawn, its exit
// and every line the helper printed.
function harness(scenario) {
	const spawns = [];
	const messages = [];
	const spawn = (command, args, options) => {
		const child = nodeSpawn('node', ['-e', FAKE_HELPER], {
			...options,
			env: { ...process.env, FAKE: scenario },
		});
		const launch = { command, args, child, exit: null };
		child.on('exit', (code) => {
			launch.exit = { code };
		});
		spawns.push(launch);
		readline.createInterface({ input: child.stdout }).on('line', (line) => {
			try {
				messages.push(JSON.parse(line));
			} catch {
				// Not protocol: ignore.
			}
		});
		return child;
	};
	return { spawns, messages, spawn };
}

const waitFor = (predicate, timeout = 2000) =>
	new Promise((resolve, reject) => {
		const started = Date.now();
		const timer = setInterval(() => {
			if (predicate()) {
				clearInterval(timer);
				resolve();
			} else if (Date.now() - started > timeout) {
				clearInterval(timer);
				reject(new Error('timed out waiting for condition'));
			}
		}, 10);
	});

const settle = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));
// Resolves once the helper has exited (whenever that happened).
const exitCodeOf = (launch) =>
	waitFor(() => launch.exit).then(() => launch.exit.code);

describe('Media keys state snapshot (issues/048)', () => {
	it('maps the player onto the helper state via buildMetadata()', () => {
		const { player } = makePlayer();
		Object.assign(player, {
			isPlaying: true,
			position: 12.5,
			metadata: {
				title: 'Song',
				artist: 'Artist',
				album: 'Album',
				duration: 200,
			},
		});
		assert.deepEqual(buildState(player, makePlaylist()), {
			type: 'state',
			status: 'playing',
			position: 12.5,
			duration: 200,
			title: 'Song',
			artist: 'Artist',
			album: 'Album',
		});
	});

	it('falls back to the file name and the engine duration', () => {
		const { player } = makePlayer();
		Object.assign(player, { duration: 185, position: 3 });
		assert.deepEqual(buildState(player, makePlaylist()), {
			type: 'state',
			status: 'stopped',
			position: 3,
			duration: 185,
			title: 'a.mp3',
			artist: '',
			album: '',
		});
	});

	it('reports paused only while a track is loaded', () => {
		const { player } = makePlayer();
		player.isPaused = true;
		assert.equal(buildState(player, makePlaylist()).status, 'stopped');
		player.isPlaying = true;
		assert.equal(buildState(player, makePlaylist()).status, 'paused');
	});
});

describe('Media keys startup (issues/048)', () => {
	it('is off unless the config opts in', async () => {
		const { spawns, spawn } = harness();
		const { player } = makePlayer();
		const handle = await startMediaKeys({
			player,
			playlist: makePlaylist(),
			enabled: false,
			platform: 'darwin',
			spawn,
		});
		assert.equal(handle, null);
		assert.equal(spawns.length, 0);
	});

	it('leaves Linux to MPRIS', async () => {
		const { spawns, spawn } = harness();
		const handle = await startMediaKeys({
			player: makePlayer().player,
			playlist: makePlaylist(),
			platform: 'linux',
			spawn,
		});
		assert.equal(handle, null);
		assert.equal(spawns.length, 0);
	});

	it('skips platforms without a helper', async () => {
		const { spawns, spawn } = harness();
		for (const platform of ['win32', 'freebsd', 'haiku']) {
			const handle = await startMediaKeys({
				player: makePlayer().player,
				playlist: makePlaylist(),
				platform,
				spawn,
			});
			assert.equal(handle, null, platform);
		}
		assert.equal(spawns.length, 0);
	});

	it('returns null when the launcher is missing', async () => {
		const handle = await startMediaKeys({
			player: makePlayer().player,
			playlist: makePlaylist(),
			platform: 'darwin',
			spawn: (_command, _args, options) =>
				nodeSpawn('/nonexistent/osascript', [], options),
		});
		assert.equal(handle, null);
	});

	it('returns null when the helper reports an error', async () => {
		const { spawns, spawn } = harness('fail');
		const handle = await startMediaKeys({
			player: makePlayer().player,
			playlist: makePlaylist(),
			platform: 'darwin',
			spawn,
		});
		assert.equal(handle, null);
		assert.equal(spawns.length, 1);
	});

	it('returns null when the helper dies before ready', async () => {
		const { spawns, spawn } = harness('crash');
		const handle = await startMediaKeys({
			player: makePlayer().player,
			playlist: makePlaylist(),
			platform: 'darwin',
			spawn,
		});
		assert.equal(handle, null);
		assert.equal(await exitCodeOf(spawns[0]), 3);
	});

	it('kills a helper that never reports ready', async () => {
		const { spawns, spawn } = harness('silent');
		const handle = await startMediaKeys({
			player: makePlayer().player,
			playlist: makePlaylist(),
			platform: 'darwin',
			spawn,
			readyTimeoutMs: 150,
		});
		assert.equal(handle, null);
		assert.notEqual(await exitCodeOf(spawns[0]), 0);
	});

	it('launches osascript on the bundled JXA helper', async () => {
		const { spawns, spawn } = harness();
		const handle = await startMediaKeys({
			player: makePlayer().player,
			playlist: makePlaylist(),
			platform: 'darwin',
			spawn,
		});
		assert.ok(handle);
		const [launch] = spawns;
		assert.equal(launch.command, '/usr/bin/osascript');
		assert.equal(launch.args[0], '-l');
		assert.equal(launch.args[1], 'JavaScript');
		assert.match(launch.args[2], /src[\\/]mediakeys[\\/]macos-nowplaying\.js$/);
		handle.close();
		await exitCodeOf(launch);
	});
});

describe('Media keys session (issues/048)', () => {
	// A failed assertion must not leave a helper behind: mocha waits for it.
	const open = [];
	afterEach(() => {
		for (const handle of open.splice(0)) handle.close();
	});

	const start = async (h, player, playlist) => {
		const handle = await startMediaKeys({
			player,
			playlist,
			platform: 'darwin',
			spawn: h.spawn,
		});
		assert.ok(handle);
		open.push(handle);
		return handle;
	};

	it('runs the player commands the helper sends', async () => {
		const h = harness('keys');
		const { player, calls } = makePlayer();
		const handle = await start(h, player, makePlaylist());
		await waitFor(() => calls.length >= 3);
		await settle();
		// 'bogus' and the non-numeric seek are dropped.
		assert.deepEqual(calls, [
			['play', undefined],
			['togglePlayPause', undefined],
			['seek', 42.5],
		]);
		handle.close();
		await exitCodeOf(h.spawns[0]);
	});

	it('pushes the full state on player events and on every tick', async () => {
		const h = harness();
		const { player } = makePlayer();
		const handle = await start(h, player, makePlaylist());

		const echoes = () => h.messages.filter((m) => m.type === 'echo');
		// Initial snapshot goes out as soon as the helper is ready.
		await waitFor(() => echoes().length >= 1);
		assert.deepEqual(echoes()[0].line, {
			type: 'state',
			status: 'stopped',
			position: 0,
			duration: 0,
			title: 'a.mp3',
			artist: '',
			album: '',
		});

		player.isPlaying = true;
		player.position = 7;
		player.metadata = { title: 'Song', artist: 'Artist', duration: 240 };
		player.emit('play', player.metadata, {});
		await waitFor(() => echoes().length >= 2);
		assert.deepEqual(echoes()[1].line, {
			type: 'state',
			status: 'playing',
			position: 7,
			duration: 240,
			title: 'Song',
			artist: 'Artist',
			album: '',
		});

		// Each 1 Hz tick re-sends the snapshot at the current position.
		player.position = 9;
		player.emit('timeUpdate', 9, 240);
		await waitFor(() => echoes().length >= 3);
		assert.deepEqual(echoes()[2].line, { ...echoes()[1].line, position: 9 });

		handle.close();
		await exitCodeOf(h.spawns[0]);
	});

	it('a helper dying after ready leaves the player untouched', async () => {
		const h = harness('die');
		const { player, calls } = makePlayer();
		const handle = await start(h, player, makePlaylist());
		assert.equal(await exitCodeOf(h.spawns[0]), 7);
		// Writing into the dead pipe must not throw or emit an unhandled error.
		player.emit('play', {}, {});
		player.emit('timeUpdate', 5, 100);
		assert.deepEqual(calls, []);
		handle.close();
	});

	it('close() detaches the player listeners and is idempotent', async () => {
		const h = harness();
		const { player } = makePlayer();
		const handle = await start(h, player, makePlaylist());
		for (const event of TRACKED_EVENTS)
			assert.equal(player.listenerCount(event), 1, event);
		handle.close();
		handle.close();
		for (const event of TRACKED_EVENTS)
			assert.equal(player.listenerCount(event), 0, event);
		// EOF on stdin is the helper's cue to exit.
		assert.equal(await exitCodeOf(h.spawns[0]), 0);
	});
});
