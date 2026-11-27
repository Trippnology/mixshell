import assert from 'node:assert';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { Playlist } from '../src/components/playlist.js';
import { restoreSession, saveSession } from '../src/components/session.js';

// Real files: restore drops tracks whose paths no longer exist, so the
// fixtures must exist on disk.
function makeTrackDir() {
	const dir = mkdtempSync(path.join(tmpdir(), 'mixshell-session-'));
	const tracks = [1, 2, 3].map((n) => {
		const file = path.join(dir, `track-${n}.mp3`);
		writeFileSync(file, 'x');
		return { path: file, name: `track-${n}.mp3` };
	});
	return { dir, tracks };
}

function makePlayer() {
	return { pendingResume: null, position: 0 };
}

describe('Session persistence (issues/027)', () => {
	let dir;

	afterEach(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	it('round-trips queue, index, flags and position', () => {
		({ dir } = makeTrackDir());
		const file = path.join(dir, 'session.json');
		const playlist = new Playlist();
		playlist.restoreSession({
			tracks: [{ path: '/a.mp3', name: 'a.mp3' }],
			currentIndex: 0,
			shuffle: false,
			repeat: 'all',
		});
		const player = makePlayer();
		player.position = 42;

		saveSession({ player, playlist }, file);
		const saved = JSON.parse(readFileSync(file, 'utf8'));
		assert.strictEqual(saved.currentIndex, 0);
		assert.strictEqual(saved.position, 42);
		assert.strictEqual(saved.repeat, 'all');
		assert.strictEqual(saved.shuffle, false);
		assert.deepStrictEqual(saved.tracks, [{ path: '/a.mp3', name: 'a.mp3' }]);
	});

	it('round-trips the repeat mode (issues/037)', () => {
		({ dir } = makeTrackDir());
		const file = path.join(dir, 'session.json');
		writeFileSync(
			file,
			JSON.stringify({
				tracks: [{ path: path.join(dir, 'track-1.mp3'), name: 'track-1.mp3' }],
				currentIndex: 0,
				position: 0,
				shuffle: false,
				repeat: 'one',
			}),
		);

		const playlist = new Playlist();
		const player = makePlayer();

		assert.strictEqual(restoreSession({ player, playlist }, file), true);
		assert.strictEqual(playlist.repeat, 'one');

		saveSession({ player, playlist }, file);
		assert.strictEqual(JSON.parse(readFileSync(file, 'utf8')).repeat, 'one');
	});

	it('restore loads the queue paused with position pending', () => {
		({ dir } = makeTrackDir());
		const file = path.join(dir, 'session.json');
		writeFileSync(
			file,
			JSON.stringify({
				tracks: [{ path: path.join(dir, 'track-1.mp3'), name: 'track-1.mp3' }],
				currentIndex: 0,
				position: 30,
				shuffle: false,
				repeat: false,
			}),
		);

		const playlist = new Playlist();
		const player = makePlayer();

		assert.strictEqual(restoreSession({ player, playlist }, file), true);
		assert.strictEqual(playlist.length, 1);
		assert.strictEqual(playlist.currentIndex, 0);
		assert.strictEqual(player.pendingResume?.position, 30);
	});

	it('pending position survives a quit before first play', () => {
		({ dir } = makeTrackDir());
		const file = path.join(dir, 'session.json');
		const playlist = new Playlist();
		playlist.restoreSession({
			tracks: [{ path: path.join(dir, 'track-1.mp3'), name: 'track-1.mp3' }],
			currentIndex: 0,
			shuffle: false,
			repeat: false,
		});
		const player = makePlayer();
		player.pendingResume = {
			path: path.join(dir, 'track-1.mp3'),
			position: 77,
		};
		player.position = 0;

		saveSession({ player, playlist }, file);
		const saved = JSON.parse(readFileSync(file, 'utf8'));
		assert.strictEqual(saved.position, 77);
	});

	it('drops missing files and folds the current index', () => {
		({ dir } = makeTrackDir());
		const file = path.join(dir, 'session.json');
		// track-2 exists; track-0 and track-1 are gone; current was track-2.
		rmSync(path.join(dir, 'track-1.mp3'));
		writeFileSync(
			file,
			JSON.stringify({
				tracks: [
					{ path: '/gone/track-0.mp3', name: 'track-0.mp3' },
					{ path: path.join(dir, 'track-1.mp3'), name: 'track-1.mp3' },
					{ path: path.join(dir, 'track-2.mp3'), name: 'track-2.mp3' },
				],
				currentIndex: 2,
				position: 0,
				shuffle: false,
				repeat: false,
			}),
		);

		const playlist = new Playlist();
		const player = makePlayer();
		const dropped = [];

		restoreSession(
			{ player, playlist, onDropped: (count) => dropped.push(count) },
			file,
		);
		assert.deepStrictEqual(dropped, [2]);
		assert.strictEqual(playlist.length, 1);
		assert.strictEqual(playlist.currentIndex, 0);
		assert.strictEqual(playlist.current.name, 'track-2.mp3');
	});

	it('falls back on a corrupt session file', () => {
		({ dir } = makeTrackDir());
		const file = path.join(dir, 'session.json');
		writeFileSync(file, '{not json');

		const playlist = new Playlist();
		const player = makePlayer();

		assert.strictEqual(restoreSession({ player, playlist }, file), false);
		assert.strictEqual(playlist.isEmpty, true);
	});

	it('falls back when every track file is gone', () => {
		({ dir } = makeTrackDir());
		const file = path.join(dir, 'session.json');
		writeFileSync(
			file,
			JSON.stringify({
				tracks: [{ path: '/gone/track-0.mp3', name: 'track-0.mp3' }],
				currentIndex: 0,
				position: 0,
				shuffle: false,
				repeat: false,
			}),
		);

		const playlist = new Playlist();
		const player = makePlayer();

		assert.strictEqual(restoreSession({ player, playlist }, file), false);
		assert.strictEqual(playlist.isEmpty, true);
	});

	it('rebuilds a valid shuffle order with the current track first', () => {
		({ dir } = makeTrackDir());
		const file = path.join(dir, 'session.json');
		const tracks = [1, 2, 3].map((n) => ({
			path: path.join(dir, `track-${n}.mp3`),
			name: `track-${n}.mp3`,
		}));
		writeFileSync(
			file,
			JSON.stringify({
				tracks,
				currentIndex: 1,
				position: 0,
				shuffle: true,
				repeat: false,
			}),
		);

		const playlist = new Playlist();
		const player = makePlayer();

		restoreSession({ player, playlist }, file);
		assert.strictEqual(playlist.shuffle, true);
		assert.strictEqual(playlist.shuffleOrder[0], playlist.current);
		assert.strictEqual(playlist.shuffleOrder.length, 3);
	});
});
