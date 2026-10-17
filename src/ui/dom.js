// Element helper bound to a document (each UI module gets its own).
export function makeEl(document) {
	return (tag, cls, text) => {
		const node = document.createElement(tag);
		if (cls) node.className = cls;
		if (text != null) node.textContent = text;
		return node;
	};
}
