import assert from 'node:assert';
import { Jimp } from 'jimp';
import {
	convertToRuns,
	disposeArtWorker,
	imgToAscii,
} from '../src/utils/img2ascii.js';

async function solidPng(width, height, color) {
	const img = new Jimp({ width, height, color });
	return img.getBuffer('image/png');
}

describe('img2ascii', () => {
	after(() => disposeArtWorker());

	describe('convertToRuns', () => {
		it('returns art sized to the requested columns', async () => {
			const png = await solidPng(64, 64, 0xff0000ff);
			const art = await convertToRuns(png, { width: 8, height: 4 });
			assert.strictEqual(art.width, 8);
			assert.strictEqual(art.height, 4);
			assert.strictEqual(art.rows.length, 4);
			for (const runs of art.rows) {
				const text = runs.map((run) => run.text).join('');
				assert.strictEqual(text.length, 8);
			}
		});

		it('coalesces adjacent same-color cells into single runs', async () => {
			const png = await solidPng(64, 64, 0xff0000ff);
			const art = await convertToRuns(png, { width: 8, height: 4 });
			for (const runs of art.rows) {
				assert.strictEqual(runs.length, 1);
				assert.strictEqual(runs[0].text.length, 8);
				assert.match(runs[0].color, /^\d+,0,0$/);
			}
		});

		it('renders transparent pixels as uncolored space runs', async () => {
			const img = new Jimp({ width: 64, height: 64, color: 0x00000000 });
			const png = await img.getBuffer('image/png');
			const art = await convertToRuns(png, { width: 6, height: 3 });
			for (const runs of art.rows) {
				assert.strictEqual(runs.length, 1);
				assert.strictEqual(runs[0].text, '      ');
				assert.strictEqual(runs[0].color, null);
			}
		});

		it('rejects invalid image data', async () => {
			await assert.rejects(convertToRuns(Buffer.from([1, 2, 3]), {}));
		});
	});

	describe('imgToAscii worker', () => {
		it('converts via the worker and matches inline output', (done) => {
			(async () => {
				const png = await solidPng(48, 48, 0x00ff00ff);
				const expected = await convertToRuns(png, { width: 8, height: 3 });
				imgToAscii(png, { size: { width: 8, height: 3 } }, (err, art) => {
					assert.ifError(err);
					assert.deepStrictEqual(art, expected);
					done();
				});
			})().catch(done);
		});

		it('reports per-request errors without killing the worker', (done) => {
			let callsLeft = 2;
			const maybeDone = () => {
				if (--callsLeft === 0) done();
			};
			imgToAscii(Buffer.from('not an image'), { size: { width: 4 } }, (err) => {
				assert.ok(err instanceof Error);
				maybeDone();
			});
			solidPng(16, 16, 0x0000ffff).then((png) => {
				imgToAscii(png, { size: { width: 4, height: 2 } }, (err, art) => {
					assert.ifError(err);
					assert.ok(art.width > 0);
					maybeDone();
				});
			});
		});
	});
});
