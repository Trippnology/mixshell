import fs from 'node:fs';
import { parseFile } from 'music-metadata';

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
		console.error(`Error reading metadata for ${filePath}:`, error);
		return {
			title: 'Unknown Title',
			artist: 'Unknown Artist',
			albumArtist: 'Unknown Artist',
			album: 'Unknown Album',
			year: '',
			trackNumber: '',
			genre: '',
			duration: 0,
			images: null,
		};
	}
}
