// Pure math of the idle letter-field splash (issues/049): the per-cell
// sin hash, the energy → colour-style ladder and letter-cycle flip with
// the centre word's resistance, and the mouse effects (expanding ripple
// rings, pointer halo) with their elliptical aspect weighting.
import assert from 'node:assert';
import {
	flipSteps,
	haloEnergy,
	hash01,
	rippleEnergy,
	SPLASH_LETTERS,
	SPLASH_WORD,
	styleFor,
} from '../src/ui/splash.js';

describe('splash field math', () => {
	describe('hash01', () => {
		it('is deterministic per cell index', () => {
			for (const i of [0, 1, 2, 17, 1000]) {
				assert.strictEqual(hash01(i), hash01(i));
			}
		});
		it('stays in [0, 1) across the grid', () => {
			for (let i = 0; i < 5000; i++) {
				const v = hash01(i);
				assert.ok(v >= 0 && v < 1, `hash01(${i}) = ${v}`);
			}
		});
		it('spreads cells across the letter cycle', () => {
			const seen = new Set(
				Array.from({ length: 200 }, (_, i) =>
					Math.floor(hash01(i) * SPLASH_LETTERS.length),
				),
			);
			assert.deepStrictEqual(
				[...seen].sort((x, y) => x - y),
				Array.from(SPLASH_LETTERS, (_, i) => i),
			);
		});
	});

	describe('styleFor', () => {
		it('climbs faint → ink → accent → inverted with energy', () => {
			assert.strictEqual(styleFor(0, false), 0);
			assert.strictEqual(styleFor(0.12, false), 0);
			assert.strictEqual(styleFor(0.13, false), 1);
			assert.strictEqual(styleFor(0.36, false), 1);
			assert.strictEqual(styleFor(0.37, false), 2);
			assert.strictEqual(styleFor(0.66, false), 2);
			assert.strictEqual(styleFor(0.67, false), 3);
		});
		it('locked centre letters idle at ink, not faint', () => {
			assert.strictEqual(styleFor(0, true), 1);
			assert.strictEqual(styleFor(0.12, true), 1);
		});
	});

	describe('flipSteps', () => {
		it('keeps field letters still until energy passes .12', () => {
			assert.strictEqual(flipSteps(0, false), 0);
			assert.strictEqual(flipSteps(0.12, false), 0);
		});
		it('steps through the letter cycle with energy', () => {
			assert.strictEqual(
				flipSteps(0.5, false),
				Math.ceil(0.5 * SPLASH_LETTERS.length),
			);
			assert.strictEqual(flipSteps(1, false), SPLASH_LETTERS.length);
		});
		it('locked letters resist until the field is hot (.35)', () => {
			assert.strictEqual(flipSteps(0.34, true), 0);
			assert.strictEqual(
				flipSteps(0.35, true),
				Math.ceil(0.35 * SPLASH_LETTERS.length),
			);
		});
	});

	describe('rippleEnergy', () => {
		const ripple = {
			x: 10,
			y: 5,
			born: 1000,
			strength: 0.7,
			life: 700,
			speed: 9,
		};
		it('is zero before birth and after death', () => {
			assert.strictEqual(rippleEnergy(ripple, 10, 5, 999, 2), 0);
			assert.strictEqual(rippleEnergy(ripple, 10, 5, 1000 + 701, 2), 0);
		});
		it('peaks on the expanding ring and fades outside the band', () => {
			// 350ms in → radius 3.15 cells at speed 9; a cell 3.15 below the
			// origin sits on the ring (aspect 1) and far off it (aspect 2).
			const onRing = rippleEnergy(ripple, 10, 8.15, 1350, 1);
			assert.ok(onRing > 0.3, `onRing = ${onRing}`);
			assert.strictEqual(rippleEnergy(ripple, 10, 8.15, 1350, 2), 0);
		});
		it('decays over life at the same spot', () => {
			const early = rippleEnergy(ripple, 11, 5, 1100, 1);
			const late = rippleEnergy(ripple, 11, 5, 1600, 1);
			assert.ok(early > late, `${early} !> ${late}`);
		});
		it('weights vertical distance by the cell aspect', () => {
			// Same dx; a dy of 3 cells at aspect 1 sits on the early ring,
			// while at aspect 2 it is 6 weighted cells away — outside it.
			const wide = rippleEnergy(ripple, 11.5, 8, 1350, 1);
			const tall = rippleEnergy(ripple, 11.5, 8, 1350, 2);
			assert.ok(wide > tall, `${wide} !> ${tall}`);
		});
	});

	describe('haloEnergy', () => {
		it('peaks at 0.9 under the pointer', () => {
			assert.strictEqual(haloEnergy(10, 5, 10, 5, 2), 0.9);
		});
		it('falls to zero at the 4.5-cell radius', () => {
			assert.strictEqual(haloEnergy(10, 5, 10 + 4.5, 5, 1), 0);
			assert.ok(haloEnergy(10, 5, 12, 5, 1) > 0);
		});
		it('is elliptical through the aspect weight', () => {
			// (0, 2) offset: weighted distance 2 at aspect 1, 4 at aspect 2.
			assert.ok(haloEnergy(10, 5, 10, 7, 1) > haloEnergy(10, 5, 10, 7, 2));
		});
	});

	describe('word materials', () => {
		it('every wordmark letter exists in the field cycle', () => {
			for (const ch of SPLASH_WORD) {
				assert.ok(SPLASH_LETTERS.includes(ch), `missing ${ch}`);
			}
		});
		it('the field cycle holds the wordmark’s unique letters', () => {
			assert.strictEqual(SPLASH_WORD, 'mixshell');
			assert.strictEqual(SPLASH_LETTERS, 'mixshel');
		});
	});
});
