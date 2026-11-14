import assert from 'node:assert';

import { buildMetadata, startMpris } from '../src/components/mpris.js';

const TRACK = { path: '/music/an album/song 1.mp3', name: 'song 1.mp3' };
const META = {
	title: 'Song One',
	artist: 'Jstar',
	album: 'Passin By',
	duration: 123.45,
};

describe('MPRIS metadata mapping (issues/029)', () => {
	it('maps metadata, path URL and index-based track id', () => {
		const meta = buildMetadata(META, TRACK, 3);

		assert.strictEqual(meta.trackId, '/com/trippnology/mixshell/Track/3');
		assert.strictEqual(meta.lengthUs, 123450000n);
		assert.strictEqual(meta.title, 'Song One');
		assert.deepStrictEqual(meta.artists, ['Jstar']);
		assert.strictEqual(meta.album, 'Passin By');
		assert.strictEqual(meta.url, `file://${TRACK.path}`.replaceAll(' ', '%20'));
	});

	it('falls back to the filename and blanks without metadata', () => {
		const meta = buildMetadata(null, TRACK, 0);

		assert.strictEqual(meta.title, 'song 1.mp3');
		assert.deepStrictEqual(meta.artists, []);
		assert.strictEqual(meta.album, '');
		assert.strictEqual(meta.lengthUs, 0n);
		assert.ok(meta.url.startsWith('file://'));
		assert.ok(meta.url.endsWith('song%201.mp3'));
	});

	it('returns an empty, valid entry with no track at all', () => {
		const meta = buildMetadata(null, null, -1);

		assert.strictEqual(meta.trackId, '/com/trippnology/mixshell/Track/0');
		assert.strictEqual(meta.title, '');
		assert.strictEqual(meta.url, '');
		assert.strictEqual(meta.lengthUs, 0n);
	});
});

describe('MPRIS startup (issues/029)', () => {
	it('starts on a session bus or returns null gracefully — never throws', async () => {
		const player = { on() {}, off() {}, position: 0 };
		const playlist = { on() {}, off() {}, repeat: 'off', shuffle: false };

		const handle = await startMpris({ player, playlist, quit() {} });

		assert.ok(handle === null || typeof handle.close === 'function');
		// close() twice must not throw either.
		handle?.close();
		handle?.close();
	});
});
