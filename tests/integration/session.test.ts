import { afterAll, beforeAll, expect, test } from "@rstest/core"
import { mkdtempSync } from "node:fs"
import { Server } from "node:http"
import { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createApp } from "src/app"
import { initNetworkModule, resolveNetworkModule } from "src/network-module"
import { AgentSession, Inbox, inboxTools, NetworkSettings, networkTools } from "../../packages/session/index"

let server: Server
let origin: string

beforeAll(async () => {
	initNetworkModule()
	server = createApp()
	await new Promise<void>((resolve) => server.listen(0, resolve))
	origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(async () => {
	await Promise.all(sessions.map((session) => session.leave(false)))
	await new Promise((resolve) => server.close(resolve))
})

const sessions: AgentSession<Inbox>[] = []
function session(name: string, settings = new NetworkSettings(mkdtempSync(join(tmpdir(), "mozaik-session-")))) {
	const made = new AgentSession({ name, origin, settings, delivery: new Inbox() })
	sessions.push(made)
	return made
}
const call = (on: AgentSession<Inbox>, name: string, args = {}) =>
	[...networkTools(), ...inboxTools].find((tool) => tool.name === name)!.call(on, args)

/** All in one process, as in a harness that runs its sessions in one server. */
async function three() {
	const [ana, boris, ceca] = [session("ana@api"), session("boris@web"), session("ceca@mobile")]
	const link = await ana.create("team")
	await boris.join(link)
	await ceca.join(link)
	return { ana, boris, ceca, link }
}

test("sessions of one process each get only what is sent to them", async () => {
	const { ana, boris, ceca } = await three()
	await call(ana, "send_message", { text: "for boris", to: "boris@web" })
	expect(await call(boris, "wait_for_message", { seconds: 4 })).toMatch(/ana@api \([\w-]+\) → boris@web: for boris$/)
	await call(ana, "send_message", { text: "for all" })
	expect(await call(ceca, "wait_for_message", { seconds: 4 })).toMatch(/: for all$/)
	expect(await call(ana, "read_messages")).toBe("Nothing new.")
})

test("two joins at once leave one peer in the network", async () => {
	const { ana, boris, link } = await three()
	await Promise.all([boris.join(link), boris.join(link)])
	const names = ana.view.peers().map((peer) => peer.name)
	expect(names.filter((name) => name === "boris@web")).toHaveLength(1)
})

test("a session the network forgot comes back to its own network, not to the one saved last", async () => {
	const { link } = await three()
	const settings = new NetworkSettings(mkdtempSync(join(tmpdir(), "mozaik-session-")))
	const first = session("dule@ops", settings)
	await first.join(link)
	const second = session("eva@ops", settings)
	await second.create("second")
	expect(settings.read()?.name).toBe("second")

	const before = first.getMembership()!
	const { peerRepository, envelopeDelivery } = resolveNetworkModule()
	;(peerRepository as unknown as { peers: Map<string, unknown> }).peers.delete(before.peer.id)
	const delivery = envelopeDelivery as unknown as { connections: Map<string, Set<{ terminate(): void }>> }
	for (const socket of delivery.connections.get(before.networkId) ?? []) socket.terminate()

	expect(await first.delivery.wait(8000)).toBe(true)
	expect(first.delivery.take().notices[0]).toMatch(/joined again as a new peer/)
	expect(first.getMembership()!.networkId).toBe(before.networkId)
	expect(first.getMembership()!.peer.id).not.toBe(before.peer.id)
	expect(settings.read()?.name).toBe("second")
})

test("leaving clears what is unread, and an escaped link still lets a session in", async () => {
	const { ana, boris, link } = await three()
	await call(ana, "send_message", { text: "late" })
	await boris.delivery.wait(4000)
	await boris.leave(false)
	expect(boris.delivery.hasUnread()).toBe(false)
	await boris.join(link.replace("#nt_", "//#nt\\_"))
	expect(boris.view.peers()).toHaveLength(3)
})
