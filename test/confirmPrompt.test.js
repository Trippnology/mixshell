import assert from 'node:assert/strict';

import { createConfirm } from '../src/ui/confirmPrompt.js';

function setup() {
	const messages = [];
	let hidden = 0;
	const confirm = createConfirm({
		showMessage: (text, options) => messages.push({ text, options }),
		hideMessage: () => hidden++,
	});
	return { confirm, messages, hiddenCount: () => hidden };
}

describe('createConfirm', () => {
	it('shows the question sticky and answers yes on y/Y', () => {
		for (const answer of ['y', 'Y']) {
			const { confirm, messages } = setup();
			let yes = 0;
			confirm.ask(
				'Scan now? Y/N',
				() => yes++,
				() => assert.fail('no'),
			);
			assert.equal(messages.at(-1).text, 'Scan now? Y/N');
			assert.deepEqual(messages.at(-1).options, { sticky: true });
			assert.equal(confirm.key({ key: answer }), true);
			assert.equal(yes, 1);
			assert.equal(confirm.isOpen(), false);
		}
	});

	it('declines on n/N/Escape/Enter', () => {
		for (const answer of ['n', 'N', 'Escape', 'Enter']) {
			const { confirm } = setup();
			let no = 0;
			confirm.ask(
				'Scan now? Y/N',
				() => assert.fail('yes'),
				() => no++,
			);
			assert.equal(confirm.key({ key: answer }), true);
			assert.equal(no, 1);
		}
	});

	it('leaves the question up for other keys', () => {
		const { confirm } = setup();
		let answered = 0;
		confirm.ask(
			'Scan now? Y/N',
			() => answered++,
			() => answered++,
		);
		assert.equal(confirm.key({ key: 'q' }), false);
		assert.equal(confirm.key({ key: 'ArrowDown' }), false);
		assert.equal(answered, 0);
		assert.equal(confirm.isOpen(), true);
		assert.equal(confirm.key({ key: 'y' }), true);
	});

	it('cancel clears the question and hides the toast', () => {
		const { confirm, hiddenCount } = setup();
		confirm.ask(
			'Scan now? Y/N',
			() => assert.fail('yes'),
			() => assert.fail('no'),
		);
		confirm.cancel();
		assert.equal(confirm.isOpen(), false);
		assert.equal(hiddenCount(), 1);
		assert.equal(confirm.key({ key: 'y' }), false);
	});
});
