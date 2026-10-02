#!/usr/bin/env node

// Launcher script that redirects stderr to a pipe for filtering
// LAME/MPG123 errors are captured and sent to the child process via IPC

import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Get the main index.js path
const indexJs = join(__dirname, 'index.js');

// Patterns to filter out (LAME/MPG123 errors)
const filterPatterns = [
	/lame/i,
	/LAME/i,
	/mpg123/i,
	/MPG123/i,
	/Error reading.*frame/i,
	/Invalid audio/i,
	/decoder/i,
	/id3\.c/i,
];

// Spawn Node with stderr piped and IPC enabled
const child = spawn(process.execPath, [indexJs, ...process.argv.slice(2)], {
	stdio: ['inherit', 'inherit', 'pipe', 'ipc'], // stdin, stdout, stderr, ipc
	env: { ...process.env, MIXSHELL_PARENT_PID: process.pid },
});

// Handle stderr - filter out LAME/MPG123 errors
child.stderr.on('data', (chunk) => {
	const message = chunk.toString();

	// Check if message matches filter patterns
	const shouldSuppress = filterPatterns.some((pattern) =>
		pattern.test(message),
	);

	if (shouldSuppress) {
		// Send filtered message to child process via IPC
		child.send({ type: 'stderr-filtered', message: message.trim() });
	} else {
		// Pass through non-matching messages
		process.stderr.write(chunk);
	}
});

// Forward messages from child process
child.on('message', (msg) => {
	// Handle any messages from child if needed
});

child.on('error', (err) => {
	console.error('Failed to start application:', err);
	process.exit(1);
});

child.on('exit', (code, signal) => {
	if (signal) {
		// Child crashed (e.g. SIGABRT/SIGSEGV) - don't mask as success
		console.error(`Application terminated abnormally (signal: ${signal})`);
		process.exit(1);
	}
	process.exit(code ?? 0);
});
