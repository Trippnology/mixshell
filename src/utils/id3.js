import fs from 'node:fs';
import path from 'node:path';
import { parseFile } from 'music-metadata';
import { DBG } from './debug.js';

// "03. Jstar - (Still) Passin' Me By.aiff" → track 03, artist Jstar, title "(Still) Passin' Me By".
function bootstrapFromFilename(filePath) {
	const stem = path
		.basename(filePath)
		.replace(/\.[^.]*$/, '')
		.trim();
	let rest = stem;
	let trackNumber = '';
	// Requires a separator after leading digits so plain "99 Luftballons"
	// keeps its number in the title.
	const num = stem.match(/^(\d{1,3})\s*[.)-]\s*(.+)$/);
	if (num) {
		trackNumber = num[1];
		rest = num[2];
	}
	const dash = rest.match(/^(.+?)\s+[-–—]\s+(.+)$/);
	const artist = dash ? dash[1] : 'Unknown Artist';
	const title = dash ? dash[2] : rest;
	return { title, artist, trackNumber };
}

export function fallbackMetadata(filePath) {
	const boot = bootstrapFromFilename(filePath);
	return {
		title: boot.title || 'Unknown Title',
		artist: boot.artist,
		// Compilations group under the album artist; see readMetadata.
		albumArtist: boot.artist,
		album: 'Unknown Album',
		year: '',
		trackNumber: boot.trackNumber,
		genre: '',
		duration: 0,
		images: null,
	};
}

export async function readMetadata(filePath) {
	try {
		// Check if the file exists and is accessible
		await fs.promises.access(filePath, fs.constants.R_OK);

		const metadata = await parseFile(filePath);
		const common = metadata.common;
		const format = metadata.format;

		// Extract track number - supports both simple and object formats
		let trackNumber = '';
		if (common.track) {
			if (typeof common.track === 'object') {
				trackNumber = `${common.track.no || ''}${common.track.of ? `/${common.track.of}` : ''}`;
			} else {
				trackNumber = common.track.toString();
			}
		}

		// Clean up track number: remove extra whitespace
		trackNumber = trackNumber.replace(/\s+/g, ' ').trim();

		return {
			title: common.title || 'Unknown Title',
			artist: common.artist || 'Unknown Artist',
			// Compilations group under the album artist; fall back to track
			// artist so a missing tag doesn't fragment albums.
			albumArtist: common.albumartist || common.artist || 'Unknown Artist',
			album: common.album || 'Unknown Album',
			year: common.year || '',
			trackNumber: trackNumber || '',
			genre: Array.isArray(common.genre)
				? common.genre.join(', ')
				: common.genre || '',
			duration: format.duration || 0, // Accurate duration from audio headers!
			images: common.picture || null, // Keep music-metadata native format
		};
	} catch (error) {
		DBG(`metadata error: ${filePath}: ${error?.message ?? error}`);
		return fallbackMetadata(filePath);
	}
}
