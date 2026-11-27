// A test run must never touch the real state directory (config.json,
// session.json, library.db). src/constants.js resolves STATE_DIR from
// MIXSHELL_DIR as it is imported, so mocha loads this file before any
// spec (.mocharc.json `file`) and every test sees a throwaway directory.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const stateDir = mkdtempSync(join(tmpdir(), 'mixshell-test-'));
// Always overridden: an exported MIXSHELL_DIR may point at real state.
process.env.MIXSHELL_DIR = stateDir;

process.on('exit', () => {
	try {
		rmSync(stateDir, { recursive: true, force: true });
	} catch {
		// A file still held open (an unclosed library.db on Windows) must
		// not fail the run; the OS clears its temp directory later.
	}
});
