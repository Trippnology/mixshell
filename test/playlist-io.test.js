import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Playlist } from '../src/components/playlist.js';
import {
	filterLoadable,
	parseM3u,
	parsePls,
	readPlaylistFile,
	serializeM3u,
	serializePls,
} from '../src/utils/playlistIO.js';

const TRACKS = [
	{ path: '/music/alpha/one.mp3', name: 'one.mp3' },
	{ path: '/music/alpha/two.flac', name: 'two.flac' },
	{ path: '/music/beta/three.ogg', name: 'three.ogg' },
];

const LOOKUP = new Map([
	[
		'/music/alpha/one.mp3',
		{
			path: '/music/alpha/one.mp3',
			title: 'One',
			artist: 'Alpha',
			duration: 123.6,
		},
	],
	[
		'/music/alpha/two.flac',
		{
			path: '/music/alpha/two.flac',
			title: 'Two',
			artist: 'Unknown Artist',
			duration: 0,
		},
	],
]);

function tmpdir() {
	return fs.mkdtempSync(path.join(os.tmpdir(), 'mixshell-plio-'));
}

describe('parseM3u', () => {
	it('resolves relative entries against baseDir', () => {
		const entries = parseM3u('sub/one.mp3\n../two.flac\n', {
			baseDir: '/music/lists',
		});
		assert.deepStrictEqual(entries, [
			{ path: path.resolve('/music/lists', 'sub/one.mp3') },
			{ path: path.resolve('/music/lists', '../two.flac') },
		]);
	});

	it('passes absolute paths and file:// URLs through', () => {
		const abs = path.resolve('/music/abs.mp3');
		const text = `${abs}\nfile:///music/from-url.mp3\n`;
		const entries = parseM3u(text, { baseDir: '/somewhere' });
		assert.strictEqual(entries[0].path, abs);
		assert.strictEqual(entries[1].path, path.resolve('/music/from-url.mp3'));
	});

	it('tolerates CRLF, blank lines, comments and a BOM', () => {
		const text = `\uFEFF#EXTM3U\r\n\r\n#EXTINF:99,Who Knows\r\none.mp3\r\n#EXTINF:-1,\r\ntwo.mp3\r\n`;
		const entries = parseM3u(text, { baseDir: '/music' });
		assert.deepStrictEqual(entries, [
			{ path: path.resolve('/music', 'one.mp3') },
			{ path: path.resolve('/music', 'two.mp3') },
		]);
	});
});

describe('parsePls', () => {
	const FULL = [
		'[playlist]',
		'File1=one.mp3',
		'Title1=One',
		'Length1=123',
		'File2=/music/two.flac',
		'Title2=Two',
		'Length2=-1',
		'NumberOfEntries=2',
		'Version=2',
		'',
	].join('\r\n');

	it('parses v2 with CRLF endings and pairs metadata', () => {
		const entries = parsePls(FULL, { baseDir: '/music/lists' });
		assert.strictEqual(entries.length, 2);
		assert.strictEqual(
			entries[0].path,
			path.resolve('/music/lists', 'one.mp3'),
		);
		assert.strictEqual(entries[0].title, 'One');
		assert.strictEqual(entries[0].duration, 123);
		assert.strictEqual(entries[1].path, path.resolve('/music/two.flac'));
		assert.strictEqual(entries[1].duration, -1);
	});

	it('tolerates missing NumberOfEntries, gaps and case variation', () => {
		const text = [
			'[playlist]',
			'file1=a.mp3',
			'FILE3=c.mp3',
			'length3=45',
			'Version=2',
		].join('\n');
		const entries = parsePls(text, { baseDir: '/music' });
		assert.strictEqual(entries.length, 2);
		assert.strictEqual(entries[0].path, path.resolve('/music', 'a.mp3'));
		assert.strictEqual(entries[0].duration, -1);
		assert.strictEqual(entries[1].path, path.resolve('/music', 'c.mp3'));
		assert.strictEqual(entries[1].duration, 45);
	});
});

describe('serializeM3u', () => {
	it('writes EXTINF labels from the lookup with -1 for unknown durations', () => {
		const text = serializeM3u(TRACKS.slice(0, 2), { lookup: LOOKUP });
		const lines = text.split('\n');
		assert.strictEqual(lines[0], '#EXTM3U');
		assert.strictEqual(lines[1], '#EXTINF:124,Alpha - One');
		assert.strictEqual(lines[2], '/music/alpha/one.mp3');
		// Unknown Artist label folds to the bare title; duration 0 → -1.
		assert.strictEqual(lines[3], '#EXTINF:-1,Two');
		assert.strictEqual(lines[4], '/music/alpha/two.flac');
	});

	it('relativizes paths under baseDir and keeps others absolute', () => {
		const text = serializeM3u(TRACKS, { baseDir: '/music/alpha' });
		const lines = text.split('\n');
		assert.strictEqual(lines[2], 'one.mp3');
		assert.strictEqual(
			lines[4],
			path.relative('/music/alpha', '/music/alpha/two.flac'),
		);
		assert.strictEqual(lines[6], '/music/beta/three.ogg');
	});

	it('falls back to the filename when nothing is known', () => {
		const text = serializeM3u([{ path: '/x/y/song.mp3', name: 'song.mp3' }]);
		assert.ok(text.includes('#EXTINF:-1,song.mp3'));
	});
});

describe('serializePls', () => {
	it('writes the v2 skeleton with 1-based numbering', () => {
		const text = serializePls(TRACKS, { lookup: LOOKUP, baseDir: '/music' });
		const lines = text.split('\n');
		assert.strictEqual(lines[0], '[playlist]');
		assert.strictEqual(lines[1], 'File1=alpha/one.mp3');
		assert.strictEqual(lines[2], 'Title1=Alpha - One');
		assert.strictEqual(lines[3], 'Length1=124');
		assert.strictEqual(lines[4], 'File2=alpha/two.flac');
		assert.ok(text.includes(`NumberOfEntries=${TRACKS.length}`));
		assert.ok(text.includes('Version=2'));
	});
});

describe('round-trip', () => {
	it('m3u save → load reproduces paths and order', () => {
		const text = serializeM3u(TRACKS, { baseDir: '/music/alpha' });
		const entries = parseM3u(text, { baseDir: '/music/alpha' });
		assert.deepStrictEqual(
			entries.map((entry) => entry.path),
			TRACKS.map((track) => track.path),
		);
	});

	it('pls save → load reproduces paths and order', () => {
		const text = serializePls(TRACKS, { baseDir: '/music/alpha' });
		const entries = parsePls(text, { baseDir: '/music/alpha' });
		assert.deepStrictEqual(
			entries.map((entry) => entry.path),
			TRACKS.map((track) => track.path),
		);
	});
});

describe('filterLoadable', () => {
	it('keeps existing audio files, counts the rest', () => {
		const root = tmpdir();
		try {
			const live = path.join(root, 'live.mp3');
			fs.writeFileSync(live, 'x');
			const { tracks, skipped } = filterLoadable([
				{ path: live },
				{ path: path.join(root, 'gone.mp3') },
				{ path: path.join(root, 'notes.txt') },
			]);
			assert.deepStrictEqual(tracks, [{ path: live, name: 'live.mp3' }]);
			assert.strictEqual(skipped, 2);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

describe('readPlaylistFile', () => {
	it('sniffs m3u/pls by extension', () => {
		const root = tmpdir();
		try {
			const m3u = path.join(root, 'list.m3u');
			fs.writeFileSync(m3u, 'a.mp3\n');
			assert.strictEqual(readPlaylistFile(m3u).length, 1);
			const pls = path.join(root, 'list.pls');
			fs.writeFileSync(pls, '[playlist]\nFile1=a.mp3\n');
			assert.strictEqual(readPlaylistFile(pls).length, 1);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it('reads the legacy json shape', () => {
		const root = tmpdir();
		try {
			const json = path.join(root, 'list.json');
			fs.writeFileSync(
				json,
				JSON.stringify({ tracks: [{ path: '/a.mp3', name: 'a.mp3' }] }),
			);
			assert.deepStrictEqual(readPlaylistFile(json), [{ path: '/a.mp3' }]);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it('rejects unknown extensions', () => {
		assert.throws(
			() => readPlaylistFile('/x/list.f4v'),
			/Unsupported playlist format/,
		);
	});
});

describe('Playlist.loadTracks', () => {
	it('replaces the queue, parks the cursor on track 1, emits updated', () => {
		const playlist = new Playlist();
		let updates = 0;
		let trackChanges = 0;
		playlist.on('updated', () => updates++);
		playlist.on('trackChanged', () => trackChanges++);
		playlist.loadTracks(TRACKS.map((track) => ({ ...track })));
		assert.strictEqual(playlist.length, 3);
		assert.strictEqual(playlist.currentIndex, 0);
		assert.strictEqual(updates, 1);
		assert.strictEqual(trackChanges, 0);
	});

	it('rebuilds the shuffle order and handles the empty queue', () => {
		const playlist = new Playlist();
		playlist.toggleShuffle();
		playlist.loadTracks(TRACKS);
		assert.strictEqual(playlist.shuffleOrder.length, 3);
		playlist.loadTracks([]);
		assert.strictEqual(playlist.currentIndex, -1);
		assert.deepStrictEqual(playlist.shuffleOrder, []);
	});
});
