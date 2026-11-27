import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { SESSION_FILE } from '../constants.js';
import { DBG } from '../utils/debug.js';

// Read the stored position: an unconsumed pendingResume (session restored
// but the track was never started) beats the engine's byte counter, which
// is 0 until the first play. An explicit position wins over both — the
// trackChanged autosave passes 0 because the engine's counter still holds
// the previous track's offset at that moment.
function currentPosition(player, override = null) {
	if (override !== null) return override;
	if (player.pendingResume) {
		return player.pendingResume.position;
	}
	return player.position;
}

// Snapshot the listening session. Failures debug-log only — a session save
// must never take the player down (issues/026 posture).
export function saveSession(
	{ player, playlist, position = null },
	file = SESSION_FILE,
) {
	try {
		const session = {
			tracks: playlist.tracks.map((track) => ({
				path: track.path,
				name: track.name,
			})),
			currentIndex: playlist.currentIndex,
			position: currentPosition(player, position),
			shuffle: playlist.shuffle,
			repeat: playlist.repeat,
		};
		writeFileSync(file, `${JSON.stringify(session, null, 2)}\n`);
	} catch (error) {
		DBG(`session save failed: ${error?.message ?? error}`);
	}
}

// Load the last session into playlist/player without starting playback.
// Returns true on a usable session. Missing, corrupt, or wholly-dead
// sessions fall back to today's defaults; files that no longer exist are
// dropped here with a debug count and an optional onDropped(count) callback
// (issues/027, :063).
export function restoreSession(
	{ player, playlist, onDropped },
	file = SESSION_FILE,
) {
	try {
		if (!existsSync(file)) return false;

		const data = JSON.parse(readFileSync(file, 'utf8'));
		if (!Array.isArray(data.tracks) || data.tracks.length === 0) {
			return false;
		}

		const alive = data.tracks.filter(
			(track) => track.path && existsSync(track.path),
		);
		if (alive.length === 0) {
			DBG('session restore: no track files remain, skipping');
			return false;
		}
		const dropped = data.tracks.length - alive.length;

		// Fold the stored index down onto the surviving list (out-of-range
		// or dead current track → -1, selecting none).
		const currentIndex = Number.isInteger(data.currentIndex)
			? alive.findIndex(
					(track) => track.path === data.tracks[data.currentIndex]?.path,
				)
			: -1;

		playlist.restoreSession({
			tracks: alive,
			currentIndex,
			shuffle: Boolean(data.shuffle),
			repeat: data.repeat,
		});
		if (dropped > 0) {
			DBG(`session restore: dropped ${dropped} missing file(s)`);
			onDropped?.(dropped);
		}

		const track = playlist.current;
		const position = Number(data.position);
		if (track && Number.isFinite(position) && position > 0) {
			player.pendingResume = { path: track.path, position };
		}
		return true;
	} catch (error) {
		DBG(`session restore failed: ${error?.message ?? error}`);
		return false;
	}
}
