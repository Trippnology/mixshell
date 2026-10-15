import { CHARSETS } from '../constants.js';

// Quantize color channels to multiples of this to cut distinct colors.
const COLOR_STEP = 32;

function quantize(value) {
	return Math.min(255, Math.round(value / COLOR_STEP) * COLOR_STEP);
}

// ID3 picture mime strings vary by writer (`jpg`, empty, wrong); fall back
// to a signature check over the raw bytes.
export function sniffImageMime(bytes) {
	const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	if (
		b.length >= 4 &&
		b[0] === 0x89 &&
		b[1] === 0x50 &&
		b[2] === 0x4e &&
		b[3] === 0x47
	) {
		return 'image/png';
	}
	if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
		return 'image/jpeg';
	}
	if (b.length >= 3 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) {
		return 'image/gif';
	}
	if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d) {
		return 'image/bmp';
	}
	return 'application/octet-stream';
}

// Aspect in cell space: an image at w:h px laid out on cells whose height
// is `ratio` × their width is w : h/ratio in cells. There is no universal
// ratio — the classic 8×16 cell gives 2, JetBrains Mono's natural line box
// gives ~2.2, and terminal line spacing pushes it further — so the ratio
// comes from the engine's `measureCell()` (see the controller; 2 is the
// fallback for a terminal that never answers the cell-size query).
export function cellAspect(width, height, ratio = 2) {
	return { width: width, height: height / ratio };
}

// Map one-pixel-per-cell RGBA pixels (the caller drew the bitmap into a
// cols x rows 2d canvas — drawImage averages what each pixel covers) to
// charset cells. Returns rows of {ch, color} cells — color is a CSS rgb()
// string or null for transparent space.
export function sampleCells(imageData, charset = 'complex') {
	const chars = CHARSETS[charset] || CHARSETS.complex;
	const { width, height, data } = imageData;
	const grid = [];

	for (let y = 0; y < height; y++) {
		const row = [];
		for (let x = 0; x < width; x++) {
			const i = (y * width + x) * 4;
			if (data[i + 3] < 128) {
				row.push({ ch: ' ', color: null });
				continue;
			}
			const r = data[i];
			const g = data[i + 1];
			const b = data[i + 2];
			const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
			row.push({
				ch: chars[Math.round(lum * (chars.length - 1))],
				color: `rgb(${quantize(r)},${quantize(g)},${quantize(b)})`,
			});
		}
		grid.push(row);
	}

	return grid;
}
