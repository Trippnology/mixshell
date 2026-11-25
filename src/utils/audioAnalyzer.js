import { EventEmitter } from 'node:events';
import FFT from 'fft.js';

// Quality presets. The FFT size is the analysis window length: bass needs
// long windows (a 40Hz note spans 25ms of samples), so even "low" uses 256
// samples (~6ms). Larger windows give finer frequency resolution, coarser
// temporal resolution. Render detail (bar counts) lives on the visualizer
// side — this module knows nothing about bars.
export const QUALITY_PRESETS = {
	low: { fftSize: 256 },
	medium: { fftSize: 1024 },
	high: { fftSize: 2048 },
};

const DEFAULT_FFT_SIZE = 1024; // 512 frequency bins

export class AudioAnalyzer extends EventEmitter {
	constructor(config, { now = Date.now } = {}) {
		super();
		this.config = config;
		this._now = now;
		// Wall-clock anchor for ballistics: smoothing steps are scaled by
		// the time actually elapsed since the last chunk, not by chunk
		// count — the analysis tap can deliver windows in lumps (the
		// extractor paces emission against sink behavior), and per-window
		// steps would turn each lump into one huge visual jump.
		this._lastProcessAt = null;

		this.fftSize = DEFAULT_FFT_SIZE;
		this.numBins = this.fftSize / 2;
		this.fft = new FFT(this.fftSize);
		this.hann = makeHann(this.fftSize);
		this.fftOutput = this.fft.createComplexArray();
		this.buffer = [];
		this.smoothedBins = new Array(this.numBins).fill(0);

		this.smoothedAmplitude = 0;
		// Per-channel envelopes for the VU meter: same ballistics as the
		// mono envelope, fed from per-channel RMS instead of the average.
		this.smoothedAmplitudeL = 0;
		this.smoothedAmplitudeR = 0;

		this.smoothingFactor = this.config?.get('visualizerSmoothing') ?? 1;

		// Spectrum off = amplitude-only mode feeding (VU): the FFT is skipped and the payload carries empty bins. The flag
		// is mode-agnostic on purpose — the controller decides who needs
		// bins; this module knows nothing about modes.
		this.spectrumEnabled = true;

		// The engine reports its PCM format ('format' event → setFormat)
		// before the first data chunk; the ffmpeg engine fixes s16le/44100
		// by construction, so this default is now a constant of our
		// pipeline. The webaudio engine reports float32 and its actual
		// context rate (issues/021).
		this.detectedFormat = 'int16';
		this.sampleRate = 44100;

		this.updateQualitySettings();
	}

	// Definitive format from the decoder's 'format' event. Heuristic
	// byte-sniffing misdetected: int16 samples of some sines read as valid
	// float32 (e.g. 0x3E803E80 ≈ 0.25), turning whole tracks into noise.
	// An explicit sampleRate (webaudio, issues/021) feeds the ballistics
	// time-normalization below; windows/sec = sampleRate / fftSize.
	setFormat(format) {
		this.detectedFormat = format?.float ? 'float32' : 'int16';
		const rate = format?.sampleRate;
		if (Number.isFinite(rate) && rate > 0 && rate !== this.sampleRate) {
			this.sampleRate = rate;
			this.updateQualitySettings();
		}
	}

	setSpectrumEnabled(enabled) {
		this.spectrumEnabled = !!enabled;
	}

	// Update quality settings based on config
	updateQualitySettings() {
		const quality = this.config?.get('visualizerQuality') || 'medium';
		const preset = QUALITY_PRESETS[quality] || QUALITY_PRESETS.medium;

		// Only update if quality changed
		if (preset.fftSize !== this.fftSize) {
			this.fftSize = preset.fftSize;
			this.numBins = this.fftSize / 2;
			this.fft = new FFT(this.fftSize);
			this.hann = makeHann(this.fftSize);
			this.fftOutput = this.fft.createComplexArray();
			this.smoothedBins = new Array(this.numBins).fill(0);
			this.buffer = []; // Clear buffer to prevent size mismatch
		}

		// Update smoothing factor
		this.smoothingFactor = this.config?.get('visualizerSmoothing') ?? 1;

		// Time-normalized ballistics. The EMA steps once per completed
		// window and windows/sec = sampleRate / fftSize (ffmpeg output is
		// fixed s16le stereo at 44100; webaudio reports its actual
		// context rate), so an unadjusted factor makes High's bars 8x slower in
		// wall-clock terms than Low's (44100/256 ≈ 172 windows/s vs
		// 44100/2048 ≈ 21.5). Geometric compensation —
		// f_eff = 1 - (1 - f)^(scale · dtSec · windows/sec) — pins the time
		// constant to the medium preset at the reference rate the smoothing
		// setting was calibrated at AND to wall time (process() supplies
		// dtSec): stepRate · ln(1 - f_eff) is then constant across
		// fftSizes, sample rates, and lumped vs even window arrival.
		this._windowsPerSec = this.sampleRate / this.fftSize;
		const scale = (this.sampleRate / 44100) * (this.fftSize / 1024);
		this._ballisticScale = scale;
		// The smoothing setting maps onto responsiveness (higher =
		// snappier): the tap reads at the audible position on a smooth
		// timer (issues/034), so this factor engages on every window and
		// the raw setting read sluggish at the old 0.3 default (~140ms
		// attack τ; the shipped default is now 1 = Off). ×2/×3 puts 0.3's
		// attack τ ≈ 60ms; release stays faster than attack (≥1.5×,
		// test-pinned) so bars punch up and fall cleanly. Capped at 0.95 —
		// base 1 means zero integration (raw per-window magnitudes,
		// flickery) and rides the 0 ** 0 = 1 JS quirk on same-millisecond
		// calls, so Off lands one notch short of truly raw.
		this._attackBase = Math.min(0.95, this.smoothingFactor * 2);
		this._releaseBase = Math.min(0.95, this.smoothingFactor * 3);
	}

	// Ballistic factor for one smoothing step spanning dtSec of wall time.
	_ballisticStep(base, dtSec) {
		const exponent = this._ballisticScale * dtSec * this._windowsPerSec;
		return 1 - (1 - base) ** exponent;
	}

	/**
	 * Process audio data chunk
	 * @param {Buffer} chunk - PCM audio data from decoder
	 */
	process(chunk) {
		const { samples, sumSqL, sumSqR } = this.readSamples(chunk);
		if (samples.length === 0) return;

		// Wall time since the last chunk drives every smoothing step this
		// call makes (see constructor). First call: one nominal window.
		const now = this._now();
		const dtSec =
			this._lastProcessAt == null
				? this.fftSize / this.sampleRate
				: Math.min(0.5, Math.max(0, (now - this._lastProcessAt) / 1000));
		this._lastProcessAt = now;

		// Calculate amplitude (RMS)
		this.calculateAmplitude(samples, dtSec);
		this.calculateChannelAmplitudes(sumSqL, sumSqR, samples.length, dtSec);

		// Silent chunks (quiet passages / decoder padding) decay smoothly to
		// zero instead of freezing the last analysis on screen. Bins fall
		// faster than amplitude: log10 compression in the renderer makes
		// slow bin decay read as bars stuck above the baseline. Decay rates
		// are wall-time normalized like the ballistics below.
		const maxSample = maxAbs(samples);
		if (maxSample < 0.01) {
			if (this.spectrumEnabled) {
				const decay = 0.5 ** (dtSec * this._windowsPerSec);
				for (let i = 0; i < this.numBins; i++) {
					this.smoothedBins[i] *= decay;
				}
			}
			this.smoothedAmplitude *= 0.8 ** (dtSec * this._windowsPerSec);
			this.smoothedAmplitudeL *= 0.8 ** (dtSec * this._windowsPerSec);
			this.smoothedAmplitudeR *= 0.8 ** (dtSec * this._windowsPerSec);
			this.emitAnalysis();
			return;
		}
		if (this.spectrumEnabled) {
			// Analyze every full window in the chunk — the decoder hands us
			// ~0.4s per chunk, so consuming one window per call would
			// analyse audio that is seconds stale and leave the buffer
			// growing forever. The chunk's wall time is divided evenly
			// across the windows analyzed (counted up front, remainder
			// carry included), so a lump of N windows in one chunk steps
			// the ballistics exactly as much as N evenly spaced windows
			// would. The remainder carry is UNCONDITIONAL — it must
			// accumulate across calls regardless of whether this chunk
			// completed a window, or sub-window chunks never reach a full
			// window and the FFT path goes silent (issues/034 freeze).
			const totalWindows =
				Math.floor(samples.length / this.fftSize) +
				Math.floor(
					(this.buffer.length + (samples.length % this.fftSize)) / this.fftSize,
				);
			const dtPerWindow = dtSec / Math.max(1, totalWindows);
			for (
				let offset = 0;
				offset + this.fftSize <= samples.length;
				offset += this.fftSize
			) {
				this.analyzeWindow(samples, offset, dtPerWindow);
			}
			// Carry the sub-window remainder across chunks
			const start = samples.length - (samples.length % this.fftSize);
			for (let i = start; i < samples.length; i++) {
				this.buffer.push(samples[i]);
			}
			while (this.buffer.length >= this.fftSize) {
				this.analyzeWindow(this.buffer, 0, dtPerWindow);
				this.buffer.splice(0, this.fftSize);
			}
		}
		this.emitAnalysis();
	}

	// One FFT over samples[offset, offset + fftSize): mean removal kills the
	// DC offset, the Hann window controls spectral leakage. dtSec is this
	// window's share of the chunk's wall time.
	analyzeWindow(samples, offset, dtSec) {
		const attack = this._ballisticStep(this._attackBase, dtSec);
		const release = this._ballisticStep(this._releaseBase, dtSec);
		const windowed = new Array(this.fftSize);
		let mean = 0;
		for (let i = 0; i < this.fftSize; i++) {
			mean += samples[offset + i];
		}
		mean /= this.fftSize;
		for (let i = 0; i < this.fftSize; i++) {
			windowed[i] = (samples[offset + i] - mean) * this.hann[i];
		}

		this.fft.realTransform(this.fftOutput, windowed);

		// Magnitude of each frequency bin, normalized so a full-scale sine
		// reads ~0.5 regardless of fftSize. Ballistics are asymmetric —
		// attack uses the configured smoothing, release runs faster (see
		// updateQualitySettings) — so bars punch up with the music but
		// fall fast enough to track it (log10 compression in the renderer
		// makes symmetric decay read as sluggish). Both factors are
		// time-normalized per fftSize in updateQualitySettings.
		for (let i = 0; i < this.numBins; i++) {
			const re = this.fftOutput[i * 2];
			const im = this.fftOutput[i * 2 + 1];
			const magnitude = Math.sqrt(re * re + im * im) / this.fftSize;
			const factor = magnitude > this.smoothedBins[i] ? attack : release;
			const smoothed = this.smoothedBins[i] * (1 - factor) + magnitude * factor;
			this.smoothedBins[i] = Number.isFinite(smoothed) ? smoothed : 0;
		}
	}

	emitAnalysis() {
		const safe = (v) => (Number.isFinite(v) ? v : 0);
		this.emit('analysis', {
			frequencyBins: this.spectrumEnabled ? [...this.smoothedBins] : [],
			amplitude: safe(this.smoothedAmplitude),
			amplitudeL: safe(this.smoothedAmplitudeL),
			amplitudeR: safe(this.smoothedAmplitudeR),
			sampleRate: this.sampleRate,
		});
	}

	// Convert a PCM chunk to mono samples in [-1, 1]. Stereo is averaged.
	// Also returns per-channel sums of squares (per-frame, matching the
	// mono samples 1:1) so the VU path needs no second pass.
	readSamples(chunk) {
		const samples = [];
		let sumSqL = 0;
		let sumSqR = 0;
		const acc = (leftSample, rightSample) => {
			const avgSample = (leftSample + rightSample) / 2;
			if (Number.isFinite(avgSample)) {
				samples.push(avgSample);
				sumSqL += leftSample * leftSample;
				sumSqR += rightSample * rightSample;
			}
		};
		if (this.detectedFormat === 'float32') {
			for (let i = 0; i + 8 <= chunk.length; i += 8) {
				acc(chunk.readFloatLE(i), chunk.readFloatLE(i + 4));
			}
		} else {
			for (let i = 0; i + 4 <= chunk.length; i += 4) {
				acc(chunk.readInt16LE(i) / 32768, chunk.readInt16LE(i + 2) / 32768);
			}
		}
		return { samples, sumSqL, sumSqR };
	}

	calculateAmplitude(samples, dtSec) {
		if (samples.length === 0) return;

		// Calculate RMS amplitude
		let sum = 0;
		for (const sample of samples) {
			if (Number.isFinite(sample)) {
				sum += sample * sample;
			}
		}
		const rms = Math.sqrt(sum / samples.length);

		// Scale and clamp amplitude
		const normalizedAmplitude = Math.min(rms * 15, 1);

		// Smooth the amplitude with the same asymmetric, wall-time
		// normalized ballistics as the bins (analyzeWindow): attack at the
		// configured smoothing, release faster. Waveform and
		// VU render from this envelope, so symmetric smoothing here
		// rounded off transients in those modes.
		const factor =
			normalizedAmplitude > this.smoothedAmplitude
				? this._ballisticStep(this._attackBase, dtSec)
				: this._ballisticStep(this._releaseBase, dtSec);
		const smoothed =
			this.smoothedAmplitude * (1 - factor) + normalizedAmplitude * factor;
		this.smoothedAmplitude = Number.isFinite(smoothed) ? smoothed : 0;
	}

	// Per-channel variant of calculateAmplitude: RMS from the caller's
	// sums of squares over `frames` frames, same ballistics but a fixed
	// VU-reference gain (×5 ≈ 0 VU at −16dBFS RMS; the mono envelope's
	// ×15 saturates anything above RMS 0.067 and maxed the meter at
	// moderate levels). No auto-gain: a VU meter is absolute — the
	// renderer reads these envelopes raw. Independent envelopes — a
	// hard-panned source lights one bar while the other falls to zero.
	calculateChannelAmplitudes(sumSqL, sumSqR, frames, dtSec) {
		if (!frames) return;
		const step = (sumSq, current) => {
			const rms = Math.sqrt(sumSq / frames);
			const normalized = Math.min(rms * 5, 1);
			const factor =
				normalized > current
					? this._ballisticStep(this._attackBase, dtSec)
					: this._ballisticStep(this._releaseBase, dtSec);
			const smoothed = current * (1 - factor) + normalized * factor;
			return Number.isFinite(smoothed) ? smoothed : 0;
		};
		this.smoothedAmplitudeL = step(sumSqL, this.smoothedAmplitudeL);
		this.smoothedAmplitudeR = step(sumSqR, this.smoothedAmplitudeR);
	}

	reset() {
		this.buffer = [];
		this.smoothedBins = new Array(this.numBins).fill(0);
		this.smoothedAmplitude = 0;
		this.smoothedAmplitudeL = 0;
		this.smoothedAmplitudeR = 0;
		this.detectedFormat = 'int16';
		this.sampleRate = 44100;
		this._lastProcessAt = null;
		this.updateQualitySettings();
	}
}

function makeHann(size) {
	return Array.from(
		{ length: size },
		(_, n) => 0.5 * (1 - Math.cos((2 * Math.PI * n) / (size - 1))),
	);
}

function maxAbs(samples) {
	let max = 0;
	for (let i = 0; i < samples.length; i++) {
		const abs = Math.abs(samples[i]);
		if (abs > max) max = abs;
	}
	return max;
}
