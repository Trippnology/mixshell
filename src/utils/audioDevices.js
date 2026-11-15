import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { DBG } from './debug.js';

// Output device enumeration (issues/042). The `speaker` backend has no
// enumeration API, so this shells out to per-platform tools with a timeout.
// Reality check against speaker's bundled mpg123 output modules (verified in
// node_modules/speaker/deps/mpg123/src/output at implementation time):
//   - Linux (alsa.c): `snd_pcm_open` receives `ao->device` verbatim — full
//     ALSA device strings work, so this is the only platform where picking a
//     device actually takes effect. Sources: `pactl list sinks` (PulseAudio/
//     PipeWire — mapped to `pulse:<sink-name>` strings) merged with
//     `aplay -l` (`hw:CARD=x,DEV=n` strings), the latter standing in alone
//     on bare-ALSA systems where pactl is absent.
//   - macOS (coreaudio.c): the module never reads `ao->device` — any device
//     string is silently ignored, so `system_profiler SPAudioDataType`
//     listing would only feed a broken picker. Documented default-only
//     instead of shipping one (issues/042 reality check).
//   - Windows (win32.c): matches the device against waveOut `szPname`
//     (31-char truncated) and falls back to WaveMapper (= default) on no
//     match. PowerShell CIM (`Win32_SoundDevice`) exposes PnP hardware
//     names, not szPname, so no speaker-valid string is obtainable without
//     native deps. Documented default-only.
// Enumeration failure or an empty result is a debug line, never an error.

const RUN_TIMEOUT_MS = 3000;

const execFileP = promisify(execFile);
const defaultRun = (cmd, args) =>
	execFileP(cmd, args, { timeout: RUN_TIMEOUT_MS }).then((r) => r.stdout);

// `pactl list sinks` (long form): the only pactl output that carries the
// friendly Description next to the technical Name. Each sink block starts
// at "Sink #<n>" and carries one Name: and one Description: line.
export function parsePactlSinks(stdout) {
	const devices = [];
	let name = null;
	let description = null;
	const flush = () => {
		if (name !== null) {
			devices.push({ id: `pulse:${name}`, name: description || name });
		}
		name = null;
		description = null;
	};
	for (const line of stdout.split('\n')) {
		if (/^Sink #/.test(line)) {
			flush();
			continue;
		}
		const nameMatch = line.match(/^\s*Name:\s*(.+)$/);
		if (nameMatch && name === null) name = nameMatch[1].trim();
		const descMatch = line.match(/^\s*Description:\s*(.+)$/);
		if (descMatch && description === null) description = descMatch[1].trim();
	}
	flush();
	return devices;
}

// `aplay -l` lines look like:
//   card 0: PCH [HDA Intel PCH], device 0: ALC1220 Analog [ALC1220 Analog]
// The CARD=…,DEV=… form is used because card short names can contain spaces
// (which the positional `hw:PCH,0` form would split on).
const APLAY_LINE =
	/^card (\d+): ([^:]+?) \[(.+?)\], device (\d+): (.+?)(?: \[(.+?)\])?$/;

export function parseAplayL(stdout) {
	const devices = [];
	for (const line of stdout.split('\n')) {
		const match = line.match(APLAY_LINE);
		if (!match) continue;
		const [, , cardName, cardDesc, devNum, devName, devDesc] = match;
		devices.push({
			id: `hw:CARD=${cardName.trim()},DEV=${devNum}`,
			name: `${(devDesc || devName).trim()} (${cardDesc.trim()})`,
		});
	}
	return devices;
}

async function linuxDevices(run) {
	const devices = [];
	try {
		devices.push(...parsePactlSinks(await run('pactl', ['list', 'sinks'])));
	} catch {
		// No pactl (bare ALSA) — the aplay pass below stands in.
	}
	try {
		devices.push(...parseAplayL(await run('aplay', ['-l'])));
	} catch {
		// No aplay either — keep whatever pactl produced.
	}
	return devices;
}

// One enumeration pass. Never throws: a probe failure and an empty result
// are debug lines, never errors.
async function probe(platform, run) {
	try {
		let devices = [];
		if (platform === 'linux') {
			devices = await linuxDevices(run);
		} else if (platform === 'darwin') {
			DBG(
				'audio devices: speaker CoreAudio backend ignores device strings — default output only',
			);
		} else if (platform === 'win32') {
			DBG(
				'audio devices: speaker winmm backend needs waveOut szPname (not enumerable without native deps) — default output only',
			);
		} else {
			DBG(
				`audio devices: no enumeration for platform ${platform} — default output only`,
			);
		}
		if (!devices.length) {
			DBG('audio devices: none detected — default output only');
		}
		return devices;
	} catch (err) {
		DBG(`audio device enumeration failed: ${err?.message ?? err}`);
		return [];
	}
}

// Session cache: device lists are stable within a run, and the settings row
// reads the cache synchronously for friendly labels.
let cache = null;
let cachePromise = null;

export function listOutputDevices({
	platform = process.platform,
	run = defaultRun,
} = {}) {
	// Custom platform/runner (tests) bypass the cache so injected scenarios
	// never poison it.
	if (platform !== process.platform || run !== defaultRun) {
		return probe(platform, run);
	}
	if (cache) return Promise.resolve(cache);
	cachePromise ??= probe(platform, run).then((devices) => {
		cache = devices;
		return devices;
	});
	return cachePromise;
}

// Friendly label for a stored device id; unknown/stale ids (unplugged
// hardware, cache not yet warmed) fall back to null so callers show the
// raw stored string.
export function friendlyDeviceName(id) {
	return cache?.find((d) => d.id === id)?.name ?? null;
}
