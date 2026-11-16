import assert from 'node:assert';

import { formatLongTime, formatTime } from '../src/utils/format.js';

describe('formatTime', () => {
	it('formats zero', () => {
		assert.strictEqual(formatTime(0), '0:00');
	});
	it('pads seconds to two digits', () => {
		assert.strictEqual(formatTime(65), '1:05');
	});
	it('drops sub-second remainder', () => {
		assert.strictEqual(formatTime(59.9), '0:59');
	});
	it('formats minutes over an hour', () => {
		assert.strictEqual(formatTime(3600), '60:00');
	});
});

describe('formatLongTime', () => {
	it('formats zero', () => {
		assert.strictEqual(formatLongTime(0), '0:00');
	});
	it('stays m:ss under an hour', () => {
		assert.strictEqual(formatLongTime(552), '9:12');
	});
	it('switches to h:mm:ss from an hour up', () => {
		assert.strictEqual(formatLongTime(45791), '12:43:11');
		assert.strictEqual(formatLongTime(3600), '1:00:00');
	});
	it('pads minutes and seconds in the hours form', () => {
		assert.strictEqual(formatLongTime(3661), '1:01:01');
	});
	it('rounds and clamps', () => {
		assert.strictEqual(formatLongTime(59.9), '1:00');
		assert.strictEqual(formatLongTime(-5), '0:00');
	});
});
