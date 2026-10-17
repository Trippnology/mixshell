import assert from 'node:assert';

import { formatTime } from '../src/utils/format.js';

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
