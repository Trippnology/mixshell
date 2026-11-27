// Shared Y/N toast prompt (issues/053): other keys leave the question up and
// fall through, so global shortcuts (playback, quit) keep working.
export function createConfirm({ showMessage, hideMessage }) {
	let pending = null;

	function ask(question, onYes, onNo) {
		pending = { onYes, onNo };
		showMessage(question, { sticky: true });
	}

	function key(e) {
		if (!pending) return false;
		const answer = e.key;
		const yes = answer === 'y' || answer === 'Y';
		const no =
			answer === 'n' ||
			answer === 'N' ||
			answer === 'Escape' ||
			answer === 'Enter';
		if (!yes && !no) return false;
		const { onYes, onNo } = pending;
		pending = null;
		if (yes) onYes();
		else onNo();
		return true;
	}

	function cancel() {
		pending = null;
		hideMessage();
	}

	return { ask, key, cancel, isOpen: () => Boolean(pending) };
}
