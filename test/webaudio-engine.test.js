import assert from 'node:assert';
import { FFmpegEngine } from '../src/engines/ffmpeg.js';
import { createAudioEngine } from '../src/engines/index.js';
import { WebAudioEngine } from '../src/engines/webaudio.js';

const settle = async (rounds = 5) => {
	for (let i = 0; i < rounds; i++) {
		await new Promise((resolve) => setImmediate(resolve));
	}
};

// Suspended contexts freeze currentTime (spike-verified on the real
// library); the fake honours that so position tests cover the freeze.
class FakeContext {
	static reject44100 = false;

	constructor(opts = {}) {
		if (opts.sampleRate === 44100 && FakeContext.reject44100) {
			throw new Error('DeviceNotAvailable: 44100 unsupported');
		}
		this.opts = opts;
		this.sampleRate = opts.sampleRate ?? 48000;
		this.state = 'running';
		this.suspends = 0;
		this.resumes = 0;
		this._time = 0;
		this._frozen = 0;
		this.decoded = null;
		this.decodeError = null;
		this.destination = {};
	}

	get currentTime() {
		return this.state === 'suspended' ? this._frozen : this._time;
	}

	advance(seconds) {
		this._time += seconds;
	}

	async decodeAudioData() {
		if (this.decodeError) throw this.decodeError;
		return this.decoded;
	}

	suspend() {
		this.suspends++;
		if (this.state !== 'suspended') {
			this._frozen = this._time;
			this.state = 'suspended';
		}
		return Promise.resolve();
	}

	resume() {
		this.resumes++;
		// A real context continues from the frozen value — time that passed
		// while suspended is discarded.
		if (this.state === 'suspended') {
			this._time = this._frozen;
		}
		this.state = 'running';
		return Promise.resolve();
	}
}

// Deterministic buffer: channel 0 positive ramp, channel 1 negative.
class FakeBuffer {
	constructor({ seconds = 60, sampleRate = 44100 } = {}) {
		this.sampleRate = sampleRate;
		this.length = Math.round(seconds * sampleRate);
		this.numberOfChannels = 2;
		this.duration = this.length / sampleRate;
	}

	copyFromChannel(dest, channel, offset) {
		for (let i = 0; i < dest.length; i++) {
			const frame = offset + i;
			const value = (frame % 100) / 100;
			dest[i] = channel === 0 ? value : -value;
		}
	}
}

class FakeSource {
	constructor() {
		this.buffer = null;
		this.connectedTo = null;
		this.startOffset = null;
		this.stopped = false;
		this.onended = null;
	}

	connect(dest) {
		this.connectedTo = dest;
		return this;
	}

	start(_when, offset) {
		this.startOffset = offset;
	}

	stop() {
		this.stopped = true;
	}
}

class FakeGain {
	constructor() {
		this.gain = { value: 1 };
		this.connectedTo = null;
	}

	connect(dest) {
		this.connectedTo = dest;
		return this;
	}
}

function fakeModule(ContextClass = FakeContext) {
	return {
		AudioContext: ContextClass,
		AudioBufferSourceNode: FakeSource,
		GainNode: FakeGain,
	};
}

function makeEngine({
	module = fakeModule(),
	readFile,
	loadModule,
	device,
} = {}) {
	const engine = new WebAudioEngine({
		loadModule: loadModule ?? (() => module),
		readFile: readFile ?? (async () => Buffer.from('fake bytes')),
		device,
	});
	return engine;
}

// play() + flush the decode pipeline. Returns the fake context (the
// decoded buffer rides on it) and the started source.
async function playStarted(engine, { seconds = 60 } = {}) {
	let ctx;
	engine.loadModule = () =>
		fakeModule(
			class extends FakeContext {
				constructor(opts) {
					super(opts);
					ctx = this;
				}
			},
		);
	engine.play({ path: 'a.mp3' });
	ctx.decoded = new FakeBuffer({ seconds });
	await settle();
	return { ctx, source: engine.source };
}

describe('webaudio engine', () => {
	let engine;

	afterEach(() => {
		engine?.stop();
	});

	describe('play + format + duration', () => {
		it('emits format (float32 + context rate) and durationInfo after decode', async () => {
			engine = makeEngine();
			const events = { format: [], duration: [] };
			engine.on('format', (f) => events.format.push(f));
			engine.on('durationInfo', (d) => events.duration.push(d));

			await playStarted(engine, { seconds: 30 });

			assert.deepStrictEqual(events.format, [
				{ float: true, sampleRate: 44100 },
			]);
			assert.deepStrictEqual(events.duration, [30]);
			assert.strictEqual(engine.duration, 30);
			assert.strictEqual(engine.playing, true);
		});

		it('routes decodeAudioData rejection through error', async () => {
			engine = makeEngine();
			const errors = [];
			engine.on('error', (err) => errors.push(err));
			await playStarted(engine);
			engine.context.decodeError = new Error('bad header');
			engine.play({ path: 'b.mp3' });
			await settle();
			assert.strictEqual(errors.length, 1);
			assert.match(errors[0].message, /bad header/);
			assert.strictEqual(engine.playing, false);
		});

		it('routes a missing native module through error with a hint', async () => {
			engine = makeEngine({
				loadModule: () => {
					throw new Error('Cannot find module');
				},
			});
			const errors = [];
			engine.on('error', (err) => errors.push(err));
			engine.play({ path: 'a.mp3' });
			await settle();
			assert.strictEqual(errors.length, 1);
		});

		it('falls back to the device rate when 44100 is rejected', async () => {
			FakeContext.reject44100 = true;
			try {
				engine = makeEngine();
				const formats = [];
				engine.on('format', (f) => formats.push(f));
				await playStarted(engine);
				assert.deepStrictEqual(formats, [{ float: true, sampleRate: 48000 }]);
			} finally {
				FakeContext.reject44100 = false;
			}
		});

		it('notes a configured device once (unsupported)', async () => {
			engine = makeEngine({ device: 'hw:1' });
			const debug = [];
			engine.on('debug', (msg) => debug.push(msg));
			await playStarted(engine);
			engine.play({ path: 'b.mp3' });
			await settle();
			const notes = debug.filter((m) =>
				m.includes('device selection unsupported'),
			);
			assert.strictEqual(notes.length, 1);
		});
	});

	describe('position math', () => {
		it('position = elapsed + offset', async () => {
			engine = makeEngine();
			await playStarted(engine);
			engine.context.advance(2);
			assert.strictEqual(engine.position, 2);
		});

		it('position is 0 before a track plays', () => {
			engine = makeEngine();
			assert.strictEqual(engine.position, 0);
		});

		it('position freezes while paused (suspend), resumes after', async () => {
			engine = makeEngine();
			const { ctx } = await playStarted(engine);
			ctx.advance(1);
			engine.pause();
			assert.strictEqual(ctx.suspends, 1);
			assert.strictEqual(engine.position, 1);
			ctx.advance(5);
			assert.strictEqual(engine.position, 1, 'frozen while paused');
			engine.resume();
			assert.strictEqual(ctx.resumes, 1);
			ctx.advance(1);
			assert.strictEqual(engine.position, 2);
		});

		it('seek while playing restarts the source at the target', async () => {
			engine = makeEngine();
			const { ctx } = await playStarted(engine);
			const first = engine.source;
			engine.seek(10);
			ctx.advance(0.5);
			assert.notStrictEqual(engine.source, first, 'fresh source');
			assert.strictEqual(engine.source.startOffset, 10);
			assert.strictEqual(engine.position, 10.5);
		});

		it('seek before decode completes is applied when the source starts', async () => {
			engine = makeEngine();
			engine.play({ path: 'a.mp3' });
			engine.seek(10); // decode still in flight
			engine.context.decoded = new FakeBuffer({});
			await settle();
			assert.strictEqual(engine.source.startOffset, 10);
			assert.strictEqual(engine.position, 10);
		});

		it('seek while paused stays paused and lands on resume', async () => {
			engine = makeEngine();
			const { ctx } = await playStarted(engine);
			engine.pause();
			engine.seek(20);
			assert.strictEqual(engine.position, 20);
			assert.strictEqual(engine.paused, true);
			const before = engine.source;
			engine.resume();
			assert.notStrictEqual(engine.source, before, 'source restarted');
			assert.strictEqual(engine.source.startOffset, 20);
			assert.strictEqual(engine.position, 20);
			ctx.advance(1);
			assert.strictEqual(engine.position, 21);
		});

		it('plain resume keeps the source (no restart, no glitch path)', async () => {
			engine = makeEngine();
			await playStarted(engine);
			engine.pause();
			const before = engine.source;
			engine.resume();
			assert.strictEqual(engine.source, before);
		});
	});

	describe('lifecycle', () => {
		it('natural end emits ended exactly once', async () => {
			engine = makeEngine();
			const ended = [];
			engine.on('ended', () => ended.push(1));
			const { source } = await playStarted(engine, { seconds: 3 });
			source.onended?.();
			source.onended?.();
			assert.deepStrictEqual(ended, [1]);
			assert.strictEqual(engine.playing, false);
		});

		it('stop kills the source and emits no ended', async () => {
			engine = makeEngine();
			const events = [];
			engine.on('ended', () => events.push('ended'));
			const { ctx, source } = await playStarted(engine);
			engine.stop();
			assert.strictEqual(source.stopped, true);
			assert.strictEqual(engine.playing, false);
			assert.strictEqual(ctx.suspends, 1, 'context parked');
			assert.deepStrictEqual(events, []);
		});

		it('play after stop resumes the parked context', async () => {
			engine = makeEngine();
			const { ctx } = await playStarted(engine);
			engine.stop();
			assert.strictEqual(ctx.state, 'suspended');
			engine.play({ path: 'b.mp3' });
			await settle();
			assert.strictEqual(ctx.state, 'running');
			ctx.advance(2);
			assert.strictEqual(engine.position, 2);
		});

		it('play after stop resumes even while the suspend is pending', async () => {
			engine = makeEngine();
			const { ctx } = await playStarted(engine);
			// The real context reports 'running' until the suspend resolves.
			ctx.suspend = function () {
				this.suspends++;
				return Promise.resolve();
			};
			const before = ctx.resumes;
			engine.stop();
			engine.play({ path: 'b.mp3' });
			await settle();
			assert.strictEqual(ctx.resumes, before + 1);
		});

		it('stale decode after stop/seek never starts a source', async () => {
			engine = makeEngine();
			engine.play({ path: 'a.mp3' });
			engine.stop(); // decode in flight
			engine.context.decoded = new FakeBuffer({});
			await settle();
			assert.strictEqual(engine.source, null);
			assert.strictEqual(engine.playing, false);
		});
	});

	describe('volume', () => {
		it('stores volume before the graph exists, applies after', async () => {
			engine = makeEngine();
			engine.setVolume(0.5);
			await playStarted(engine);
			assert.strictEqual(engine.gain.gain.value, 0.5);
			assert.strictEqual(engine.gain.connectedTo, engine.context.destination);
			engine.setVolume(0.25);
			assert.strictEqual(engine.gain.gain.value, 0.25);
		});
	});

	describe('analysis tap', () => {
		it('emits interleaved stereo float32 at the context rate', async () => {
			engine = makeEngine();
			const chunks = [];
			engine.on('pcmData', (d) => chunks.push(d));
			const { ctx } = await playStarted(engine, { seconds: 60 });

			ctx.advance(0.05);
			engine._tapTick();
			assert.strictEqual(chunks.length, 1);
			const frames = Math.floor(0.05 * 44100);
			assert.strictEqual(chunks[0].length, frames * 8);

			const view = new Float32Array(
				chunks[0].buffer,
				chunks[0].byteOffset,
				frames * 2,
			);
			assert.ok(view[0] >= 0 && view[0] <= 1, 'L positive ramp');
			assert.ok(view[1] <= 0 && view[1] >= -1, 'R negative ramp');
			assert.strictEqual(view[0], -view[1]);

			ctx.advance(0.02);
			engine._tapTick();
			assert.strictEqual(chunks.length, 2);
		});

		it('is silent while paused and skips stale audio after a stall', async () => {
			engine = makeEngine();
			const chunks = [];
			engine.on('pcmData', (d) => chunks.push(d));
			const { ctx } = await playStarted(engine);

			engine.pause();
			ctx.advance(1);
			engine._tapTick();
			assert.strictEqual(chunks.length, 0);

			engine.resume();
			ctx.advance(10); // event loop was stalled 10s
			engine._tapTick();
			assert.strictEqual(chunks.length, 1);
			assert.strictEqual(
				chunks[0].length / 8,
				Math.ceil(44100 * 0.25),
				'lag cap',
			);
		});
	});
});

describe('engine factory', () => {
	it('builds webaudio for "webaudio" and ffmpeg otherwise', () => {
		assert.ok(createAudioEngine('webaudio') instanceof WebAudioEngine);
		assert.ok(createAudioEngine('ffmpeg') instanceof FFmpegEngine);
		assert.ok(createAudioEngine('bogus') instanceof FFmpegEngine);
	});
});
