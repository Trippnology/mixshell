import fs from 'node:fs';
import path from 'node:path';
import { DBG } from './debug.js';

// Folder-art fallback (display only): when a track carries no embedded
// picture, the art pane can use the album art file sitting next to the
// audio files (Kodi/foobar2000 convention). Lookup is one readdir pass,
// case-insensitive on the whole filename, priority = array order (cover
// before folder, jpg > jpeg > png). Results are cached per directory for
// the session — a miss is cached too, so a dir without art costs exactly
// one readdir.

const NAMES = [
	'cover.jpg',
	'cover.jpeg',
	'cover.png',
	'folder.jpg',
	'folder.jpeg',
	'folder.png',
];

const cache = new Map(); // dir → { data: Buffer } | null

export async function findFolderArt(dir) {
	if (cache.has(dir)) return cache.get(dir);
	let result = null;
	try {
		const entries = await fs.promises.readdir(dir, { withFileTypes: true });
		let best = null;
		for (const entry of entries) {
			if (!entry.isFile()) continue;
			const order = NAMES.indexOf(entry.name.toLowerCase());
			if (order !== -1 && (best === null || order < best.order)) {
				best = { order, name: entry.name };
			}
		}
		if (best) {
			const data = await fs.promises.readFile(path.join(dir, best.name));
			result = { data };
		}
	} catch (error) {
		DBG(`folder art: ${dir}: ${error?.message ?? error}`);
	}
	cache.set(dir, result);
	return result;
}
