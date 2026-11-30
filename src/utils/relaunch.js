import { spawn as nodeSpawn } from 'node:child_process';
import { isatty as nodeIsatty } from 'node:tty';

// Native code in the player's process writes to stderr behind JavaScript's
// back: the `speaker` binding's mpg123 output warns about every buffer
// underflow on CoreAudio (about 60 lines a second while paused), and ALSA
// complains per track on Linux. On a terminal those lines land on top of
// the TUI, and the engine cannot know to repaint them.
//
// So when stderr is a terminal, src/launch.js runs the player as a child
// whose stderr is a pipe. This process keeps the last of what the child
// wrote and prints it only if the child fails; the child owns the terminal
// for everything else.

// Enough for a Node crash report behind a run of repeated warnings.
const TAIL_BYTES = 16 * 1024;
// Ctrl-C in the UI is the engine's own exit, not a failure.
const QUIET_CODES = new Set([0, 130]);
const FORWARDED = ['SIGINT', 'SIGTERM', 'SIGHUP'];

// A `2>file` the user made is left alone, and so is Windows, where nothing
// native writes to stderr and this has not been run.
export function shouldRelaunch({
	platform = process.platform,
	isatty = nodeIsatty,
} = {}) {
	return platform !== 'win32' && isatty(2);
}

// The end of a stream, with each run of identical lines folded into one.
export function createTail(limit = TAIL_BYTES) {
	let text = '';
	return {
		push(chunk) {
			text = `${text}${chunk}`.slice(-limit);
		},
		text() {
			const out = [];
			let run = 0;
			const lines = text.replace(/\n$/, '').split('\n');
			lines.forEach((line, index) => {
				run++;
				if (line === lines[index + 1]) return;
				out.push(run > 1 ? `${line} (×${run})` : line);
				run = 0;
			});
			return text ? `${out.join('\n')}\n` : '';
		},
	};
}

// Runs `script` as the player and ends this process the way it ended.
export function relaunch({
	script,
	args = process.argv.slice(2),
	spawn = nodeSpawn,
	proc = process,
} = {}) {
	const child = spawn(proc.execPath, [...proc.execArgv, script, ...args], {
		stdio: ['inherit', 'inherit', 'pipe'],
	});
	const tail = createTail();
	child.stderr.setEncoding('utf8');
	child.stderr.on('data', (chunk) => tail.push(chunk));

	// The terminal signals the whole foreground group, so the child has
	// usually had these already: a `kill` aimed at this process alone is
	// what needs passing on. Ctrl-Z needs nothing — the engine stops the
	// group, this process included, and the shell continues both.
	const forward = (signal) => child.kill(signal);
	for (const signal of FORWARDED) proc.on(signal, forward);

	let finished = false;
	const finish = (code, signal) => {
		if (finished) return;
		finished = true;
		for (const name of FORWARDED) proc.off(name, forward);
		if (signal || !QUIET_CODES.has(code)) proc.stderr.write(tail.text());
		// Die of the same signal, so the shell reports what happened.
		if (signal) proc.kill(proc.pid, signal);
		else proc.exit(code ?? 1);
	};
	child.on('error', (error) => {
		tail.push(`${error?.message ?? error}\n`);
		finish(1, null);
	});
	// 'close', not 'exit': the pipe has been read to its end.
	child.on('close', finish);
	return child;
}
