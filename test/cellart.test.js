import assert from 'node:assert';

import {
	cellAspect,
	readCellRatio,
	sampleCells,
	sniffImageMime,
} from '../src/utils/cellart.js';

function solidImageData(width, height, [r, g, b, a]) {
	const data = new Uint8ClampedArray(width * height * 4);
	for (let i = 0; i < data.length; i += 4) {
		data[i] = r;
		data[i + 1] = g;
		data[i + 2] = b;
		data[i + 3] = a;
	}
	return { width, height, data };
}

describe('cellart', () => {
	describe('sniffImageMime', () => {
		it('detects PNG, JPEG, GIF and BMP signatures', () => {
			assert.strictEqual(
				sniffImageMime(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])),
				'image/png',
			);
			assert.strictEqual(
				sniffImageMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])),
				'image/jpeg',
			);
			assert.strictEqual(
				sniffImageMime(new Uint8Array([0x47, 0x49, 0x46, 0x38])),
				'image/gif',
			);
			assert.strictEqual(
				sniffImageMime(new Uint8Array([0x42, 0x4d, 0x00, 0x00])),
				'image/bmp',
			);
		});

		it('falls back to application/octet-stream', () => {
			assert.strictEqual(
				sniffImageMime(new Uint8Array([1, 2, 3])),
				'application/octet-stream',
			);
			assert.strictEqual(
				sniffImageMime(new Uint8Array(0)),
				'application/octet-stream',
			);
		});
	});

	describe('cellAspect', () => {
		it('divides the height by the measured cell ratio (default 2)', () => {
			assert.deepStrictEqual(cellAspect(600, 600), {
				width: 600,
				height: 300,
			});
			assert.deepStrictEqual(cellAspect(400, 100), {
				width: 400,
				height: 50,
			});
		});

		it('accepts a measured ratio', () => {
			assert.deepStrictEqual(cellAspect(600, 600, 2.273), {
				width: 600,
				height: 600 / 2.273,
			});
		});
	});

	describe('readCellRatio', () => {
		// The engine lays the probe out at round(px ÷ cell) cells; dividing
		// the natural size back through the box recovers the cell aspect.
		const probe = {
			getBoundingClientRect: () => ({ width: 58, height: 8 }),
		};

		it('recovers the cell aspect from the probe box', () => {
			// round(640/11)=58 × round(200/25)=8 → cells 11×25.
			assert.strictEqual(readCellRatio(probe), 200 / 8 / (640 / 58));
		});

		it('falls back to 2 for a not-yet-laid-out probe', () => {
			assert.strictEqual(readCellRatio(null), 2);
			assert.strictEqual(
				readCellRatio({
					getBoundingClientRect: () => ({ width: 0, height: 0 }),
				}),
				2,
			);
		});

		it('clamps nonsense boxes into a sane range', () => {
			const flat = { getBoundingClientRect: () => ({ width: 640, height: 1 }) };
			assert.strictEqual(readCellRatio(flat), 5);
			const tall = { getBoundingClientRect: () => ({ width: 1, height: 640 }) };
			assert.strictEqual(readCellRatio(tall), 1.2);
		});
	});

	describe('sampleCells', () => {
		it('maps one pixel to one cell, bright to the last charset character', () => {
			const cells = sampleCells(
				solidImageData(2, 1, [255, 255, 255, 255]),
				'basic',
			);
			assert.strictEqual(cells.length, 1);
			assert.strictEqual(cells[0].length, 2);
			assert.strictEqual(cells[0][0].ch, '@');
			assert.strictEqual(cells[0][0].color, 'rgb(255,255,255)');
		});

		it('selects characters along the luminance ramp', () => {
			const chars = ' .:-=+*#%@';
			const cells = sampleCells(
				solidImageData(1, 1, [64, 64, 64, 255]),
				'basic',
			);
			const lum = 64 / 255;
			assert.strictEqual(
				cells[0][0].ch,
				chars[Math.round(lum * (chars.length - 1))],
			);
		});

		it('renders transparent pixels as uncolored space', () => {
			const cells = sampleCells(solidImageData(2, 2, [0, 0, 0, 0]), 'basic');
			for (const row of cells) {
				for (const cell of row) {
					assert.strictEqual(cell.ch, ' ');
					assert.strictEqual(cell.color, null);
				}
			}
		});

		it('falls back to the complex charset for unknown names', () => {
			const cells = sampleCells(
				solidImageData(1, 1, [255, 255, 255, 255]),
				'nope',
			);
			assert.strictEqual(cells[0][0].ch, '█');
		});
	});
});
