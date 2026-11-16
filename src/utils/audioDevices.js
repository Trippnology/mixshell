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

// Probe runner: unlike the enumeration pass, the probe needs stderr (the
// discriminator lives there), and forces the C locale so the error text it
// matches is locale-independent.
const probeRun = (cmd, args) =>
	execFileP(cmd, args, {
		timeout: RUN_TIMEOUT_MS,
		env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
	});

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

async function linuxDevices(run, probe) {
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
	// issues/047: drop devices the speaker backend cannot open — a broken
	// `pulse:` PCM (missing pulseaudio-alsa) or unplugged hardware would
	// otherwise print raw ALSA errors onto the TUI on every play attempt.
	// Nothing passes (no working audio stack at all): keep the unfiltered
	// list — an unusable picker hides less than an empty one, and the
	// Player's runtime fallback still guards playback.
	const usable = await Promise.all(devices.map((d) => probe(d.id)));
	const passing = devices.filter((_, i) => usable[i]);
	return passing.length ? passing : devices;
}

// One enumeration pass. Never throws: a probe failure and an empty result
// are debug lines, never errors. `probe` verifies each candidate device the
// way the speaker backend would open it (issues/047); the default uses a
// real aplay canary, tests inject a fake.
async function probe(platform, run, probeDeviceFn) {
	try {
		let devices = [];
		if (platform === 'linux') {
			devices = await linuxDevices(run, probeDeviceFn);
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
	probe: deviceProbe,
} = {}) {
	const probeDeviceFn = deviceProbe ?? ((id) => probeDevice(id));
	// Custom platform/runner (tests) bypass the cache so injected scenarios
	// never poison it.
	if (platform !== process.platform || run !== defaultRun) {
		return probe(platform, run, probeDeviceFn);
	}
	if (cache) return Promise.resolve(cache);
	cachePromise ??= probe(platform, run, probeDeviceFn).then((devices) => {
		cache = devices;
		return devices;
	});
	return cachePromise;
}

// Device-probe cache: id → boolean. Poisoned at runtime by the Player when
// the speaker backend itself fails to open an enumerated device
// (markDeviceBroken).
const probeCache = new Map();

// Open a device the way the speaker backend would — via aplay as an
// out-of-process canary, because the real open happens inside our process,
// where ALSA prints open errors straight to the terminal and ruins the TUI
// (issues/047). /dev/null is never valid WAV data, so aplay always exits
// nonzero; the discriminator is the failure phase: open-phase errors print
// "audio open error" (LC_ALL=C), while a device that opened fine fails
// later with read_header/read error. A missing aplay or a failure with no
// stderr counts as OK — never block a device on an unobservable probe.
// Returns true (usable) / false (broken).
export async function probeDevice(id, { run = probeRun } = {}) {
	if (run === probeRun && probeCache.has(id)) {
		return probeCache.get(id);
	}
	let stderr = '';
	try {
		const result = await run('aplay', ['-D', id, '/dev/null']);
		stderr = result?.stderr ?? '';
	} catch (err) {
		stderr = err?.stderr ?? '';
	}
	const ok = !/audio open error/.test(String(stderr));
	if (!ok) DBG(`audio device probe: ${id} failed: ${String(stderr).trim()}`);
	if (run === probeRun) probeCache.set(id, ok);
	return ok;
}

// Runtime counterpart: the speaker backend failed to open an enumerated
// device (mid-session unplug, suspended sink). Poison the cache so the
// next play() resolves to the system default without re-probing.
export function markDeviceBroken(id) {
	probeCache.set(id, false);
	DBG(`audio device probe: ${id} marked broken (speaker open failure)`);
}

// Clear a poisoned/unusable probe result so the next play() re-probes the
// device — used when the user re-picks it in settings (a replugged device
// heals instead of staying broken until restart).
export function resetDeviceProbe(id) {
	probeCache.delete(id);
	DBG(`audio device probe: ${id} cleared — will re-probe on next play`);
}

// Friendly label for a stored device id; unknown/stale ids (unplugged
// hardware, cache not yet warmed) fall back to null so callers show the
// raw stored string.
export function friendlyDeviceName(id) {
	return cache?.find((d) => d.id === id)?.name ?? null;
}
