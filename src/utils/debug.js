import { appendFileSync } from 'node:fs';

export const DBG = (msg) => {
	if (process.env.MIXSHELL_DEBUG_FILE) {
		appendFileSync(process.env.MIXSHELL_DEBUG_FILE, `${Date.now()} ${msg}\n`);
	}
};
