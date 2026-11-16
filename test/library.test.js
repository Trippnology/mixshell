import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';

import { Library } from '../src/components/library.js';

// Deterministic fake parser: file name decides artist/album/genre/year so
// grouping assertions don't depend on real tag reading.
function fakeMeta(filePath) {
	const name = path.basename(filePath);
	const n = name.charAt(0);
	return {
		title: `Title ${n.toUpperCase()}`,
		artist: `Artist ${n}`,
		albumArtist: n === 'a' ? 'Album Artist A' : `Artist ${n}`,
		album: `Album ${n}`,
		genre: n === 'a' ? 'Rock' : '',
		year: n === 'a' ? 2020 : '',
		trackNumber: `${name.charCodeAt(0) % 10}/12`,
		duration: 60 + (n.charCodeAt(0) % 26),
		images: n === 'a' ? [{ format: 'image/jpeg' }] : null,
	};
}

function makeLibraryDir() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mixshell-lib-'));
	fs.mkdirSync(path.join(root, 'nested'), { recursive: true });
	const files = [
		'a.mp3',
		'b.flac',
		'c.mp3',
		path.join('nested', 'd.ogg'),
		'ignored.txt',
	];
	for (const file of files) {
		fs.writeFileSync(path.join(root, file), 'audio-bytes');
	}
	return root;
}

function makeLibrary(root) {
	let parses = 0;
	const library = new Library({
		dbPath: path.join(root, 'library.db'),
		parse: async (filePath) => {
			parses++;
			return fakeMeta(filePath);
		},
	});
	return { library, parsed: () => parses };
}

describe('Library', () => {
	let root;
	let library;

	beforeEach(() => {
		root = makeLibraryDir();
		({ library } = makeLibrary(root));
	});

	afterEach(() => {
		library.close();
		fs.rmSync(root, { recursive: true, force: true });
	});

	describe('scan', () => {
		it('indexes audio files recursively, skipping non-audio', async () => {
			await library.scan([root]);
			assert.strictEqual(library.count(), 4);
		});

		it('emits progress and done events', async () => {
			const events = [];
			library.on('scanProgress', (done, total) =>
				events.push(['progress', done, total]),
			);
			library.on('scanDone', (stats) =>
				events.push(['done', stats.total, stats.indexed]),
			);
			await library.scan([root]);
			assert.deepStrictEqual(events[0], ['progress', 0, 4]);
			assert.deepStrictEqual(events.at(-1), ['done', 4, 4]);
			assert.ok(
				events.filter((e) => e[0] === 'progress').length >= 2,
				'expected at least one progress step past zero',
			);
		});

		it('is incremental: unchanged files are not re-parsed', async () => {
			const { library: lib, parsed } = makeLibrary(root);
			await lib.scan([root]);
			assert.strictEqual(parsed(), 4);
			await lib.scan([root]);
			assert.strictEqual(parsed(), 4);
			lib.close();
		});

		it('re-parses a file whose size changed', async () => {
			const { library: lib, parsed } = makeLibrary(root);
			await lib.scan([root]);
			const afterFirst = parsed();
			fs.appendFileSync(path.join(root, 'a.mp3'), 'more-bytes');
			await lib.scan([root]);
			assert.strictEqual(parsed(), afterFirst + 1);
			lib.close();
		});

		it('prunes rows for files removed from disk', async () => {
			await library.scan([root]);
			fs.rmSync(path.join(root, 'nested'), { recursive: true });
			await library.scan([root]);
			assert.strictEqual(library.count(), 3);
		});

		it('collapses concurrent scans', async () => {
			await Promise.all([library.scan([root]), library.scan([root])]);
			assert.strictEqual(library.count(), 4);
		});

		it('tolerates missing roots', async () => {
			await library.scan([path.join(root, 'nope')]);
			assert.strictEqual(library.count(), 0);
		});
	});

	describe('stored metadata', () => {
		beforeEach(async () => {
			await library.scan([root]);
		});

		it('groups artists by album artist', () => {
			const groups = library.groupBy('artists');
			assert.deepStrictEqual(groups, [
				{ value: 'Album Artist A', count: 1 },
				{ value: 'Artist b', count: 1 },
				{ value: 'Artist c', count: 1 },
				{ value: 'Artist d', count: 1 },
			]);
		});

		it('groups empty genres under Unknown and maps them back', () => {
			const groups = library.groupBy('genres');
			assert.deepStrictEqual(groups, [
				{ value: 'Rock', count: 1 },
				{ value: 'Unknown', count: 3 },
			]);
			assert.strictEqual(library.tracksWhere('genres', 'Unknown').length, 3);
			assert.strictEqual(library.tracksWhere('genres', 'Rock').length, 1);
		});

		it('groups empty years under Unknown and maps them back', () => {
			const groups = library.groupBy('years');
			assert.deepStrictEqual(groups, [
				{ value: 2020, count: 1 },
				{ value: 'Unknown', count: 3 },
			]);
			assert.strictEqual(library.tracksWhere('years', 2020).length, 1);
			assert.strictEqual(library.tracksWhere('years', 'Unknown').length, 3);
		});

		it('groups albums and maps values back to tracks', () => {
			const groups = library.groupBy('albums');
			assert.strictEqual(groups.length, 4);
			assert.strictEqual(library.tracksWhere('albums', 'Album a').length, 1);
		});

		it('stores the art flag, not bytes', async () => {
			const [withArt] = library.tracksWhere('albums', 'Album a');
			assert.strictEqual(withArt.hasArt, 1);
			const [withoutArt] = library.tracksWhere('albums', 'Album b');
			assert.strictEqual(withoutArt.hasArt, 0);
		});
	});

	describe('search', () => {
		beforeEach(async () => {
			await library.scan([root]);
		});

		it('matches title/artist/album case-insensitively', () => {
			assert.strictEqual(library.search('title a').length, 1);
			assert.strictEqual(library.search('artist b').length, 1);
			assert.strictEqual(library.search('album c').length, 1);
		});

		it('escapes LIKE wildcards in the query', () => {
			// No track contains a literal % — an unescaped query would match all.
			assert.strictEqual(library.search('%').length, 0);
			assert.strictEqual(library.search('_').length, 0);
		});
	});

	describe('play log', () => {
		beforeEach(async () => {
			await library.scan([root]);
		});

		it('counts plays and stamps first/last played', () => {
			const trackPath = path.join(root, 'a.mp3');
			const t0 = 1_000_000;
			const t1 = 2_000_000;
			library.recordPlay(trackPath, t0);
			library.recordPlay(trackPath, t1);
			const [track] = library.tracksWhere('albums', 'Album a');
			assert.strictEqual(track.playCount, 2);
			assert.strictEqual(track.firstPlayed, t0);
			assert.strictEqual(track.lastPlayed, t1);
		});

		it('appends to the plays log', () => {
			const trackPath = path.join(root, 'a.mp3');
			library.recordPlay(trackPath, 123);
			const rows = library.db
				.prepare('SELECT path, played_at FROM plays ORDER BY id')
				.all();
			assert.deepStrictEqual(rows, [{ path: trackPath, played_at: 123 }]);
		});

		it('counts plays for files never scanned (minimal row)', () => {
			const ghost = path.join(root, 'unscanned.mp3');
			library.recordPlay(ghost, 42);
			const [track] = library.mostPlayed();
			assert.strictEqual(track.path, ghost);
			assert.strictEqual(track.playCount, 1);
			assert.strictEqual(track.title, 'unscanned.mp3');
		});

		it('orders mostPlayed by play count', () => {
			library.recordPlay(path.join(root, 'b.flac'), 1);
			library.recordPlay(path.join(root, 'b.flac'), 2);
			library.recordPlay(path.join(root, 'b.flac'), 3);
			library.recordPlay(path.join(root, 'c.mp3'), 4);
			const most = library.mostPlayed();
			assert.strictEqual(most[0].title, 'Title B');
			assert.strictEqual(most[0].playCount, 3);
			assert.strictEqual(most[1].title, 'Title C');
		});

		it('mostPlayed windows: year cutoff excludes last-year plays', () => {
			const now = Date.now();
			const yearStart = new Date(new Date(now).getFullYear(), 0, 1).getTime();
			const b = path.join(root, 'b.flac');
			const c = path.join(root, 'c.mp3');
			library.recordPlay(b, yearStart + 1000);
			library.recordPlay(b, yearStart + 2000);
			// Old enough to predate the 30-day window too, but inside the year.
			library.recordPlay(c, now - 40 * 86400000);
			// Strictly before this year's local Jan 1.
			library.recordPlay(c, yearStart - 1000);

			const year = library.mostPlayed('year');
			assert.strictEqual(year.length, 2);
			assert.strictEqual(year[0].title, 'Title B');
			assert.strictEqual(year[0].windowPlays, 2);
			assert.strictEqual(year[1].title, 'Title C');
			assert.strictEqual(year[1].windowPlays, 1);
		});

		it('mostPlayed windows: 30d and 7d rolling membership', () => {
			const now = Date.now();
			const b = path.join(root, 'b.flac');
			const c = path.join(root, 'c.mp3');
			library.recordPlay(b, now - 40 * 86400000); // outside both
			library.recordPlay(b, now - 10 * 86400000); // 30d only
			library.recordPlay(b, now - 86400000); // both
			library.recordPlay(c, now - 10 * 86400000); // 30d only

			const d30 = library.mostPlayed('30d');
			assert.deepStrictEqual(
				d30.map((t) => [t.title, t.windowPlays]),
				[
					['Title B', 2],
					['Title C', 1],
				],
			);
			const d7 = library.mostPlayed('7d');
			assert.deepStrictEqual(
				d7.map((t) => [t.title, t.windowPlays]),
				[['Title B', 1]],
			);
		});

		it('mostPlayed windows: ties order by last played desc', () => {
			const now = Date.now();
			library.recordPlay(path.join(root, 'a.mp3'), now - 2 * 86400000);
			library.recordPlay(path.join(root, 'nested', 'd.ogg'), now - 86400000);
			const d7 = library.mostPlayed('7d');
			assert.deepStrictEqual(
				d7.map((t) => t.title),
				['Title D', 'Title A'],
			);
		});

		it('mostPlayed windows: empty window returns no rows', () => {
			const now = Date.now();
			library.recordPlay(path.join(root, 'b.flac'), now - 20 * 86400000);
			assert.strictEqual(library.mostPlayed('7d').length, 0);
			assert.strictEqual(library.mostPlayed('30d').length, 1);
		});

		it('mostPlayed windows: unknown window falls back to all-time', () => {
			library.recordPlay(path.join(root, 'b.flac'), 1);
			const most = library.mostPlayed('nonsense');
			assert.strictEqual(most.length, 1);
			assert.strictEqual(most[0].windowPlays, undefined);
		});

		it('recentlyPlayed excludes never-played tracks', () => {
			library.recordPlay(path.join(root, 'b.flac'), 1);
			const recent = library.recentlyPlayed();
			assert.strictEqual(recent.length, 1);
			assert.strictEqual(recent[0].title, 'Title B');
		});

		it('orders recentlyAdded by insertion, newest first', async () => {
			// The scan stamps all files with the same added_at; newest-first
			// falls back to path order within a tie.
			const recent = library.recentlyAdded(2);
			assert.strictEqual(recent.length, 2);
			assert.ok(recent[0].addedAt >= recent[1].addedAt);
		});
	});

	describe('favourites', () => {
		beforeEach(async () => {
			await library.scan([root]);
		});

		it('round-trips the flag through favourites()', () => {
			const trackPath = path.join(root, 'a.mp3');
			assert.deepStrictEqual(library.favourites(), []);
			assert.strictEqual(library.toggleFavourite(trackPath), true);
			const [fav] = library.favourites();
			assert.strictEqual(fav.path, trackPath);
			assert.strictEqual(fav.favourite, 1);
			assert.strictEqual(library.toggleFavourite(trackPath), false);
			assert.deepStrictEqual(library.favourites(), []);
		});

		it('toggleFavourite flips and returns the new state', () => {
			const trackPath = path.join(root, 'b.flac');
			assert.strictEqual(library.toggleFavourite(trackPath), true);
			assert.strictEqual(library.toggleFavourite(trackPath), false);
			assert.strictEqual(library.favourites().length, 0);
		});

		it('stars a file never scanned by indexing it (filename bootstrap)', () => {
			const ghost = path.join(root, 'unscanned.mp3');
			assert.strictEqual(library.toggleFavourite(ghost), true);
			const [fav] = library.favourites();
			assert.strictEqual(fav.path, ghost);
			assert.strictEqual(fav.title, 'unscanned.mp3');
		});

		it('survives a rescan of a changed file', async () => {
			const trackPath = path.join(root, 'a.mp3');
			library.toggleFavourite(trackPath);
			fs.appendFileSync(trackPath, 'more-bytes'); // size changes → re-parse
			await library.scan([root]);
			const [fav] = library.favourites();
			assert.strictEqual(fav.path, trackPath);
			assert.strictEqual(fav.favourite, 1);
		});

		it('applies a sort spec', () => {
			library.toggleFavourite(path.join(root, 'a.mp3'));
			library.toggleFavourite(path.join(root, 'c.mp3'));
			assert.deepStrictEqual(
				library
					.favourites({ key: 'title', dir: 'desc' })
					.map((track) => track.title),
				['Title C', 'Title A'],
			);
		});

		it('favouritePaths lists starred paths for the row icons', () => {
			const trackPath = path.join(root, 'nested', 'd.ogg');
			library.toggleFavourite(trackPath);
			assert.deepStrictEqual(library.favouritePaths(), [trackPath]);
		});
	});

	// Schema bump (issues/045): a database created before the favourite
	// column must migrate in place without losing its rows.
	describe('favourite column migration', () => {
		it('adds the column to a pre-favourite database, keeping data', () => {
			const legacyRoot = fs.mkdtempSync(
				path.join(os.tmpdir(), 'mixshell-legacy-'),
			);
			const dbPath = path.join(legacyRoot, 'library.db');
			const legacy = new Database(dbPath);
			// Pre-favourite schema, compressed; the column list must match
			// what TRACK_COLUMNS and the upsert touch.
			legacy.exec(`
				CREATE TABLE tracks (
					path TEXT PRIMARY KEY,
					title TEXT NOT NULL DEFAULT '', artist TEXT NOT NULL DEFAULT '',
					album_artist TEXT NOT NULL DEFAULT '', album TEXT NOT NULL DEFAULT '',
					genre TEXT NOT NULL DEFAULT '', year INTEGER,
					track TEXT NOT NULL DEFAULT '', duration REAL NOT NULL DEFAULT 0,
					mtime_ms INTEGER NOT NULL DEFAULT 0, size INTEGER NOT NULL DEFAULT 0,
					has_art INTEGER NOT NULL DEFAULT 0, play_count INTEGER NOT NULL DEFAULT 0,
					first_played INTEGER, last_played INTEGER,
					added_at INTEGER NOT NULL DEFAULT 0
				);
			`);
			legacy
				.prepare(
					`INSERT INTO tracks (path, title, mtime_ms, size, added_at, play_count)
					 VALUES (?, ?, 1, 1, 1, 7)`,
				)
				.run(path.join(legacyRoot, 'old.mp3'), 'Old title');
			legacy.close();

			const library = new Library({ dbPath, parse: fakeMeta });
			try {
				const [track] = library.search('');
				assert.strictEqual(track.playCount, 7);
				assert.strictEqual(track.favourite, 0);
				library.toggleFavourite(track.path);
				assert.strictEqual(library.favourites().length, 1);
			} finally {
				library.close();
				fs.rmSync(legacyRoot, { recursive: true, force: true });
			}
		});
	});

	describe('countForRoot', () => {
		beforeEach(async () => {
			await library.scan([root]);
		});

		it('counts every indexed track under the root, recursively', () => {
			assert.strictEqual(library.countForRoot(root), 4);
		});

		it('accepts a root with a trailing separator', () => {
			assert.strictEqual(library.countForRoot(`${root}${path.sep}`), 4);
		});

		it('returns zero for an unindexed root', () => {
			assert.strictEqual(library.countForRoot(path.join(root, 'nope')), 0);
		});

		it('does not count a sibling root sharing the prefix', async () => {
			const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'mixshell-roots-'));
			try {
				const music = path.join(parent, 'music');
				const music2 = path.join(parent, 'music2');
				fs.mkdirSync(music);
				fs.mkdirSync(music2);
				fs.writeFileSync(path.join(music, 'a.mp3'), 'x');
				fs.writeFileSync(path.join(music2, 'b.mp3'), 'x');
				await library.scan([music, music2]);
				assert.strictEqual(library.countForRoot(music), 1);
				assert.strictEqual(library.countForRoot(music2), 1);
			} finally {
				fs.rmSync(parent, { recursive: true, force: true });
			}
		});

		it('escapes LIKE wildcards in the root path', async () => {
			const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'mixshell-roots-'));
			try {
				const wild = path.join(parent, '100%_mix');
				const lookalike = path.join(parent, '100Xmix');
				fs.mkdirSync(wild);
				fs.mkdirSync(lookalike);
				fs.writeFileSync(path.join(wild, 'a.mp3'), 'x');
				fs.writeFileSync(path.join(lookalike, 'b.mp3'), 'x');
				await library.scan([parent]);
				assert.strictEqual(library.countForRoot(wild), 1);
				assert.strictEqual(library.countForRoot(lookalike), 1);
			} finally {
				fs.rmSync(parent, { recursive: true, force: true });
			}
		});
	});

	// Sort controls (issues/033). Own fixture with varied titles/artists/
	// albums/years/tracks so every sort key has a distinct expected order;
	// a two-phase scan gives the 'added' sort two distinct added_at stamps.
	describe('sorting', () => {
		const SORT_META = {
			'01.mp3': {
				title: 'Alpha',
				artist: 'Zeta',
				albumArtist: 'Zeta',
				album: 'B-side',
				genre: 'Rock',
				year: 1999,
				trackNumber: '3/4',
				duration: 30,
				images: null,
			},
			'02.mp3': {
				title: 'Bravo',
				artist: 'Alpha',
				albumArtist: 'Alpha',
				album: 'B-side',
				genre: '',
				year: 2001,
				trackNumber: '1/4',
				duration: 200,
				images: null,
			},
			'03.mp3': {
				title: 'Charlie',
				artist: 'Alpha',
				albumArtist: 'Alpha',
				album: 'A-side',
				genre: '',
				year: null,
				trackNumber: '2/4',
				duration: 120,
				images: null,
			},
			'04.flac': {
				title: 'Delta',
				artist: 'Yankee',
				albumArtist: 'Yankee',
				album: 'A-side',
				genre: '',
				year: 2001,
				trackNumber: '',
				duration: 60,
				images: null,
			},
		};

		let root;
		let library;

		const names = (rows) => rows.map((row) => path.basename(row.path));

		beforeEach(async () => {
			root = fs.mkdtempSync(path.join(os.tmpdir(), 'mixshell-sort-'));
			for (const name of ['01.mp3', '02.mp3']) {
				fs.writeFileSync(path.join(root, name), 'audio-bytes');
			}
			library = new Library({
				dbPath: path.join(root, 'library.db'),
				parse: async (filePath) => ({ ...SORT_META[path.basename(filePath)] }),
			});
			await library.scan([root]);
			// Distinct added_at stamp for the second batch (issues/033).
			await new Promise((resolve) => setTimeout(resolve, 5));
			for (const name of ['03.mp3', '04.flac']) {
				fs.writeFileSync(path.join(root, name), 'audio-bytes');
			}
			await library.scan([root]);
		});

		afterEach(() => {
			library.close();
			fs.rmSync(root, { recursive: true, force: true });
		});

		it('no sort, or an unknown key, keeps the default album/track order', () => {
			const expected = ['04.flac', '03.mp3', '02.mp3', '01.mp3'];
			assert.deepStrictEqual(names(library.search('')), expected);
			assert.deepStrictEqual(
				names(library.search('', { key: 'bogus', dir: 'desc' })),
				expected,
			);
		});

		it('sorts by title both directions', () => {
			assert.deepStrictEqual(
				names(library.search('', { key: 'title', dir: 'asc' })),
				['01.mp3', '02.mp3', '03.mp3', '04.flac'],
			);
			assert.deepStrictEqual(
				names(library.search('', { key: 'title', dir: 'desc' })),
				['04.flac', '03.mp3', '02.mp3', '01.mp3'],
			);
		});

		it('sorts by artist with album/track tiebreaks', () => {
			// Alpha's two tracks order by album (A-side before B-side).
			assert.deepStrictEqual(
				names(library.search('', { key: 'artist', dir: 'asc' })),
				['03.mp3', '02.mp3', '04.flac', '01.mp3'],
			);
		});

		it('sorts by year numerically with NULLs last in both directions', () => {
			assert.deepStrictEqual(
				names(library.search('', { key: 'year', dir: 'asc' })),
				['01.mp3', '02.mp3', '04.flac', '03.mp3'],
			);
			assert.deepStrictEqual(
				names(library.search('', { key: 'year', dir: 'desc' })),
				['02.mp3', '04.flac', '01.mp3', '03.mp3'],
			);
		});

		it('sorts by track number numerically', () => {
			// CAST('' AS INTEGER) is 0, so the empty track sorts first —
			// matching the existing default order's convention.
			assert.deepStrictEqual(
				names(library.search('', { key: 'track', dir: 'asc' })),
				['04.flac', '02.mp3', '03.mp3', '01.mp3'],
			);
			assert.deepStrictEqual(
				names(library.search('', { key: 'track', dir: 'desc' })),
				['01.mp3', '03.mp3', '02.mp3', '04.flac'],
			);
		});

		it('sorts by play count', () => {
			library.recordPlay(path.join(root, '01.mp3'), 1);
			library.recordPlay(path.join(root, '01.mp3'), 2);
			library.recordPlay(path.join(root, '03.mp3'), 3);
			assert.deepStrictEqual(
				names(library.search('', { key: 'playcount', dir: 'desc' })),
				['01.mp3', '03.mp3', '02.mp3', '04.flac'],
			);
			assert.deepStrictEqual(
				names(library.search('', { key: 'playcount', dir: 'asc' })),
				['02.mp3', '04.flac', '03.mp3', '01.mp3'],
			);
		});

		it('sorts by added date, newest first', () => {
			assert.deepStrictEqual(
				names(library.search('', { key: 'added', dir: 'desc' })),
				['03.mp3', '04.flac', '01.mp3', '02.mp3'],
			);
			assert.deepStrictEqual(
				names(library.search('', { key: 'added', dir: 'asc' })),
				['01.mp3', '02.mp3', '03.mp3', '04.flac'],
			);
		});

		it('applies the sort to search results', () => {
			assert.deepStrictEqual(
				names(library.search('A-side', { key: 'title', dir: 'asc' })),
				['03.mp3', '04.flac'],
			);
		});

		it('applies the sort to drilled group views', () => {
			assert.deepStrictEqual(
				names(
					library.tracksWhere('albums', 'A-side', {
						key: 'year',
						dir: 'asc',
					}),
				),
				['04.flac', '03.mp3'],
			);
		});

		it('applies the sort to mostPlayed windows', () => {
			const now = Date.now();
			library.recordPlay(path.join(root, '01.mp3'), now);
			library.recordPlay(path.join(root, '02.mp3'), now);
			library.recordPlay(path.join(root, '04.flac'), now);
			assert.deepStrictEqual(
				names(library.mostPlayed('7d', { key: 'title', dir: 'asc' })),
				['01.mp3', '02.mp3', '04.flac'],
			);
		});

		it('group views sort by name both directions', () => {
			assert.deepStrictEqual(
				library.groupBy('artists', { key: 'name', dir: 'asc' }),
				[
					{ value: 'Alpha', count: 2 },
					{ value: 'Yankee', count: 1 },
					{ value: 'Zeta', count: 1 },
				],
			);
			assert.deepStrictEqual(
				library.groupBy('artists', { key: 'name', dir: 'desc' }),
				[
					{ value: 'Zeta', count: 1 },
					{ value: 'Yankee', count: 1 },
					{ value: 'Alpha', count: 2 },
				],
			);
		});

		it('group views sort by count with name tiebreaks', () => {
			assert.deepStrictEqual(
				library.groupBy('artists', { key: 'count', dir: 'desc' }),
				[
					{ value: 'Alpha', count: 2 },
					{ value: 'Yankee', count: 1 },
					{ value: 'Zeta', count: 1 },
				],
			);
			assert.deepStrictEqual(
				library.groupBy('artists', { key: 'count', dir: 'asc' }),
				[
					{ value: 'Yankee', count: 1 },
					{ value: 'Zeta', count: 1 },
					{ value: 'Alpha', count: 2 },
				],
			);
			assert.deepStrictEqual(
				library.groupBy('genres', { key: 'count', dir: 'desc' }),
				[
					{ value: 'Unknown', count: 3 },
					{ value: 'Rock', count: 1 },
				],
			);
		});

		it('years group sorts numerically with Unknown last', () => {
			assert.deepStrictEqual(
				library.groupBy('years', { key: 'name', dir: 'desc' }),
				[
					{ value: 2001, count: 2 },
					{ value: 1999, count: 1 },
					{ value: 'Unknown', count: 1 },
				],
			);
			assert.deepStrictEqual(
				library.groupBy('years', { key: 'count', dir: 'desc' }),
				[
					{ value: 2001, count: 2 },
					{ value: 1999, count: 1 },
					{ value: 'Unknown', count: 1 },
				],
			);
		});
	});

	describe('durations (issues/046)', () => {
		it('returns scanned durations keyed by path, misses omitted', async () => {
			await library.scan([root]);
			const byPath = library.durationsByPaths([
				path.join(root, 'a.mp3'),
				path.join(root, 'nope.mp3'),
			]);
			assert.strictEqual(byPath.size, 1);
			assert.ok(byPath.get(path.join(root, 'a.mp3')) > 0);
			assert.strictEqual(byPath.has(path.join(root, 'nope.mp3')), false);
		});

		it('learnDurations bootstraps unscanned files and fills empty durations', () => {
			const fresh = path.join(root, 'fresh.mp3');
			let updates = 0;
			library.on('updated', () => updates++);
			const changed = library.learnDurations([{ path: fresh, seconds: 123.5 }]);
			assert.strictEqual(changed, 1);
			assert.strictEqual(library.durationsByPaths([fresh]).get(fresh), 123.5);
			assert.strictEqual(updates, 1);
		});

		it('learnDurations never clobbers a scanned duration', async () => {
			await library.scan([root]);
			const known = path.join(root, 'a.mp3');
			const before = library.durationsByPaths([known]).get(known);
			const changed = library.learnDurations([{ path: known, seconds: 999 }]);
			assert.strictEqual(changed, 0);
			assert.strictEqual(library.durationsByPaths([known]).get(known), before);
		});

		it('learnDurations skips non-positive values in a batch', () => {
			const a = path.join(root, 'a.mp3');
			const b = path.join(root, 'b.mp3');
			const changed = library.learnDurations([
				{ path: a, seconds: 0 },
				{ path: b, seconds: 42 },
			]);
			assert.strictEqual(changed, 1);
			assert.strictEqual(library.durationsByPaths([a, b]).size, 1);
		});
	});
});
