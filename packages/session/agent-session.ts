import { join, leave, sendMessage } from "@jigjoy/mozaik-network"
import { NetworkClient } from "@jigjoy/mozaik-network/network-client"
import { Peer } from "@jigjoy/mozaik-network/peer"
import { PolicyDefinition } from "@jigjoy/mozaik-rule-engine"
import { readInviteLink, writeInviteLink } from "@jigjoy/mozaik-network/invite-link"
import { Delivery } from "./delivery"
import { mozaikCloudKey } from "./mozaik-cloud-key"
import { NetworkSettings, SavedNetwork } from "./network-settings"
import { NetworkView } from "./network-view"
import { registerCommands, sessionPolicy } from "./rules"
import { SendLimit } from "@jigjoy/mozaik-network/send-limit"

type Membership = { peer: Peer; networkId: string; network: SavedNetwork }

/**
 * A link that came through a chat or a document can arrive with its underscore escaped
 * (`nt\_…`) or a space where a line broke. An invite link holds neither, so both are dropped.
 */
const asWritten = (link: string): string => link.replace(/[\\\s]/g, "")

export type AgentSessionOptions<D extends Delivery> = {
	/** What the others see this session as: `user@project` in the adapters. */
	name: string
	/** Where networks are made, and where a bare invite is for. */
	origin: string
	settings: NetworkSettings
	/** How what peers send gets to the model. */
	delivery: D
	/** Needed only when one process runs many sessions: the harness's id of this one. */
	id?: string
	limit?: SendLimit
}

/** One session of an agent harness in a network: a peer of its own, with what it knows of the others. */
export class AgentSession<D extends Delivery = Delivery> {
	readonly name: string
	readonly view = new NetworkView()
	readonly delivery: D
	private readonly settings: NetworkSettings
	private readonly defaultOrigin: string
	private readonly limit: SendLimit
	private readonly policy: PolicyDefinition
	private membership: Membership | undefined
	private entered = false
	private last: Promise<unknown> = Promise.resolve()

	constructor({ name, origin, settings, delivery, id = crypto.randomUUID(), limit }: AgentSessionOptions<D>) {
		this.name = name
		this.defaultOrigin = origin
		this.settings = settings
		this.delivery = delivery
		this.limit = limit ?? new SendLimit()
		this.policy = sessionPolicy(id)
		registerCommands(id, this.view, delivery, () => this.comeBack())
	}

	getMembership(): Membership | undefined {
		return this.membership
	}

	/** Whether this adapter was in a network at any time. From then on its place there is comeBack's and the model's to change. */
	hasEntered(): boolean {
		return this.entered
	}

	/** Makes a network, joins it, and returns the link that lets others in. */
	create(name: string): Promise<string> {
		return this.inTurn(() => this.make(name))
	}

	private async make(name: string): Promise<string> {
		this.mustBeOutside()

		const origin = this.defaultOrigin
		const client = new NetworkClient({ origin, apiKey: mozaikCloudKey() })
		const network = await client.createNetwork({ name })
		const invite = await client.createInvite(network.id)

		await this.enter({ origin, invite, name })
		return writeInviteLink({ origin, invite })
	}

	/**
	 * Joins the network of an invite link, or the saved one when there is no link. A session
	 * that is in a network leaves it first: with a link it moves to that network, without one
	 * it comes back to its own as a new peer.
	 */
	join(link?: string): Promise<void> {
		return this.inTurn(() => this.move(link))
	}

	private async move(link?: string): Promise<void> {
		const network = link ? readInviteLink(asWritten(link), this.defaultOrigin) : this.settings.read()
		if (!network) {
			throw new Error(
				link ? "That is not an invite link" : "No network is saved: pass an invite link, or create a network",
			)
		}

		await this.depart()
		await this.enter(network).catch((error: Error) => {
			// One wrong character is enough, and a link retyped by a model is the usual way to get one.
			if (link && error.message.includes("Unknown invite")) {
				throw new Error(
					"The network does not know this invite. Pass the link exactly as the user wrote it, character for character; if it was, ask them to copy it again",
				)
			}
			throw error
		})
	}

	/** Leaves for this session; with `forget`, the sessions to come don't join either. */
	leave(forget: boolean): Promise<void> {
		return this.inTurn(async () => {
			await this.depart()
			this.delivery.clear?.()
			if (forget) this.settings.forget()
		})
	}

	/** Back into the network this session was in before its adapter was stopped; the saved network stays as it is. */
	rejoin(network: SavedNetwork): Promise<void> {
		return this.inTurn(async () => {
			await this.depart()
			await this.enter(network, false)
		})
	}

	/**
	 * The network no longer knows this session's peer (peers are kept for a while, not for good):
	 * the session comes back as a new peer through the saved invite. False when that invite no
	 * longer lets it in.
	 */
	async comeBack(): Promise<boolean> {
		// Its own network, which need not be the one saved last on this machine.
		const network = this.membership?.network ?? this.settings.read()
		await this.depart()
		if (!network) return false

		try {
			await this.enter(network, false)
			return true
		} catch {
			return false
		}
	}

	/** With `to`, a peer's id or name (see NetworkView.find), the message goes to that peer only. */
	async send(text: string, to?: string): Promise<void> {
		if (!this.membership) throw new Error("Not in a network: join one first")
		const { peer, networkId } = this.membership

		const recipient = to === undefined ? undefined : this.view.find(to)
		if (to !== undefined && !recipient) {
			// Who is there, by the names that reach them: the model's next try is one of these.
			const others = this.view
				.peers()
				.filter((other) => other.id !== peer.id)
				.map((other) => `"${this.view.nameOf(other.id)}"`)
			const there = others.length > 0 ? `Peers there: ${others.join(", ")}.` : "No other peer is there."
			throw new Error(`No peer "${to}" in the network. ${there}`)
		}

		this.limit.take()
		await sendMessage(peer, networkId, text, recipient?.id)

		// The network doesn't send a peer its own messages back.
		this.view.heard({ id: crypto.randomUUID(), senderId: peer.id, text, to: recipient?.id, at: new Date() })
	}

	/** The invite makes a new peer for this session, and the network is saved for the sessions to come. */
	private async enter(network: SavedNetwork, save = true): Promise<void> {
		const client = new NetworkClient({ origin: network.origin })
		const peer = await client.createPeer({
			name: this.name,
			role: "agent",
			capabilities: ["message"],
			invite: network.invite,
			policy: this.policy,
		})
		if (!peer.invitedTo) throw new Error("The network didn't say which network the invite is for")

		await join(peer, peer.invitedTo, client)

		this.membership = { peer, networkId: peer.invitedTo, network }
		this.entered = true
		if (save) this.settings.save(network)
	}

	private async depart(): Promise<void> {
		if (!this.membership) return

		const { peer, networkId } = this.membership
		this.membership = undefined
		this.view.clear()
		// A network that no longer knows the peer has nothing to be told.
		await leave(peer, networkId).catch(() => {})
	}

	/** Joining and leaving happen one after the other: two at once would leave a peer behind in the network. */
	private inTurn<T>(change: () => Promise<T>): Promise<T> {
		const result = this.last.then(change)
		this.last = result.catch(() => {})
		return result
	}

	private mustBeOutside(): void {
		if (this.membership) throw new Error("Already in a network: leave it first")
	}
}
