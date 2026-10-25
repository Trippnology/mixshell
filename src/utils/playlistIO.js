// Playlist container I/O (issues/028): EXM3U and PLS v2 on both sides.
// Parsers emit raw entries ({path, ...}); callers funnel them through
// filterLoadable() so missing files and non-audio entries degrade to a
// skip count instead of a hard failure. `baseDir` (required) is the
// directory of the playlist file itself — relative entries resolve
// against it.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { extensionOf, isAudioFile } from '../constants.js';

// Entry-point resolution shared by both parsers: `file://` URLs convert,
// absolute paths pass through, anything else lands relative to the
// playlist's own directory.
function resolveEntry(rawPath, baseDir) {
	let candidate = rawPath.trim();
	if (candidate.startsWith('file://')) {
		try {
			candidate = fileURLToPath(candidate);
		} catch {
			return null;
		}
	}
	if (path.isAbsolute(candidate)) return candidate;
	return path.resolve(baseDir, candidate);
}

export function parseM3u(text, { baseDir }) {
	const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
	const entries = [];
	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith('#')) continue;
		const resolved = resolveEntry(trimmed, baseDir);
		if (resolved) entries.push({ path: resolved });
	}
	return entries;
}

// PLS is INI-flavoured: File1=/Title1=/Length1= under [playlist]. Keys are
// matched case-insensitively (writers vary), NumberOfEntries is advisory
// (missing/lying tolerated), gaps in numbering are fine — order follows
// the numeric suffix.
export function parsePls(text, { baseDir }) {
	const files = new Map();
	const titles = new Map();
	const lengths = new Map();

	for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith('[') || trimmed.startsWith(';')) {
			continue;
		}
		const eq = trimmed.indexOf('=');
		if (eq === -1) continue;
		const key = trimmed.slice(0, eq).trim();
		const value = trimmed.slice(eq + 1).trim();
		const match = key.match(/^(file|title|length)(\d+)$/i);
		if (!match) continue;
		const kind = match[1].toLowerCase();
		const index = Number(match[2]);
		if (kind === 'file') files.set(index, value);
		else if (kind === 'title') titles.set(index, value);
		else lengths.set(index, Number(value));
	}

	const entries = [];
	for (const index of [...files.keys()].sort((a, b) => a - b)) {
		const resolved = files.get(index)
			? resolveEntry(files.get(index), baseDir)
			: null;
		if (!resolved) continue;
		entries.push({
			path: resolved,
			title: titles.get(index) || '',
			duration: Number.isFinite(lengths.get(index)) ? lengths.get(index) : -1,
		});
	}
	return entries;
}

// External label for a track: the library index when scanned, filename
// bootstrap otherwise (sync, no I/O — issues/028).
function trackLabel(track, lookup) {
	const row = lookup?.get(track.path);
	if (row) {
		const artist =
			row.artist && row.artist !== 'Unknown Artist' ? row.artist : '';
		if (artist && row.title) return `${artist} - ${row.title}`;
		if (row.title) return row.title;
	}
	if (track.name) return track.name;
	return path.basename(track.path);
}

function trackDuration(track, lookup) {
	const row = lookup?.get(track.path);
	const duration = row?.duration ?? -1;
	return Number.isFinite(duration) && duration > 0 ? Math.round(duration) : -1;
}

// Relative when the track lives under baseDir (portable), absolute
// otherwise. The '..' guard keeps escapes out; cross-drive on Windows
// yields an absolute from path.relative, which also passes through.
function storedPath(trackPath, baseDir) {
	if (!baseDir) return trackPath;
	const relative = path.relative(baseDir, trackPath);
	if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
		return trackPath;
	}
	return relative;
}

export function serializeM3u(tracks, { baseDir, lookup } = {}) {
	const lines = ['#EXTM3U'];
	for (const track of tracks) {
		lines.push(
			`#EXTINF:${trackDuration(track, lookup)},${trackLabel(track, lookup)}`,
		);
		lines.push(storedPath(track.path, baseDir));
	}
	return `${lines.join('\n')}\n`;
}

export function serializePls(tracks, { baseDir, lookup } = {}) {
	const lines = ['[playlist]'];
	tracks.forEach((track, index) => {
		const n = index + 1;
		lines.push(`File${n}=${storedPath(track.path, baseDir)}`);
		lines.push(`Title${n}=${trackLabel(track, lookup)}`);
		lines.push(`Length${n}=${trackDuration(track, lookup)}`);
	});
	lines.push(`NumberOfEntries=${tracks.length}`);
	lines.push('Version=2');
	return `${lines.join('\n')}\n`;
}

// One reader for the picker and -p: sniff by extension, return raw
// entries. Unknown extensions throw; missing files surface in
// filterLoadable, not here.
export function readPlaylistFile(filePath) {
	const ext = extensionOf(filePath);
	if (ext === 'm3u' || ext === 'm3u8') {
		return parseM3u(readFileSync(filePath, 'utf8'), {
			baseDir: path.dirname(filePath),
		});
	}
	if (ext === 'pls') {
		return parsePls(readFileSync(filePath, 'utf8'), {
			baseDir: path.dirname(filePath),
		});
	}
	if (ext === 'json') {
		const data = JSON.parse(readFileSync(filePath, 'utf8'));
		return (Array.isArray(data.tracks) ? data.tracks : [])
			.filter((track) => track && typeof track.path === 'string')
			.map((track) => ({ path: track.path }));
	}
	throw new Error(`Unsupported playlist format: .${ext}`);
}

// Drop entries that are gone or not decodeable audio; count the rejects.
// Loading is "open, not merge" and never hard-fails on a dead line.
export function filterLoadable(entries) {
	const tracks = [];
	let skipped = 0;
	for (const entry of entries) {
		if (existsSync(entry.path) && isAudioFile(entry.path)) {
			tracks.push({ path: entry.path, name: path.basename(entry.path) });
		} else {
			skipped++;
		}
	}
	return { tracks, skipped };
}
