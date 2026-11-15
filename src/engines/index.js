import { FFmpegEngine } from './ffmpeg.js';
import { WebAudioEngine } from './webaudio.js';

// Engine factory, keyed on the audioEngine config value. Unknown values
// fall back to ffmpeg. Importing webaudio.js is safe on every platform —
// the optional native binding (`node-web-audio-api`) is only resolved when
// the engine first plays, and a missing module surfaces as an 'error' event
// on that play, never at construction (issues/021).
export function createAudioEngine(name, { device } = {}) {
	if (name === 'webaudio') {
		return new WebAudioEngine({ device });
	}
	return new FFmpegEngine({ device });
}
