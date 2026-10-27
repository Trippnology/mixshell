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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Controllable wall clock for the lead estimator — advance() stands in
// for real playback time so tests stay instant and deterministic.
function fakeClock(start = 1_000_000) {
	let t = start;
	return {
		now: () => t,
		advance: (ms) => {
			t += ms;
		},
	};
}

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

function makeEngine(clock) {
	const spawns = [];
	const engine = new FFmpegEngine({
		spawnFn: (_path, args) => {
			const child = fakeChild();
			spawns.push({ args, child });
			return child;
		},
		Speaker: FakeSink,
		...(clock && { now: clock.now }),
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

	describe('sink-lead sync', () => {
		// Drive the estimator: τ≈4s EMA with a 24KB apply hysteresis needs
		// a run of samples to move the learned value.
		function sample(engine, times) {
			for (let i = 0; i < times; i++) {
				engine._sampleLead();
			}
		}

		it('converges on the true lead (bytes pushed − wall-clock playing time)', async () => {
			const clock = fakeClock();
			const { engine, spawns } = makeEngine(clock);
			engine.play({ path: 'a.mp3' });
			clock.advance(5000); // 5s audible
			spawns[0].child.stdout.write(Buffer.alloc(PCM_BYTES_PER_SECOND * 6));
			await settle();
			sample(engine, 80); // raw lead 1s; converges to within the 24KB
			// apply hysteresis (~139ms) of the EMA's asymptote.
			assert(Math.abs(engine.position - 5) < 0.15);
			engine.stop();
		});

		it('gates samples on warmup so a filling sink reads no lead', async () => {
			const clock = fakeClock();
			const { engine, spawns } = makeEngine(clock);
			engine.play({ path: 'a.mp3' });
			clock.advance(1000); // < LEAD_WARMUP_MS
			spawns[0].child.stdout.write(Buffer.alloc(PCM_BYTES_PER_SECOND * 2));
			await settle();
			sample(engine, 20);
			assert.strictEqual(engine.leadBytes, 0);
			engine.stop();
		});

		it('clamps the sample at zero when audio lags the clock', async () => {
			const clock = fakeClock();
			const { engine, spawns } = makeEngine(clock);
			engine.play({ path: 'a.mp3' });
			clock.advance(5000);
			spawns[0].child.stdout.write(Buffer.alloc(PCM_BYTES_PER_SECOND));
			await settle();
			sample(engine, 40); // 1s pushed vs 5s played → raw −4s → clamped 0
			assert.strictEqual(engine.leadBytes, 0);
			assert.strictEqual(engine.position, 1);
			engine.stop();
		});

		it('excludes paused wall time from the play clock', async () => {
			const clock = fakeClock();
			const { engine, spawns } = makeEngine(clock);
			engine.play({ path: 'a.mp3' });
			clock.advance(2000);
			engine.pause();
			clock.advance(3000); // paused — must not count
			engine.resume();
			clock.advance(1000);
			spawns[0].child.stdout.write(Buffer.alloc(PCM_BYTES_PER_SECOND * 4));
			await settle();
			// 4s pushed vs 3s played → raw lead 1s. Had the paused 3s
			// counted, the sample would clamp to 0 and stay there.
			sample(engine, 80);
			assert(engine.leadBytes > PCM_BYTES_PER_SECOND / 2);
			engine.stop();
		});

		it('seeds the position correction across a seek respawn', async () => {
			const clock = fakeClock();
			const { engine, spawns } = makeEngine(clock);
			engine.leadBytes = PCM_BYTES_PER_SECOND / 2; // learned earlier
			engine.play({ path: 'a.mp3' });
			await settle();
			engine.seek(30);
			spawns[1].child.stdout.write(Buffer.alloc(PCM_BYTES_PER_SECOND / 2));
			await settle();
			// 0.5s pushed − 0.5s lead = nothing audible past the target yet.
			assert.strictEqual(engine.position, 30);
			engine.stop();
		});

		it('clamps the corrected position at zero while the sink fills', () => {
			const { engine } = makeEngine(fakeClock());
			engine.leadBytes = PCM_BYTES_PER_SECOND;
			engine.play({ path: 'a.mp3' });
			assert.strictEqual(engine.position, 0, 'nothing audible yet');
			engine.stop();
		});

		it('ramps a fresh pipeline at floor 0 even with a learned lead', async () => {
			const clock = fakeClock();
			const { engine, spawns } = makeEngine(clock);
			engine.leadBytes = PCM_BYTES_PER_SECOND; // learned from earlier tracks
			engine.play({ path: 'a.mp3' });
			const slices = [];
			engine.on('pcmData', (d) => slices.push(d.length));
			spawns[0].child.stdout.write(Buffer.alloc(8192));
			await sleep(60);
			engine.stop();
			assert(slices.length > 0, 'analysis gated until pool filled');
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

		it('delays ended by the learned lead so the tail plays out', async () => {
			const { engine, spawns } = makeEngine();
			let ended = false;
			engine.on('ended', () => {
				ended = true;
			});
			engine.leadBytes = Math.round(0.05 * PCM_BYTES_PER_SECOND); // 50ms tail
			engine.play({ path: 'a.mp3' });
			await settle();
			spawns[0].child.emit('close', 0);
			assert.strictEqual(ended, false, 'waiting out the sink tail');
			await sleep(120);
			assert.strictEqual(ended, true);
		});

		it('cancels a pending ended on stop', async () => {
			const { engine, spawns } = makeEngine();
			let ended = false;
			engine.on('ended', () => {
				ended = true;
			});
			engine.leadBytes = PCM_BYTES_PER_SECOND; // 1s tail
			engine.play({ path: 'a.mp3' });
			await settle();
			spawns[0].child.emit('close', 0);
			engine.stop();
			assert.strictEqual(engine._endedTimer, null, 'timer torn down');
			await sleep(60);
			assert.strictEqual(ended, false);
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

		it('paces a burst arrival by the due clock instead of avalanching', async () => {
			const extractor = new AudioDataExtractor();
			const stamps = [];
			extractor.on('audioData', () => stamps.push(Date.now()));
			for (let i = 0; i < 8; i++) {
				extractor.write(Buffer.alloc(4096));
			}
			await sleep(300);
			extractor.destroy();
			// A sink with a deep queue accepts ~a second of audio per write;
			// pacing by arrival admission would dump all 16 slices in one
			// tick-avalanche (~1fps bars). The due clock spreads them at the
			// realtime rate (~1 slice/tick, ≈200ms span).
			assert.strictEqual(stamps.length, 16);
			const span = stamps.at(-1) - stamps[0];
			assert(
				span >= 80,
				`16 slices emitted within ${span}ms — avalanche, not cadence`,
			);
		});

		it('emits an exact contiguous prefix of the decoded stream', async () => {
			const extractor = new AudioDataExtractor();
			extractor.setLeadBytes(8192);
			const emitted = [];
			extractor.on('audioData', (d) => emitted.push(d));
			const input = Buffer.alloc(96 * 1024);
			for (let i = 0; i < input.length; i++) {
				input[i] = i & 0xff;
			}
			// Bursty arrival, like ffmpeg's backpressure quanta.
			for (let off = 0; off < input.length; off += 16 * 1024) {
				extractor.write(input.subarray(off, off + 16 * 1024));
			}
			await sleep(300);
			extractor.destroy();
			const out = Buffer.concat(emitted);
			assert(out.length > 8192, `only ${out.length} bytes emitted`);
			assert(
				out.equals(input.subarray(0, out.length)),
				'analysis stream is not a contiguous prefix — seam',
			);
		});

		it('does not truncate the pool when the lead shrinks', async () => {
			const extractor = new AudioDataExtractor();
			extractor.setLeadBytes(16 * 1024);
			const emitted = [];
			extractor.on('audioData', (d) => emitted.push(d));
			const input = Buffer.alloc(48 * 1024);
			for (let i = 0; i < input.length; i++) {
				input[i] = i & 0xff;
			}
			extractor.write(input);
			await sleep(40);
			extractor.setLeadBytes(4096); // shrink mid-stream
			await sleep(200);
			extractor.destroy();
			const out = Buffer.concat(emitted);
			assert.ok(out.length > 0, 'nothing emitted');
			assert(
				out.equals(input.subarray(0, out.length)),
				'shrink cut a seam into the analysis stream',
			);
		});

		it('holds emission behind the lead depth, stalest bytes first', async () => {
			const extractor = new AudioDataExtractor();
			extractor.setLeadBytes(8192);
			const slices = [];
			const heads = [];
			extractor.on('audioData', (d) => {
				slices.push(d.length);
				heads.push(d[0]);
			});
			extractor.write(Buffer.alloc(8192, 0xaa));
			extractor.write(Buffer.alloc(4096, 0xbb));
			await sleep(120);
			extractor.destroy();
			// Drainable while pending − 2048 ≥ 8192 → two 0xaa slices; the
			// 0xbb tail stays un-analyzed as the lead pool.
			assert.deepStrictEqual(slices, [2048, 2048]);
			assert(
				heads.every((b) => b === 0xaa),
				'lead pool withheld',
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
