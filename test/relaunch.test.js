import assert from 'node:assert';
import { EventEmitter } from 'node:events';

import { createTail, relaunch, shouldRelaunch } from '../src/utils/relaunch.js';

function fakeProc() {
	const proc = new EventEmitter();
	const written = [];
	return Object.assign(proc, {
		execPath: '/usr/bin/node',
		execArgv: ['--no-warnings'],
		pid: 42,
		written,
		exits: [],
		kills: [],
		stderr: { write: (text) => written.push(text) },
		exit: (code) => proc.exits.push(code),
		kill: (pid, signal) => proc.kills.push([pid, signal]),
	});
}

function launch() {
	const proc = fakeProc();
	const child = new EventEmitter();
	child.stderr = Object.assign(new EventEmitter(), { setEncoding() {} });
	child.signals = [];
	child.kill = (signal) => child.signals.push(signal);
	const spawned = [];
	relaunch({
		script: '/app/index.js',
		args: ['-d', '/music'],
		spawn: (...call) => {
			spawned.push(call);
			return child;
		},
		proc,
	});
	return { proc, child, spawned };
}

describe('shouldRelaunch', () => {
	it('only when stderr is a terminal, and never on Windows', () => {
		const tty = { isatty: (fd) => fd === 2 };
		assert.strictEqual(shouldRelaunch({ platform: 'darwin', ...tty }), true);
		assert.strictEqual(shouldRelaunch({ platform: 'win32', ...tty }), false);
		assert.strictEqual(
			shouldRelaunch({ platform: 'linux', isatty: () => false }),
			false,
		);
	});
});

describe('createTail', () => {
	it('folds runs of identical lines', () => {
		const tail = createTail();
		tail.push('warn\nwarn\nwa');
		tail.push('rn\nError: boom\n    at x\n');
		assert.strictEqual(tail.text(), 'warn (×3)\nError: boom\n    at x\n');
	});

	it('keeps only the end', () => {
		const tail = createTail(8);
		tail.push('0123456789\nlast\n');
		assert.strictEqual(tail.text(), '89\nlast\n');
	});

	it('is empty when nothing was written', () => {
		assert.strictEqual(createTail().text(), '');
	});
});

describe('relaunch', () => {
	it('runs the script with the same node, flags and arguments', () => {
		const { spawned } = launch();
		assert.deepEqual(spawned, [
			[
				'/usr/bin/node',
				['--no-warnings', '/app/index.js', '-d', '/music'],
				{ stdio: ['inherit', 'inherit', 'pipe'] },
			],
		]);
	});

	it('swallows stderr and passes a clean exit through', () => {
		const { proc, child } = launch();
		child.stderr.emit('data', 'warning: buffer underflow\n');
		child.emit('close', 0, null);

		assert.deepEqual(proc.written, []);
		assert.deepEqual(proc.exits, [0]);
	});

	it('stays quiet on the Ctrl-C exit', () => {
		const { proc, child } = launch();
		child.stderr.emit('data', 'warning: buffer underflow\n');
		child.emit('close', 130, null);

		assert.deepEqual(proc.written, []);
		assert.deepEqual(proc.exits, [130]);
	});

	it('prints what the child wrote when it fails', () => {
		const { proc, child } = launch();
		child.stderr.emit('data', 'warn\nwarn\nError: boom\n');
		child.emit('close', 1, null);

		assert.deepEqual(proc.written, ['warn (×2)\nError: boom\n']);
		assert.deepEqual(proc.exits, [1]);
	});

	it('dies of the signal the child died of', () => {
		const { proc, child } = launch();
		child.emit('close', null, 'SIGTERM');

		assert.deepEqual(proc.kills, [[42, 'SIGTERM']]);
		assert.deepEqual(proc.exits, []);
		// Its own handler is gone, or the signal would be forwarded again.
		assert.strictEqual(proc.listenerCount('SIGTERM'), 0);
	});

	it('forwards a signal sent to it alone', () => {
		const { proc, child } = launch();
		proc.emit('SIGTERM', 'SIGTERM');
		proc.emit('SIGHUP', 'SIGHUP');

		assert.deepEqual(child.signals, ['SIGTERM', 'SIGHUP']);
	});

	it('reports a child that could not start', () => {
		const { proc, child } = launch();
		child.emit('error', new Error('spawn ENOENT'));

		assert.deepEqual(proc.written, ['spawn ENOENT\n']);
		assert.deepEqual(proc.exits, [1]);
	});
});
