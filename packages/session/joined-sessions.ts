import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { SavedNetwork } from "./network-settings"

/** The network keeps a peer for 30 days; a session not used for as long doesn't come back by itself. */
const KEPT_MS = 30 * 24 * 60 * 60 * 1000

/**
 * Which sessions are in a network, and in which one. A harness can stop an adapter and start it
 * again, when it restarts or updates itself, while the session stays open in front of the user:
 * the adapter that is started next finds here that the session was in a network.
 * One file for each session, so sessions that write at the same time don't undo each other.
 */
export class JoinedSessions {
	private readonly dir: string

	/** `stateDir` is the folder of the adapter, the one its NetworkSettings are in. */
	constructor(stateDir: string) {
		this.dir = join(stateDir, "sessions")
	}

	remember(sessionId: string, network: SavedNetwork): void {
		mkdirSync(this.dir, { recursive: true, mode: 0o700 })
		// Like network.json: whoever can read the invite can join.
		writeFileSync(this.file(sessionId), JSON.stringify(network) + "\n", { mode: 0o600 })
		this.dropOld()
	}

	networkOf(sessionId: string): SavedNetwork | undefined {
		try {
			const file = this.file(sessionId)
			if (Date.now() - statSync(file).mtimeMs > KEPT_MS) return undefined
			const { origin, invite, name } = JSON.parse(readFileSync(file, "utf8")) as Partial<SavedNetwork>
			return typeof origin === "string" && typeof invite === "string" ? { origin, invite, name } : undefined
		} catch {
			return undefined
		}
	}

	forget(sessionId: string): void {
		rmSync(this.file(sessionId), { force: true })
	}

	private dropOld(): void {
		for (const name of readdirSync(this.dir)) {
			const file = join(this.dir, name)
			const at = statSync(file, { throwIfNoEntry: false })?.mtimeMs
			if (at !== undefined && Date.now() - at > KEPT_MS) rmSync(file, { force: true })
		}
	}

	/** The id comes from the harness; nothing in it may lead out of the folder. */
	private file(sessionId: string): string {
		return join(this.dir, `${encodeURIComponent(sessionId).replace(/\./g, "%2E")}.json`)
	}
}
