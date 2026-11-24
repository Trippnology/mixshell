import { spawn as nodeSpawn } from 'node:child_process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import { DBG } from '../utils/debug.js';
import { buildMetadata } from './mpris.js';

// Media keys on macOS (issues/048) — the non-Linux counterpart of MPRIS.
// Node has no binding for Now Playing, so a helper process owns the OS API
// (src/mediakeys/macos-nowplaying.js, plain JXA run by the in-box
// `osascript`) and talks newline-delimited JSON over stdio:
//
//   MixShell → helper  {"type":"state", ...buildState()}
//   helper → MixShell  {"type":"ready"}
//                     {"type":"error","message":"..."}   (then exits)
//                     {"type":"command","name":"play|pause|toggle|stop|next|previous"}
//                     {"type":"seek","position":<seconds>}
//
// All player logic stays here; the helper only mirrors the last state.
// Like startMpris(): opt-in via config `mediaKeys`, never blocks startup and
// every failure path logs one debug line and returns null. Windows (SMTC) has
// no helper yet — issues/048 keeps the research notes.
const HELPER_COMMAND = '/usr/bin/osascript';
const HELPER_ARGS = [
	'-l',
	'JavaScript',
	fileURLToPath(new URL('../mediakeys/macos-nowplaying.js', import.meta.url)),
];
// Generous: `osascript` loading two frameworks from a cold cache is slow.
const READY_TIMEOUT_MS = 20_000;

const COMMANDS = {
	play: 'play',
	pause: 'pause',
	toggle: 'togglePlayPause',
	stop: 'stop',
	next: 'next',
	previous: 'previous',
};

// Pure snapshot of what the OS surfaces show — same metadata source as the
// MPRIS `Metadata` property (`buildMetadata()`). Exported for tests.
export function buildState(player, playlist) {
	const meta = buildMetadata(
		player.metadata,
		playlist.current,
		playlist.currentIndex,
	);
	const tagged = Number(meta.lengthUs) / 1e6;
	return {
		type: 'state',
		status: player.isPlaying
			? player.isPaused
				? 'paused'
				: 'playing'
			: 'stopped',
		position: Number(player.position) || 0,
		// Tags win; the engine's figure fills in when tags carry no duration.
		duration: tagged > 0 ? tagged : Number(player.duration) || 0,
		title: meta.title,
		artist: meta.artists.join(', '),
		album: meta.album,
	};
}

const parseLine = (line) => {
	try {
		const message = JSON.parse(line);
		return message && typeof message === 'object' ? message : null;
	} catch {
		return null;
	}
};

// Resolves once the helper reports in, fails or exits. Every other line goes
// to `onMessage` as it arrives — including any that shared a read with
// `ready`, before the caller could listen for itself.
function waitForReady(child, timeoutMs, onMessage) {
	return new Promise((resolve) => {
		const lines = readline.createInterface({ input: child.stdout });
		let stderr = '';
		let settled = false;
		const finish = (result) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			child.off('exit', onExit);
			child.off('error', onError);
			if (!result.ok) lines.off('line', onLine);
			resolve({ lines, stderr, ...result });
		};
		const onLine = (line) => {
			const message = parseLine(line);
			if (message?.type === 'ready') finish({ ok: true });
			else if (message?.type === 'error')
				finish({ ok: false, reason: message.message });
			else if (message) onMessage(message);
		};
		const onExit = (code) =>
			finish({ ok: false, reason: `exited with code ${code}` });
		const onError = (error) => finish({ ok: false, reason: error.message });
		const timer = setTimeout(
			() => finish({ ok: false, reason: 'no ready signal', timeout: true }),
			timeoutMs,
		);

		child.stderr.setEncoding('utf8');
		child.stderr.on('data', (chunk) => {
			stderr = `${stderr}${chunk}`.slice(-600);
		});
		lines.on('line', onLine);
		child.on('exit', onExit);
		child.on('error', onError);
	});
}

export async function startMediaKeys({
	player,
	playlist,
	enabled = true,
	platform = process.platform,
	spawn = nodeSpawn,
	readyTimeoutMs,
}) {
	if (!enabled) {
		DBG('mediakeys: off (config `mediaKeys` is false)');
		return null;
	}
	// Linux media keys ride MPRIS (startMpris); don't claim them twice.
	if (platform === 'linux') {
		DBG('mediakeys: skipped (linux uses MPRIS)');
		return null;
	}
	if (platform !== 'darwin') {
		DBG(`mediakeys: skipped (unsupported platform ${platform})`);
		return null;
	}

	// One guarded player call: nothing the helper sends may reach the player
	// uncaught, sync or async.
	const call = (method, argument) => {
		try {
			Promise.resolve(player[method](argument)).catch(() => {});
		} catch {}
	};
	const onMessage = (message) => {
		if (message.type === 'command' && COMMANDS[message.name])
			call(COMMANDS[message.name]);
		else if (
			message.type === 'seek' &&
			Number.isFinite(Number(message.position))
		)
			call('seek', Number(message.position));
	};
	const child = spawn(HELPER_COMMAND, HELPER_ARGS, {
		stdio: ['pipe', 'pipe', 'pipe'],
	});
	// A dead pipe must never surface as an unhandled stream error.
	child.stdin.on('error', () => {});
	child.stdout.on('error', () => {});
	child.stderr.on('error', () => {});

	const { ok, reason, timeout, stderr, lines } = await waitForReady(
		child,
		readyTimeoutMs ?? READY_TIMEOUT_MS,
		onMessage,
	);
	if (!ok) {
		lines.close();
		child.kill();
		// One loggable line: the helper's stderr tail, whitespace collapsed.
		const detail = stderr.trim().slice(-300).replace(/\s+/g, ' ');
		DBG(
			`mediakeys: helper ${reason}${detail ? ` — ${detail}` : ''}${timeout ? ' (timed out)' : ''} — disabled`,
		);
		return null;
	}

	const send = (message) => {
		if (child.stdin.writable) child.stdin.write(`${JSON.stringify(message)}\n`);
	};
	// State out: a full snapshot on every player event. Now Playing advances
	// its scrubber from the playback rate; the 1 Hz `timeUpdate` only
	// corrects drift.
	const pushAll = () => send(buildState(player, playlist));
	const events = [
		'play',
		'pause',
		'resume',
		'stop',
		'metadataUpdate',
		'seek',
		'timeUpdate',
	];
	// Listeners live until the process exits — that closes the pipe, and the
	// helper exits on EOF. close() is for tests.
	for (const event of events) player.on(event, pushAll);
	child.on('exit', (code) =>
		DBG(
			`mediakeys: helper exited with code ${code} — media keys off until restart`,
		),
	);
	child.on('error', (error) =>
		DBG(`mediakeys: helper error: ${error?.message}`),
	);

	DBG(`mediakeys: helper ready (${HELPER_COMMAND})`);
	pushAll();

	let closed = false;
	return {
		close() {
			if (closed) return;
			closed = true;
			for (const event of events) player.off(event, pushAll);
			lines.close();
			child.stdin.end();
			// Give the helper a moment to drop its OS session on EOF.
			setTimeout(() => child.kill(), 2000).unref();
		},
	};
}
