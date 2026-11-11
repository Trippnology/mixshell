import assert from 'node:assert';

import {
	detectGraphicsEnv,
	graphicsLabel,
} from '../src/utils/terminalGraphics.js';

describe('detectGraphicsEnv', () => {
	it('detects kitty via window id', () => {
		assert.deepStrictEqual(detectGraphicsEnv({ KITTY_WINDOW_ID: '4' }), {
			env: 'kitty',
			note: null,
		});
	});
	it('detects kitty via pid', () => {
		assert.deepStrictEqual(detectGraphicsEnv({ KITTY_PID: '42' }), {
			env: 'kitty',
			note: null,
		});
	});
	it('detects kitty via TERM', () => {
		assert.deepStrictEqual(detectGraphicsEnv({ TERM: 'xterm-kitty' }), {
			env: 'kitty',
			note: null,
		});
	});
	it('detects ghostty via resources dir', () => {
		assert.deepStrictEqual(detectGraphicsEnv({ GHOSTTY_RESOURCES_DIR: '/x' }), {
			env: 'ghostty',
			note: null,
		});
	});
	it('detects ghostty via TERM', () => {
		assert.deepStrictEqual(detectGraphicsEnv({ TERM: 'xterm-ghostty' }), {
			env: 'ghostty',
			note: null,
		});
	});
	it('tmux wins and carries the passthrough note', () => {
		assert.deepStrictEqual(
			detectGraphicsEnv({
				TMUX: '/tmp/tmux-0/default,1,0',
				KITTY_WINDOW_ID: '4',
			}),
			{
				env: 'tmux',
				note: 'kitty graphics needs allow-passthrough',
			},
		);
	});
	it('nothing detected', () => {
		assert.deepStrictEqual(detectGraphicsEnv({ TERM: 'xterm-256color' }), {
			env: null,
			note: null,
		});
	});
	it('empty environment', () => {
		assert.deepStrictEqual(detectGraphicsEnv({}), { env: null, note: null });
	});
});

describe('graphicsLabel', () => {
	it('plain label when no capable terminal is detected', () => {
		assert.strictEqual(
			graphicsLabel({ TERM: 'xterm-256color' }),
			'auto (env: none detected)',
		);
	});
	it('names the terminal', () => {
		assert.strictEqual(
			graphicsLabel({ KITTY_WINDOW_ID: '4' }),
			'auto (env: kitty)',
		);
	});
	it('appends the tmux passthrough note', () => {
		assert.strictEqual(
			graphicsLabel({ TMUX: '/tmp/tmux-0/default,1,0' }),
			'auto (env: tmux — kitty graphics needs allow-passthrough)',
		);
	});
});
