import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { isAudioFile } from '../src/constants.js';
import {
	AudioDataExtractor,
	buildFfmpegArgs,
	FFmpegEngine,
	GainTransform,
	PCM_BYTES_PER_SECOND,
} from '../src/engines/ffmpeg.js';
import { createAudioEngine } from '../src/engines/index.js';

const settle = () => new Promise((resolve) => setImmediate(resolve));

function fakeChild() {
	const child = new EventEmitter();
	child.stdout = new PassThrough();
	child.stderr = new PassThrough();
	child.killedWith = null;
	child.kill = (signal) => {
		child.killedWith = signal;
		child.emit('close', -9);
	};
	return child;
}

// Minimal Speaker stand-in: accepts pipe() writes, records them.
class FakeSink extends EventEmitter {
	constructor(options) {
		super();
		this.options = options;
		this.chunks = [];
		this.bytes = 0;
		this.ended = false;
	}

	write(chunk, _encoding, callback) {
		this.chunks.push(chunk);
		this.bytes += chunk.length;
		if (callback) callback();
		return true;
	}

	end() {
		this.ended = true;
		this.emit('close');
	}
}

function makeEngine() {
	const spawns = [];
	const engine = new FFmpegEngine({
		spawnFn: (_path, args) => {
			const child = fakeChild();
			spawns.push({ args, child });
			return child;
		},
		Speaker: FakeSink,
	});
	return { engine, spawns };
}

async function drain(stream) {
	const chunks = [];
	for await (const chunk of stream) {
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}

describe('ffmpeg engine', () => {
	describe('buildFfmpegArgs', () => {
		it('always spawns with -nostdin and fixed s16le output', () => {
			const args = buildFfmpegArgs('/music/track.mp3');
			assert.ok(args.includes('-nostdin'), '-nostdin missing');
			assert.ok(
				args.includes('s16le') &&
					args.includes('44100') &&
					args.includes('2') &&
					args.includes('pipe:1'),
				'output format wrong',
			);
			assert.ok(!args.includes('-ss'), 'no seek expected');
		});

		it('puts -ss before -i (input seek) when seeking', () => {
			const args = buildFfmpegArgs('/music/track.mp3', 30);
			const ss = args.indexOf('-ss');
			const i = args.indexOf('-i');
			assert.ok(ss !== -1 && i !== -1);
			assert.strictEqual(args[ss + 1], '30');
			assert.ok(ss < i, '-ss must come before -i');
		});
	});

	describe('byte counter position', () => {
		it('position = pushed bytes / 176400', async () => {
			const { engine, spawns } = makeEngine();
			engine.play({ path: 'a.mp3' });
			spawns[0].child.stdout.write(Buffer.alloc(PCM_BYTES_PER_SECOND));
			await settle();
			assert.strictEqual(engine.position, 1);
			engine.stop();
		});

		it('position freezes while paused, resumes after', async () => {
			const { engine, spawns } = makeEngine();
			engine.play({ path: 'a.mp3' });
			spawns[0].child.stdout.write(Buffer.alloc(PCM_BYTES_PER_SECOND));
			await settle();
			engine.pause();
			spawns[0].child.stdout.write(Buffer.alloc(PCM_BYTES_PER_SECOND));
			await settle();
			assert.strictEqual(engine.position, 1, 'frozen while paused');
			engine.resume();
			await settle();
			// The bytes written during the pause are still buffered in the
			// fake child's stdout and flow after the re-pipe.
			await settle();
			assert.strictEqual(engine.position, 2, 'resumes from frozen count');
			engine.stop();
		});

		it('position includes the seek offset', async () => {
			const { engine, spawns } = makeEngine();
			engine.play({ path: 'a.mp3' });
			await settle();
			engine.seek(10);
			spawns[1].child.stdout.write(Buffer.alloc(PCM_BYTES_PER_SECOND / 2));
			await settle();
			assert.strictEqual(engine.position, 10.5);
			engine.stop();
		});
	});

	describe('seek respawn', () => {
		it('kills the old child and respawns with -ss before -i', async () => {
			const { engine, spawns } = makeEngine();
			engine.play({ path: 'a.mp3' });
			await settle();
			const firstChild = spawns[0].child;
			engine.seek(10);
			assert.strictEqual(firstChild.killedWith, 'SIGKILL');
			assert.strictEqual(spawns.length, 2);
			const args = spawns[1].args;
			const ss = args.indexOf('-ss');
			const i = args.indexOf('-i');
			assert.ok(ss !== -1);
			assert.strictEqual(args[ss + 1], '10');
			assert.ok(ss < i);
			assert.strictEqual(engine.position, 10);
			engine.stop();
		});

		it('preserves the paused state across a seek', async () => {
			const { engine, spawns } = makeEngine();
			engine.play({ path: 'a.mp3' });
			await settle();
			engine.pause();
			engine.seek(5);
			spawns[1].child.stdout.write(Buffer.alloc(1000));
			await settle();
			assert.strictEqual(engine.paused, true);
			assert.strictEqual(engine.position, 5, 'frozen at seek target');
			engine.stop();
		});
	});

	describe('lifecycle', () => {
		it('stop SIGKILLs the child and ends the sink', async () => {
			const { engine, spawns } = makeEngine();
			engine.play({ path: 'a.mp3' });
			await settle();
			const sink = engine.sink;
			engine.stop();
			assert.strictEqual(spawns[0].child.killedWith, 'SIGKILL');
			assert.strictEqual(sink.ended, true);
		});

		it('maps a clean exit without kill to ended', async () => {
			const { engine, spawns } = makeEngine();
			let ended = false;
			engine.on('ended', () => {
				ended = true;
			});
			engine.play({ path: 'a.mp3' });
			await settle();
			spawns[0].child.emit('close', 0);
			assert.strictEqual(ended, true);
		});

		it('maps a non-zero exit to error with the stderr tail', async () => {
			const { engine, spawns } = makeEngine();
			const errors = [];
			engine.on('error', (err) => errors.push(err));
			engine.play({ path: 'a.mp3' });
			await settle();
			spawns[0].child.stderr.emit('data', 'Invalid data found\n');
			spawns[0].child.emit('close', 1);
			assert.strictEqual(errors.length, 1);
			assert.match(errors[0].message, /code 1/);
			assert.match(errors[0].stderr, /Invalid data found/);
		});

		it('suppresses ended/error for our own kills', async () => {
			const { engine, spawns } = makeEngine();
			const events = [];
			engine.on('ended', () => events.push('ended'));
			engine.on('error', () => events.push('error'));
			engine.play({ path: 'a.mp3' });
			await settle();
			engine.stop(); // SIGKILL → close(-9)
			spawns[0].child.emit('close', -9);
			assert.deepStrictEqual(events, []);
		});

		it('routes a sink constructor throw through error instead of crashing (issues/026)', () => {
			const engine = new FFmpegEngine({
				spawnFn: () => fakeChild(),
				Speaker: class {
					constructor() {
						throw new Error('no audio device');
					}
				},
			});
			const errors = [];
			engine.on('error', (err) => errors.push(err));

			engine.play({ path: 'a.mp3' });

			assert.strictEqual(errors.length, 1);
			assert.match(errors[0].message, /no audio device/);
			assert.strictEqual(engine.playing, false, 'no pipeline half-built');
		});

		it('parses the Duration line into durationInfo', async () => {
			const { engine, spawns } = makeEngine();
			const durations = [];
			engine.on('durationInfo', (d) => durations.push(d));
			engine.play({ path: 'a.mp3' });
			await settle();
			spawns[0].child.stderr.emit('data', '  Duration: 00:01:30.50, ');
			await settle();
			assert.deepStrictEqual(durations, [90.5]);
			assert.strictEqual(engine.duration, 90.5);
			engine.stop();
		});
	});

	describe('GainTransform', () => {
		it('passes samples through at volume 1 without overflow', async () => {
			const gain = new GainTransform(1);
			const input = Buffer.alloc(4);
			input.writeInt16LE(-32768, 0);
			input.writeInt16LE(32767, 2);
			gain.end(input);
			const out = await drain(gain);
			assert.strictEqual(out.length, 4);
			assert.strictEqual(out.readInt16LE(0), -32768);
			assert.strictEqual(out.readInt16LE(2), 32767);
		});

		it('halves samples at volume 0.5 and clamps overflow', async () => {
			const gain = new GainTransform(0.5);
			const input = Buffer.alloc(4);
			input.writeInt16LE(32767, 0);
			input.writeInt16LE(-32768, 2);
			gain.end(input);
			const out = await drain(gain);
			assert.strictEqual(out.readInt16LE(0), 16384);
			assert.strictEqual(out.readInt16LE(2), -16384);
		});

		it('clamps to int16 range instead of wrapping', async () => {
			const gain = new GainTransform(1.5);
			const input = Buffer.alloc(4);
			input.writeInt16LE(32767, 0);
			input.writeInt16LE(-32768, 2);
			gain.end(input);
			const out = await drain(gain);
			assert.strictEqual(out.readInt16LE(0), 32767);
			assert.strictEqual(out.readInt16LE(2), -32768);
		});

		it('carries an odd trailing byte through untouched', async () => {
			const gain = new GainTransform(0);
			const input = Buffer.alloc(5);
			input.writeInt16LE(100, 0);
			input.writeInt16LE(100, 2);
			input[4] = 0xab;
			gain.end(input);
			const out = await drain(gain);
			assert.strictEqual(out.length, 5);
			assert.strictEqual(out[4], 0xab);
			assert.strictEqual(out.readInt16LE(0), 0); // gained to silence
			assert.strictEqual(out.readInt16LE(2), 0);
		});

		it('counts post-gain bytes pushed', async () => {
			const gain = new GainTransform(1);
			const input = Buffer.alloc(1764);
			gain.end(input);
			await drain(gain);
			assert.strictEqual(gain.bytesPushed, 1764);
		});
	});

	describe('AudioDataExtractor', () => {
		const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

		it('passes audio chunks through unchanged', async () => {
			const extractor = new AudioDataExtractor();
			const received = [];
			extractor.on('data', (d) => received.push(d));
			const chunk = Buffer.alloc(4096 * 2 + 100, 7);
			extractor.end(chunk);
			await drain(extractor);
			extractor.destroy();
			assert.strictEqual(received.length, 1);
			assert.ok(received[0].equals(chunk));
		});

		it('emits exactly-2048 analysis slices on the timer, remainder held', async () => {
			const extractor = new AudioDataExtractor();
			const slices = [];
			extractor.on('audioData', (d) => slices.push(d.length));
			extractor.write(Buffer.alloc(4096 * 2 + 100));
			await sleep(120);
			extractor.destroy();
			assert.deepStrictEqual(slices, [2048, 2048, 2048, 2048]);
		});

		it('spreads a burst arrival over timer ticks instead of one emit', async () => {
			const extractor = new AudioDataExtractor();
			const stamps = [];
			extractor.on('audioData', () => stamps.push(Date.now()));
			for (let i = 0; i < 8; i++) {
				extractor.write(Buffer.alloc(4096));
			}
			await sleep(250);
			extractor.destroy();
			assert.strictEqual(stamps.length, 16);
			const span = stamps.at(-1) - stamps[0];
			assert(
				span >= 50,
				`16 slices emitted within ${span}ms — no timer spread`,
			);
		});
	});

	describe('factory', () => {
		it('falls back to ffmpeg for unknown engine names', () => {
			assert.ok(createAudioEngine('ffmpeg') instanceof FFmpegEngine);
			assert.ok(createAudioEngine('bogus') instanceof FFmpegEngine);
		});
	});

	describe('isAudioFile allowlist', () => {
		it('accepts member extensions, case-insensitively', () => {
			for (const name of [
				'a.mp3',
				'b.FLAC',
				'c.wav',
				'd.ogg',
				'e.OGA',
				'f.opus',
				'g.m4a',
				'h.m4b',
				'i.aac',
				'j.wma',
				'k.aiff',
				'l.caf',
				'm.ape',
				'n.wv',
				'o.tta',
				'p.dsf',
			]) {
				assert.ok(isAudioFile(name), `${name} should be audio`);
			}
		});

		it('rejects non-members and extensionless names', () => {
			for (const name of [
				'a.txt',
				'b.jpg',
				'c.m3u',
				'd',
				'e.mp4',
				'f.mp',
				'g.alac',
				'h.diff',
			]) {
				assert.strictEqual(isAudioFile(name), false, `${name} not audio`);
			}
		});

		it('rejects non-members and extensionless names', () => {
			for (const name of ['a.txt', 'b.jpg', 'c.m3u', 'd', 'e.mp4', 'f.mp']) {
				assert.strictEqual(isAudioFile(name), false, `${name} not audio`);
			}
		});
	});
});
