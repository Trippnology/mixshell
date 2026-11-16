export function formatTime(seconds) {
	const mins = Math.floor(seconds / 60);
	const secs = Math.floor(seconds % 60);
	return `${mins}:${secs.toString().padStart(2, '0')}`;
}

// Aggregate displays (issues/046 playlist totals): m:ss under an hour,
// h:mm:ss from an hour up — `12:43:11 total`, not `763:31`.
export function formatLongTime(seconds) {
	const total = Math.max(0, Math.round(seconds));
	const hours = Math.floor(total / 3600);
	const mins = Math.floor((total % 3600) / 60);
	const secs = total % 60;
	if (hours > 0) {
		return `${hours}:${mins.toString().padStart(2, '0')}:${secs
			.toString()
			.padStart(2, '0')}`;
	}
	return `${mins}:${secs.toString().padStart(2, '0')}`;
}
