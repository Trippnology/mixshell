import fs from 'node:fs';

// This module may be a better option: https://www.npmjs.com/package/music-metadata
import * as id3 from 'id3js';

export async function readMetadata(filePath) {
	try {
		// Check if the file exists and is accessible
		await fs.promises.access(filePath, fs.constants.R_OK);

		// Read ID3 tags
		const tags = await id3.fromPath(filePath);

		return {
			title: tags.title.replaceAll('\u0000', '') || 'Unknown Title',
			artist: tags.artist.replaceAll('\u0000', '') || 'Unknown Artist',
			album: tags.album.replaceAll('\u0000', '') || 'Unknown Album',
			year: tags.year || '',
			trackNumber: tags.trackNumber || '',
			genre: tags.genre.replaceAll('\u0000', '') || '',
			images: tags.images || null,
		};
	} catch (error) {
		console.error(`Error reading metadata for ${filePath}:`, error);
		return {
			title: 'Unknown Title',
			artist: 'Unknown Artist',
			album: 'Unknown Album',
			year: '',
			trackNumber: '',
			genre: '',
			image: null,
		};
	}
}
