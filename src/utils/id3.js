import fs from 'node:fs';

import * as id3 from 'id3js';

export async function readMetadata(filePath) {
	try {
		// Check if the file exists and is accessible
		await fs.promises.access(filePath, fs.constants.R_OK);

		// Read ID3 tags
		const tags = await id3.fromPath(filePath);

		return {
			title: tags.title || 'Unknown Title',
			artist: tags.artist || 'Unknown Artist',
			album: tags.album || 'Unknown Album',
			year: tags.year || '',
			trackNumber: tags.trackNumber || '',
			genre: tags.genre || '',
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
