import assert from 'node:assert';

import {
	parseFfmpegDuration,
	probeDuration,
} from '../src/utils/durationProbe.js';

describe('parseFfmpegDuration', () => {
	it('parses the Duration line from the ffmpeg banner', () => {
		assert.strictEqual(
			parseFfmpegDuration(
				"Input #0, mp3, from 'x.mp3':\n  Duration: 00:03:05.12, start: 0.000000, bitrate: 192 kb/s",
			),
			185.12,
		);
	});

	it('parses hours', () => {
		assert.strictEqual(parseFfmpegDuration('  Duration: 01:00:00.00'), 3600);
	});

	it('returns null without a Duration line', () => {
		assert.strictEqual(parseFfmpegDuration('No such file or directory'), null);
		assert.strictEqual(parseFfmpegDuration(''), null);
		assert.strictEqual(parseFfmpegDuration(undefined), null);
	});

	it('returns null for a zero duration', () => {
		assert.strictEqual(parseFfmpegDuration('  Duration: 00:00:00.00'), null);
	});
});

describe('probeDuration', () => {
	it('sends the header-only ffmpeg invocation', async () => {
		let cmd;
		let args;
		const seconds = await probeDuration('/music/x.mp3', {
			run: async (c, a) => {
				cmd = c;
				args = a;
				return { stderr: '  Duration: 00:01:00.00' };
			},
		});
		assert.strictEqual(seconds, 60);
		assert.ok(cmd);
		assert.deepStrictEqual(args, ['-nostdin', '-i', '/music/x.mp3']);
	});

	it('parses stderr from a rejected run (ffmpeg exits nonzero without output)', async () => {
		const err = new Error('exit 1');
		err.stderr = '  Duration: 00:02:30.50';
		const seconds = await probeDuration('/music/x.mp3', {
			run: async () => {
				throw err;
			},
		});
		assert.strictEqual(seconds, 150.5);
	});

	it('returns null when the run fails with no stderr', async () => {
		const seconds = await probeDuration('/music/x.mp3', {
			run: async () => {
				throw new Error('ENOENT');
			},
		});
		assert.strictEqual(seconds, null);
	});
});
