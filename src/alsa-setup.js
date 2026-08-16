// Must be the first import in index.js: sets ALSA_CONFIG_PATH before any
// module (e.g. `speaker`) loads native ALSA bindings. The `speaker` binding
// opens the ALSA "default" device at module load time; on systems where
// "default" is broken (e.g. card 0 is a capture-only USB camera), that probe
// crashes with an ALSA assertion. Routing default through PulseAudio fixes it.
// Skipped when the user provides an explicit ALSA_CONFIG_PATH.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

if (process.platform === 'linux' && !process.env.ALSA_CONFIG_PATH) {
	const conf = fileURLToPath(new URL('./alsa-pulse.conf', import.meta.url));
	if (existsSync(conf)) {
		process.env.ALSA_CONFIG_PATH = conf;
	}
}
