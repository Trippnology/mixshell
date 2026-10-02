import { EventEmitter } from 'node:events';
import { appendFile } from 'node:fs';
import { join } from 'node:path';
import { cwd } from 'node:process';
import FFT from 'fft.js';

// Phase 2.2: Quality presets for different performance levels
export const QUALITY_PRESETS = {
	low: { fftSize: 32, maxBars: 16 }, // Fastest, least detail
	medium: { fftSize: 64, maxBars: 32 }, // Balanced
	high: { fftSize: 128, maxBars: 64 }, // Slowest, most detail
};

const DEFAULT_FFT_SIZE = 64; // 32 frequency bins

export class AudioAnalyzer extends EventEmitter {
	constructor(config) {
		super();
		this.config = config;

		// Phase 2.2: Initialize with quality preset from config
		this.fftSize = DEFAULT_FFT_SIZE;
		this.numBins = this.fftSize / 2;
		this.fft = new FFT(this.fftSize);
		this.buffer = [];
		this.smoothedBins = new Array(this.numBins).fill(0);

		this.amplitude = 0;
		this.smoothedAmplitude = 0;

		// Phase 2.2: Get smoothing factor from config
		this.smoothingFactor = this.config?.get('visualizerSmoothing') ?? 0.3;

		// Phase 1.1: Cache format detection to avoid repeated format checks
		this.detectedFormat = null;

		this.processedChunks = 0;

		// Phase 2.2: Apply quality settings on initialization
		this.updateQualitySettings();
	}

	// Phase 2.2: Update quality settings based on config
	updateQualitySettings() {
		const quality = this.config?.get('visualizerQuality') || 'medium';
		const preset = QUALITY_PRESETS[quality] || QUALITY_PRESETS.medium;

		// Only update if quality changed
		if (preset.fftSize !== this.fftSize) {
			this.fftSize = preset.fftSize;
			this.numBins = this.fftSize / 2;
			this.fft = new FFT(this.fftSize);
			this.smoothedBins = new Array(this.numBins).fill(0);
			this.buffer = []; // Clear buffer to prevent size mismatch
		}

		// Update smoothing factor
		this.smoothingFactor = this.config?.get('visualizerSmoothing') ?? 0.3;
	}

	/**
	 * Process audio data chunk
	 * @param {Buffer} chunk - PCM audio data from decoder
	 */
	process(chunk) {
		this.processedChunks++;

		// Convert Buffer to array of samples
		// Phase 1.1: Cache format detection to avoid repeated checks (5-10ms per chunk)
		const samples = [];

		// Detect format only once and cache the result
		if (!this.detectedFormat) {
			let float32Count = 0;
			let int16Count = 0;
			// Test multiple samples to determine format more reliably
			for (let i = 0; i < Math.min(100, chunk.length); i += 4) {
				if (i + 4 <= chunk.length) {
					const floatSample = chunk.readFloatLE(i);
					const intSample = chunk.readInt16LE(i);

					// Float32 samples are typically between -1 and 1
					// Int16 samples are typically between -32768 and 32767
					if (Math.abs(floatSample) <= 2.0 && Number.isFinite(floatSample)) {
						float32Count++;
					}
					if (Math.abs(intSample) > 100 || Math.abs(intSample) < 30000) {
						int16Count++;
					}
				}
			}

			// Choose format based on which has more "valid" samples
			this.detectedFormat = float32Count > int16Count ? 'float32' : 'int16';

			// DEBUG: Log format detection
			if (!this._formatDebugDone) {
				this._formatDebugDone = true;
				const logFile = join(cwd(), 'format-detection-debug.txt');
				const debugInfo = {
					chunkLength: chunk.length,
					firstBytes: Array.from(chunk.slice(0, 20)),
					float32Count: float32Count,
					int16Count: int16Count,
					detectedAs: this.detectedFormat,
				};
				appendFile(logFile, JSON.stringify(debugInfo, null, 2), () => {});
			}
		}

		const useFloat32 = this.detectedFormat === 'float32';

		if (useFloat32) {
			// Read as Float32 (stereo interleaved)
			for (let i = 0; i < chunk.length - 7; i += 8) {
				// 8 bytes for stereo (2 x 4-byte floats)
				const leftSample = chunk.readFloatLE(i);
				const rightSample = chunk.readFloatLE(i + 4);

				// Use average of both channels, filtering out NaN/Infinity
				const avgSample = (leftSample + rightSample) / 2;
				if (Number.isFinite(avgSample)) {
					samples.push(avgSample);
				}
			}
		} else {
			// Read as Int16 (stereo interleaved)
			for (let i = 0; i < chunk.length - 3; i += 4) {
				// 4 bytes for stereo (2 x 16-bit ints)
				const leftSample = chunk.readInt16LE(i);
				const rightSample = chunk.readInt16LE(i + 2);

				// Normalize to [-1, 1] and use average
				const leftNormalized = leftSample / 32768;
				const rightNormalized = rightSample / 32768;
				samples.push((leftNormalized + rightNormalized) / 2);
			}
		}

		// Debug: log first chunk (only if debugging is needed)
		// Commented out to prevent console spam
		/*
		if (this.processedChunks === 1) {
			const firstFew = samples.slice(0, 5);
			console.error('[AudioAnalyzer] First chunk:', chunk.length, 'bytes,', samples.length, 'samples, format:', useFloat32 ? 'Float32' : 'Int16', 'samples:', firstFew.map(s => s.toFixed(4)));
		}
		*/

		// Calculate amplitude (RMS)
		this.calculateAmplitude(samples);

		// Skip silent chunks to avoid wasting CPU on padding frames
		const maxSample = Math.max(...samples.map(Math.abs));
		if (maxSample < 0.01) {
			// Skip this chunk - it's silence or padding
			return;
		}

		// DEBUG ONE TIME: Check what samples we extracted
		if (!this._samplesDebugDone && samples.length > 0) {
			this._samplesDebugDone = true;
			const logFile = join(cwd(), 'samples-debug.txt');
			const debugInfo = {
				detectedFormat: this.detectedFormat,
				samplesLength: samples.length,
				samplesSample: samples.slice(0, 10),
				samplesStats: {
					min: Math.min(...samples),
					max: Math.max(...samples),
					avg: samples.reduce((a, b) => a + b, 0) / samples.length,
					nonZeroCount: samples.filter((v) => v !== 0).length,
				},
			};
			appendFile(logFile, JSON.stringify(debugInfo, null, 2), () => {});
		}

		// Accumulate samples for FFT processing
		this.buffer.push(...samples);

		// Process FFT when we have enough samples
		if (this.buffer.length >= this.fftSize) {
			const fftData = this.buffer.splice(0, this.fftSize);

			// Trim to exact FFT size
			if (fftData.length > this.fftSize) {
				fftData.length = this.fftSize;
			}

			// DEBUG ONE TIME: Check if we have actual audio data
			if (!this._audioDebugDone) {
				this._audioDebugDone = true;
				const logFile = join(cwd(), 'audio-analyzer-debug.txt');
				const debugInfo = {
					fftSize: this.fftSize,
					numBins: this.numBins,
					bufferLength: this.buffer.length,
					fftDataSample: fftData.slice(0, 10),
					fftDataStats: {
						min: Math.min(...fftData),
						max: Math.max(...fftData),
						avg: fftData.reduce((a, b) => a + b, 0) / fftData.length,
						nonZeroCount: fftData.filter((v) => v !== 0).length,
					},
					smoothingFactor: this.smoothingFactor,
				};
				appendFile(logFile, JSON.stringify(debugInfo, null, 2), () => {});
			}

			// Perform FFT
			const out = this.fft.createComplexArray();
			this.fft.realTransform(out, fftData);

			// Extract magnitude of each frequency bin
			const frequencyBins = [];
			for (let i = 0; i < this.numBins; i++) {
				const re = out[i * 2];
				const im = out[i * 2 + 1];
				const magnitude = Math.sqrt(re * re + im * im);
				// Normalize magnitude: divide by fftSize to get proper scaling
				frequencyBins.push(magnitude / this.fftSize);
			}

			// Smooth the frequency bins
			for (let i = 0; i < this.numBins; i++) {
				const smoothed =
					this.smoothedBins[i] * (1 - this.smoothingFactor) +
					frequencyBins[i] * this.smoothingFactor;
				this.smoothedBins[i] = Number.isFinite(smoothed) ? smoothed : 0;
			}

			// Emit analysis results
			const analysisData = {
				frequencyBins: [...this.smoothedBins],
				amplitude: Number.isFinite(this.smoothedAmplitude)
					? this.smoothedAmplitude
					: 0,
			};

			this.emit('analysis', analysisData);
		}
	}

	calculateAmplitude(samples) {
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

		// Smooth the amplitude
		const smoothed =
			this.smoothedAmplitude * (1 - this.smoothingFactor) +
			normalizedAmplitude * this.smoothingFactor;
		this.smoothedAmplitude = Number.isFinite(smoothed) ? smoothed : 0;
	}

	reset() {
		this.buffer = [];
		this.smoothedBins = new Array(this.numBins).fill(0);
		this.amplitude = 0;
		this.smoothedAmplitude = 0;
		this.detectedFormat = null; // Reset format detection cache
		this.processedChunks = 0;
	}
}
