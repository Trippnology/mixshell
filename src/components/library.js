// Media library backend (issues/023): SQLite index over the configured
// library directories, an append-only play log, and the query surface the
// library panel renders from. Synchronous better-sqlite3 calls, prepared
// statements, no ORM; scanning is async with bounded parse concurrency and
// batched write transactions.

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate as nextTask } from 'node:timers/promises';

import Database from 'better-sqlite3';

import { isAudioFile, LIBRARY_DB_FILE } from '../constants.js';
import { DBG } from '../utils/debug.js';
import { fallbackMetadata, readMetadata } from '../utils/id3.js';

// Panel view set and the smart-view → method map (the panel renders the
// row label from the view, tracks from the method).
export const LIBRARY_VIEWS = [
	{ key: 'artists', label: 'Artists' },
	{ key: 'albums', label: 'Albums' },
	{ key: 'genres', label: 'Genres' },
	{ key: 'years', label: 'Years' },
	{ key: 'mostplayed', label: 'Most Played' },
	{ key: 'recentadded', label: 'Recently Added' },
	{ key: 'recentplayed', label: 'Recently Played' },
	{ key: 'favourites', label: 'Favourites' },
	{ key: 'search', label: 'Search' },
];

export const LIB_SMART = {
	mostplayed: 'mostPlayed',
	recentadded: 'recentlyAdded',
	recentplayed: 'recentlyPlayed',
	favourites: 'favourites',
};

// Most Played time windows (issues/032). 'all' reads the denormalised
// play_count; the rest aggregate the plays log over a cutoff computed in
// JS (local time for the year boundary). Order is the cycle order.
export const PLAY_WINDOWS = [
	{ key: 'all', label: 'All time' },
	{ key: 'year', label: 'This year' },
	{ key: '30d', label: '30 days' },
	{ key: '7d', label: '7 days' },
];

// Track-sort allowlist (issues/033): key → { label, natural, col, pre?, ties? }.
// Columns are `t.`-prefixed so the built fragments order both #tracks and
// the windowed mostPlayed JOIN (both alias tracks as t). Callers pass one
// of these keys — never interpolate a caller-supplied string into SQL.
// `natural` is the direction a sort cycle lands on (Play count/Recently
// added open descending, Year newest-first).
export const TRACK_SORTS = {
	title: { label: 'Title', natural: 'asc', col: 't.title COLLATE NOCASE' },
	artist: {
		label: 'Artist',
		natural: 'asc',
		col: 't.artist COLLATE NOCASE',
		ties: ', t.album COLLATE NOCASE, CAST(t.track AS INTEGER)',
	},
	album: {
		label: 'Album',
		natural: 'asc',
		col: 't.album COLLATE NOCASE',
		ties: ', CAST(t.track AS INTEGER), t.title COLLATE NOCASE',
	},
	year: {
		label: 'Year',
		natural: 'desc',
		pre: 't.year IS NULL, ',
		col: 't.year',
	},
	track: {
		label: 'Track No',
		natural: 'asc',
		col: 'CAST(t.track AS INTEGER)',
	},
	playcount: { label: 'Play count', natural: 'desc', col: 't.play_count' },
	added: { label: 'Recently added', natural: 'desc', col: 't.added_at' },
};

// Group-sort allowlist (issues/033): Name · Count. Count falls back to the
// name order for ties so equal-sized groups never shuffle between renders.
export const GROUP_SORTS = {
	name: { label: 'Name', natural: 'asc', col: 'value COLLATE NOCASE' },
	count: {
		label: 'Count',
		natural: 'desc',
		col: 'count',
		ties: ', value COLLATE NOCASE',
	},
};

// Years group: 'Name' is the numeric year with NULLs last (the existing
// convention) rather than the string-collated sentinel value.
const YEARS_SORTS = {
	name: { pre: 'year IS NULL, ', col: 'year' },
	count: { col: 'count', ties: ', year IS NULL, year' },
};

// ORDER BY fragment for a sort entry: the direction suffixes the primary
// column only; `pre` (NULL guard) and `ties` stay unsuffixed. Track
// fragments end in `, t.path` so the order is always deterministic. Lookup
// only — no caller string ever reaches the SQL.
const fragment = (entry, dir) =>
	`${entry.pre ?? ''}${entry.col}${dir === 'desc' ? ' DESC' : ''}${entry.ties ?? ''}`;

// Fragment for a caller sort spec, or null when absent/unknown — callers
// fall back to their built-in default order then.
function trackOrder(sort) {
	const entry = TRACK_SORTS[sort?.key];
	return entry ? `${fragment(entry, sort?.dir)}, t.path` : null;
}

// Grouping view key → tracks column. Years is handled separately (NULL
// sorting + the 'Unknown' sentinel).
const GROUP_COLUMNS = {
	artists: 'album_artist',
	albums: 'album',
	genres: 'genre',
};

// Empty genre tags group under this sentinel; tracksWhere maps it back.
const UNKNOWN = 'Unknown';

// `t.`-prefixed so the windowed mostPlayed query can join tracks against
// the plays table without ambiguous bare columns.
const TRACK_COLUMNS = `
	t.path,
	t.title,
	t.artist,
	t.album_artist AS albumArtist,
	t.album,
	t.genre,
	t.year,
	t.track,
	t.duration,
	t.has_art AS hasArt,
	t.play_count AS playCount,
	t.first_played AS firstPlayed,
	t.last_played AS lastPlayed,
	t.added_at AS addedAt,
	t.favourite AS favourite
`;

// Parse concurrency and upsert batch size for scans.
const SCAN_CONCURRENCY = 4;
const SCAN_BATCH = 50;
// Progress events per scan (files between emissions).
const SCAN_PROGRESS_STEP = 25;
// Entries/files between event-loop yields. The walk and stat passes are
// synchronous; without yielding they starve the UI render loop for the
// whole pass, freezing the screen on whatever was painted when the scan
// started (issues/031).
const SCAN_YIELD = 50;

export class Library extends EventEmitter {
	// `config` supplies libraryDirs for scan(); `dbPath` and `parse` are
	// injectable for tests.
	constructor({
		config = null,
		dbPath = LIBRARY_DB_FILE,
		parse = readMetadata,
	} = {}) {
		super();
		this.config = config;
		this.parse = parse;
		this.scanning = false;

		this.db = new Database(dbPath);
		this.db.pragma('journal_mode = WAL');
		this.db.pragma('synchronous = NORMAL');
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS tracks (
				path TEXT PRIMARY KEY,
				title TEXT NOT NULL DEFAULT '',
				artist TEXT NOT NULL DEFAULT '',
				album_artist TEXT NOT NULL DEFAULT '',
				album TEXT NOT NULL DEFAULT '',
				genre TEXT NOT NULL DEFAULT '',
				year INTEGER,
				track TEXT NOT NULL DEFAULT '',
				duration REAL NOT NULL DEFAULT 0,
				mtime_ms INTEGER NOT NULL DEFAULT 0,
				size INTEGER NOT NULL DEFAULT 0,
				has_art INTEGER NOT NULL DEFAULT 0,
				play_count INTEGER NOT NULL DEFAULT 0,
				first_played INTEGER,
				last_played INTEGER,
				added_at INTEGER NOT NULL DEFAULT 0,
				favourite INTEGER NOT NULL DEFAULT 0
			);
			CREATE TABLE IF NOT EXISTS plays (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				path TEXT NOT NULL,
				played_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_plays_path_time ON plays (path, played_at);
			CREATE INDEX IF NOT EXISTS idx_plays_time ON plays (played_at);
		`);

		// Schema bump (issues/045): databases created before the favourite
		// flag gain the column in place, keeping their play logs. The
		// CREATE TABLE above already covers fresh databases.
		if (
			!this.db
				.pragma('table_info(tracks)')
				.some((col) => col.name === 'favourite')
		) {
			this.db.exec(
				'ALTER TABLE tracks ADD COLUMN favourite INTEGER NOT NULL DEFAULT 0',
			);
		}

		this.stmts = {
			getTrack: this.db.prepare(
				'SELECT path, mtime_ms, size FROM tracks WHERE path = ?',
			),
			upsertTrack: this.db.prepare(`
				INSERT INTO tracks (
					path, title, artist, album_artist, album, genre, year, track,
					duration, mtime_ms, size, has_art, added_at
				) VALUES (
					@path, @title, @artist, @albumArtist, @album, @genre, @year, @track,
					@duration, @mtimeMs, @size, @hasArt, @addedAt
				)
				ON CONFLICT(path) DO UPDATE SET
					title = excluded.title,
					artist = excluded.artist,
					album_artist = excluded.album_artist,
					album = excluded.album,
					genre = excluded.genre,
					year = excluded.year,
					track = excluded.track,
					duration = excluded.duration,
					mtime_ms = excluded.mtime_ms,
					size = excluded.size,
					has_art = excluded.has_art
			`),
			// NOTE (issues/045): `favourite` is deliberately absent from the
			// upsert — a rescan must never reset the user's stars.
			ensureTrack: this.db.prepare(`
				INSERT OR IGNORE INTO tracks (path, title, added_at)
				VALUES (?, ?, ?)
			`),
			addPlay: this.db.prepare(
				'INSERT INTO plays (path, played_at) VALUES (?, ?)',
			),
			bumpPlay: this.db.prepare(`
				UPDATE tracks SET
					play_count = play_count + 1,
					first_played = COALESCE(first_played, ?),
					last_played = ?
				WHERE path = ?
			`),
			// Paths still on disk (JSON array) — everything else gets pruned.
			pruneMissing: this.db.prepare(
				'DELETE FROM tracks WHERE path NOT IN (SELECT value FROM json_each(?))',
			),
			// Indexed tracks under one scan root (settings dir list, issues/031).
			countForRoot: this.db.prepare(
				"SELECT COUNT(*) AS n FROM tracks WHERE path LIKE ? ESCAPE '\\'",
			),
			// Export labels for playlist files (issues/028), one path each.
			trackInfo: this.db.prepare(
				'SELECT path, title, artist, duration FROM tracks WHERE path = ?',
			),
			// Duration cache reads (issues/046): one batched query for the
			// playlist totals header. Only rows with a real duration come
			// back — a miss is an "unknown" track, never a guess.
			durationsByPaths: this.db.prepare(`
				SELECT path, duration FROM tracks
				WHERE duration > 0 AND path IN (SELECT value FROM json_each(?))
			`),
			// Duration cache writes (issues/046): fill only empty durations —
			// a learned value (as-played or ffmpeg header pass) must never
			// clobber what the scan parsed from the tags. Staleness is the
			// scan's job: an mtime/size change re-parses and overwrites.
			setDurationIfUnknown: this.db.prepare(
				'UPDATE tracks SET duration = ? WHERE path = ? AND duration = 0',
			),
			// Favourite flag (issues/045).
			getFavourite: this.db.prepare(
				'SELECT favourite FROM tracks WHERE path = ?',
			),
			setFavourite: this.db.prepare(
				'UPDATE tracks SET favourite = ? WHERE path = ?',
			),
			favouritePaths: this.db.prepare(
				'SELECT path FROM tracks WHERE favourite = 1',
			),
		};
	}

	get dirs() {
		return this.config?.get('libraryDirs') ?? [];
	}

	// True once at least one library directory is configured — the panel's
	// empty state branches on it.
	isConfigured() {
		return this.dirs.length > 0;
	}

	// --- Queries ---------------------------------------------------------------

	// [{ value, count }] for a grouping view. NULL years group under the
	// 'Unknown' sentinel; tracksWhere maps it back to IS NULL. `sort` is a
	// { key, dir } spec looked up in the allowlists (issues/033).
	groupBy(key, sort = {}) {
		const sorts = key === 'years' ? YEARS_SORTS : GROUP_SORTS;
		const order = fragment(sorts[sort.key] ?? sorts.name, sort.dir);
		if (key === 'years') {
			return this.db
				.prepare(
					`SELECT year AS value, COUNT(*) AS count
					 FROM tracks GROUP BY year
					 ORDER BY ${order}`,
				)
				.all()
				.map((row) => ({
					value: row.value === null ? UNKNOWN : row.value,
					count: row.count,
				}));
		}
		const column = GROUP_COLUMNS[key];
		if (!column) return [];
		return this.db
			.prepare(
				`SELECT COALESCE(NULLIF(${column}, ''), '${UNKNOWN}') AS value,
					COUNT(*) AS count
				 FROM tracks GROUP BY value
				 ORDER BY ${order}`,
			)
			.all();
	}

	// Tracks for a drilled-in group. Sentinels round-trip from groupBy().
	tracksWhere(key, value, sort) {
		let where;
		const params = [];
		if (key === 'years') {
			if (value === UNKNOWN) {
				where = 'year IS NULL';
			} else {
				where = 'year = ?';
				params.push(value);
			}
		} else if (key === 'genres' && value === UNKNOWN) {
			where = "(genre IS NULL OR genre = '')";
		} else {
			const column = GROUP_COLUMNS[key];
			if (!column) return [];
			where = `COALESCE(NULLIF(${column}, ''), '${UNKNOWN}') = ?`;
			params.push(value);
		}
		return this.#tracks(`WHERE ${where}`, params, trackOrder(sort));
	}

	search(query, sort) {
		const like = `%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
		return this.#tracks(
			`WHERE title LIKE ? ESCAPE '\\'
			  OR artist LIKE ? ESCAPE '\\'
			  OR album LIKE ? ESCAPE '\\'`,
			[like, like, like],
			trackOrder(sort),
		);
	}

	mostPlayed(window = 'all', sort) {
		// 'all' (and any unknown key) reads the denormalised counter; the
		// time windows (issues/032) aggregate the plays log — plays for
		// pruned files drop out of the inner join. A sort spec (issues/033)
		// overrides the play-count order in both shapes.
		const now = Date.now();
		const cutoff =
			window === 'year'
				? new Date(new Date(now).getFullYear(), 0, 1).getTime()
				: window === '30d'
					? now - 30 * 86400000
					: window === '7d'
						? now - 7 * 86400000
						: null;
		if (cutoff === null) {
			return this.#tracks(
				'WHERE t.play_count > 0',
				[],
				trackOrder(sort) ?? 't.play_count DESC, t.last_played DESC',
				200,
			);
		}
		const order = trackOrder(sort) ?? 'windowPlays DESC, MAX(p.played_at) DESC';
		return this.db
			.prepare(`
				SELECT ${TRACK_COLUMNS}, COUNT(*) AS windowPlays
				FROM plays p
				JOIN tracks t ON t.path = p.path
				WHERE p.played_at >= ?
				GROUP BY t.path
				ORDER BY ${order}
				LIMIT 200
			`)
			.all(cutoff);
	}

	recentlyAdded(limit = 100, sort) {
		return this.#tracks(
			'',
			[],
			trackOrder(sort) ?? 'added_at DESC, path',
			limit,
		);
	}

	recentlyPlayed(limit = 100, sort) {
		return this.#tracks(
			'WHERE last_played IS NOT NULL',
			[],
			trackOrder(sort) ?? 'last_played DESC',
			limit,
		);
	}

	favourites(sort) {
		return this.#tracks('WHERE t.favourite = 1', [], trackOrder(sort));
	}

	#tracks(where, params = [], order, limit) {
		const parts = [`SELECT ${TRACK_COLUMNS} FROM tracks t`];
		if (where) parts.push(where);
		parts.push(
			`ORDER BY ${order ?? `album COLLATE NOCASE, CAST(track AS INTEGER), title COLLATE NOCASE`}`,
		);
		let sql = parts.join('\n');
		if (limit !== undefined) sql += `\nLIMIT ?`;
		return this.db
			.prepare(sql)
			.all(...params, ...(limit !== undefined ? [limit] : []));
	}

	// --- Play log ----------------------------------------------------------------

	// Count a play on track start. Files never scanned still count: a
	// minimal row (filename as title) is created so the counters stick.
	recordPlay(trackPath, when = Date.now()) {
		this.db.transaction(() => {
			this.stmts.ensureTrack.run(trackPath, path.basename(trackPath), when);
			this.stmts.addPlay.run(trackPath, when);
			this.stmts.bumpPlay.run(when, when, trackPath);
		})();
		this.emit('updated');
	}

	// --- Favourites ---------------------------------------------------------------

	// Flip the star flag (issues/045) and return the new state (true =
	// starred) for toasts. Files never scanned are indexed first (filename
	// bootstrap, like recordPlay) so the flag is never silently lost; a
	// rescan upsert does not touch the column.
	toggleFavourite(trackPath) {
		const starred = this.db.transaction(() => {
			this.stmts.ensureTrack.run(
				trackPath,
				path.basename(trackPath),
				Date.now(),
			);
			const next = this.stmts.getFavourite.get(trackPath)?.favourite ? 0 : 1;
			this.stmts.setFavourite.run(next, trackPath);
			return next === 1;
		})();
		this.emit('updated');
		return starred;
	}

	// Paths of every starred track — the browser/playlist panels mark
	// rows from this set without touching per-row queries.
	favouritePaths() {
		return this.stmts.favouritePaths.all().map((row) => row.path);
	}

	// --- Duration cache (issues/046) ----------------------------------------------

	// path → seconds for every known path with a real duration. One
	// prepared statement over the whole path set — the playlist totals
	// header recomputes per render and per-path gets would add up.
	durationsByPaths(paths) {
		const byPath = new Map();
		for (const row of this.stmts.durationsByPaths.all(JSON.stringify(paths))) {
			byPath.set(row.path, row.duration);
		}
		return byPath;
	}

	// Remember durations learned outside the scan (as-played, issues/046
	// ffmpeg header pass). Unscanned files get the filename bootstrap row
	// first (recordPlay precedent) so the value is never lost; known
	// durations are left alone (see setDurationIfUnknown). One transaction
	// and one 'updated' per batch — the background pass can drain a
	// hundred queue entries without churning the UI.
	learnDurations(entries) {
		let changed = 0;
		this.db.transaction(() => {
			for (const { path: trackPath, seconds } of entries) {
				if (!(seconds > 0)) continue;
				this.stmts.ensureTrack.run(
					trackPath,
					path.basename(trackPath),
					Date.now(),
				);
				changed += this.stmts.setDurationIfUnknown.run(
					seconds,
					trackPath,
				).changes;
			}
		})();
		if (changed > 0) this.emit('updated');
		return changed;
	}

	// --- Scanning ------------------------------------------------------------------

	// Incremental scan of the given roots (default: configured libraryDirs).
	// Files whose mtime + size match the index are not re-parsed; vanished
	// files are pruned. Emits scanProgress(done, total), scanDone and
	// updated. Concurrent scans collapse into the running one.
	async scan(dirs = this.dirs) {
		if (this.scanning) return;
		this.scanning = true;
		try {
			const files = [];
			for (const dir of dirs) {
				await this.#walk(dir, files);
			}

			// Stat pass: keep unchanged files, queue the rest for parsing.
			const seen = new Set();
			const changed = [];
			let checked = 0;
			for (const filePath of files) {
				if (++checked % SCAN_YIELD === 0) await nextTask();
				let stat;
				try {
					stat = fs.statSync(filePath);
				} catch {
					continue;
				}
				seen.add(filePath);
				const mtimeMs = Math.floor(stat.mtimeMs);
				const row = this.stmts.getTrack.get(filePath);
				if (row && row.mtime_ms === mtimeMs && row.size === stat.size) {
					continue;
				}
				changed.push({ path: filePath, mtimeMs, size: stat.size });
			}

			const total = files.length;
			this.emit('scanProgress', 0, total);

			// Parse pass: bounded concurrency, batched write transactions.
			const upsertTx = this.db.transaction((rows) => {
				for (const row of rows) this.stmts.upsertTrack.run(row);
			});
			const now = Date.now();
			let batch = [];
			let done = 0;
			let failed = 0;
			let next = 0;
			const worker = async () => {
				while (next < changed.length) {
					if (!this.db.open) return; // closed mid-scan (quit) — stop quietly
					const file = changed[next++];
					// A throwing parse must not reject Promise.all mid-scan; index
					// the file with filename-bootstrapped tags and count it.
					let meta;
					try {
						meta = await this.parse(file.path);
					} catch (error) {
						DBG(`scan parse error: ${file.path}: ${error?.message ?? error}`);
						meta = fallbackMetadata(file.path);
						failed++;
					}
					batch.push({
						path: file.path,
						title: meta.title,
						artist: meta.artist,
						albumArtist: meta.albumArtist,
						album: meta.album,
						genre: meta.genre,
						year: Number(meta.year) || null,
						track: meta.trackNumber,
						duration: meta.duration,
						mtimeMs: file.mtimeMs,
						size: file.size,
						hasArt:
							Array.isArray(meta.images) && meta.images.length > 0 ? 1 : 0,
						addedAt: now,
					});
					if (batch.length >= SCAN_BATCH) {
						upsertTx(batch);
						batch = [];
					}
					done++;
					if (done % SCAN_PROGRESS_STEP === 0 || done === changed.length) {
						this.emit('scanProgress', done, total);
					}
				}
			};
			await Promise.all(
				Array.from(
					{ length: Math.min(SCAN_CONCURRENCY, changed.length) },
					worker,
				),
			);
			if (batch.length > 0) upsertTx(batch);

			// Prune rows for files no longer under any root (full scans only —
			// v1 always scans every configured dir). Single DELETE — atomic.
			this.stmts.pruneMissing.run(JSON.stringify([...seen]));

			this.emit('scanDone', { total, indexed: this.count(), failed });
			this.emit('updated');
		} finally {
			this.scanning = false;
		}
	}

	async #walk(dir, out) {
		let entries;
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return; // unreadable/missing root — skip, don't fail the scan
		}
		let walked = 0;
		for (const entry of entries) {
			const fullPath = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				await this.#walk(fullPath, out);
			} else if (entry.isFile() && isAudioFile(entry.name)) {
				out.push(fullPath);
			}
			if (++walked % SCAN_YIELD === 0) await nextTask();
		}
	}

	count() {
		return this.db.prepare('SELECT COUNT(*) AS n FROM tracks').get().n;
	}

	// Metadata for playlist export labels (issues/028): one row per known
	// path, nothing for unscanned files — the caller falls back to the
	// filename bootstrap. Path is the primary key, so per-path gets are
	// index lookups; hundreds of entries stay sub-millisecond.
	trackInfoByPaths(paths) {
		const byPath = new Map();
		for (const trackPath of paths) {
			const row = this.stmts.trackInfo.get(trackPath);
			if (row) byPath.set(row.path, row);
		}
		return byPath;
	}

	// Indexed tracks under a scan root. Prefix includes a trailing separator
	// (unless the root already ends with one, e.g. '/') so '/music' does not
	// count tracks indexed under '/music2'; LIKE metacharacters in the path
	// are escaped against the ESCAPE '\' clause.
	countForRoot(dir) {
		const escaped = dir.replace(/[\\%_]/g, (char) => `\\${char}`);
		const prefix = dir.endsWith(path.sep) ? escaped : `${escaped}${path.sep}`;
		return this.stmts.countForRoot.get(`${prefix}%`).n;
	}

	close() {
		if (this.db.open) this.db.close();
	}
}
