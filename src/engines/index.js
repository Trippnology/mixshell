import { FFmpegEngine } from './ffmpeg.js';

// Engine factory, keyed on the audioEngine config value. Only 'ffmpeg'
// exists; unknown values fall back to it (issues/021 adds 'webaudio').
export function createAudioEngine(name) {
	void name;
	return new FFmpegEngine();
}
