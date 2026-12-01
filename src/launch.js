#!/usr/bin/env node

// Entry point. Keeps native stderr output off the TUI by running the
// player (src/index.js) as a child — see src/utils/relaunch.js.
import { fileURLToPath } from 'node:url';

import { relaunch, shouldRelaunch } from './utils/relaunch.js';

if (shouldRelaunch()) {
	relaunch({ script: fileURLToPath(new URL('./index.js', import.meta.url)) });
} else {
	await import('./index.js');
}
