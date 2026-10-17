// Reusable sub-screen tab row (issues/024): the pattern the Library panel
// introduced — a static row of buttons like the header tabs, click or the
// [ / ] keys switching between the views of one panel. render() keeps the
// .active class in step; onChange fires with the new index.
export function createSubtabs({ views, el, mount, onChange }) {
	let index = 0;

	const buttons = views.map((view, i) => {
		const sub = el('button', 'subtab', view.label);
		sub.dataset.view = view.key;
		sub.addEventListener('click', () => set(i));
		mount.appendChild(sub);
		return sub;
	});

	function set(i) {
		index = (i + views.length) % views.length;
		onChange(index);
	}

	return {
		render: () => {
			const key = views[index].key;
			buttons.forEach((sub) => {
				sub.classList.toggle('active', sub.dataset.view === key);
			});
		},
		active: () => index,
		cycle: (delta) => set(index + delta),
	};
}
