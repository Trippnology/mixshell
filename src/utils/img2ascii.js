import { Jimp } from "jimp";

// Luminance ramp, dark to bright. Block characters (░▒▓█) measure one cell
// on most Latin-configured terminals; if a font reports them ambiguous-wide
// the art's column alignment will skew.
const CHARSET = ` .,:;-_'"^=·+*/\\|i1tfLCG08@░▒▓█#$`;

// Terminal cells are roughly twice as tall as they are wide, so sample two
// pixel rows per character row to keep the art's aspect ratio correct.
const PIXELS_PER_ROW = 2;

// Quantize color channels to multiples of this to cut distinct runs.
const COLOR_STEP = 32;

function quantize(value) {
	return Math.min(255, Math.round(value / COLOR_STEP) * COLOR_STEP);
}

export function imgToAscii(data, options, callback) {
	const charset = CHARSET;
	const maxCols = options?.size?.width || 36;
	const maxRows = options?.size?.height || 12;

	Jimp.read(data)
		.then((img) => {
			const scale = Math.min(
				maxCols / img.width,
				(maxRows * PIXELS_PER_ROW) / img.height,
			);
			const cols = Math.max(1, Math.round(img.width * scale));
			const sampleHeight = Math.max(
				PIXELS_PER_ROW,
				Math.round(img.height * scale),
			);
			img.resize({ w: cols, h: sampleHeight });

			const { width, height, data: buf } = img.bitmap;
			const rows = [];

			for (let y = 0; y < height; y += PIXELS_PER_ROW) {
				const runs = [];
				let run = null;

				for (let x = 0; x < width; x++) {
					let r = 0;
					let g = 0;
					let b = 0;
					let a = 0;
					let n = 0;
					for (let dy = 0; dy < PIXELS_PER_ROW && y + dy < height; dy++) {
						const i = ((y + dy) * width + x) * 4;
						r += buf[i];
						g += buf[i + 1];
						b += buf[i + 2];
						a += buf[i + 3];
						n++;
					}
					r /= n;
					g /= n;
					b /= n;
					a /= n;

					let ch;
					let color = null;
					if (a < 128) {
						ch = " ";
					} else {
						const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
						ch = charset[Math.round(lum * (charset.length - 1))];
						color = `${quantize(r)},${quantize(g)},${quantize(b)}`;
					}

					if (run && run.color === color) {
						run.text += ch;
					} else {
						run = { text: ch, color };
						runs.push(run);
					}
				}
				rows.push(runs);
			}

			callback(null, { width: cols, height: rows.length, rows });
		})
		.catch((err) => callback(err));
}
