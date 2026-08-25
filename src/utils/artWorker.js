import { parentPort } from "node:worker_threads";
import { convertToRuns } from "./img2ascii.js";

parentPort.on("message", ({ id, data, size, charset }) => {
	convertToRuns(data, size, charset)
		.then((art) => parentPort.postMessage({ id, ok: true, art }))
		.catch((err) =>
			parentPort.postMessage({
				id,
				ok: false,
				error: err?.message || String(err),
			}),
		);
});
