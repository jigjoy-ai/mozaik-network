import {
	CommandContract,
	commandRegistry,
	Condition,
	ConditionContract,
	InputResolver,
	InputResolverContract,
	PolicyDefinition,
} from "@jigjoy/mozaik-rule-engine"
import { Envelope } from "@jigjoy/mozaik-network/envelope"
import { Delivery } from "./delivery"
import { Message, NetworkView, PeerInfo } from "./network-view"

type MessageSent = Envelope<{ message: string; senderName?: string; to?: string }>

type Refusal = { code: string; message: string }

/**
 * How a session acts on what happens in the network. The rule engine keeps its commands in one
 * place for the whole process, and a harness can run many sessions in one: the commands' names
 * carry the session's id, so a message gets to the session it was sent to.
 */
export function sessionPolicy(id: string): PolicyDefinition {
	return {
		rules: [
			{ condition: "message.received", inputResolver: "message", command: named("session.deliver", id) },
			{ condition: "membership.changed", inputResolver: "envelope", command: named("network.observe", id) },
			{ condition: "request.refused", inputResolver: "refusal", command: named("session.report", id) },
		],
	}
}

const named = (command: string, id: string) => `${command}:${id}`

@Condition({ name: "message.received" })
export class MessageReceivedCondition extends ConditionContract<Envelope<any>> {
	isSatisfiedBy(envelope: Envelope<any>) {
		return envelope.type === "message.sent"
	}
}

@Condition({ name: "membership.changed" })
export class MembershipChangedCondition extends ConditionContract<Envelope<any>> {
	isSatisfiedBy(envelope: Envelope<any>) {
		return ["peer.welcomed", "peer.joined", "peer.left"].includes(envelope.type)
	}
}

@Condition({ name: "request.refused" })
export class RequestRefusedCondition extends ConditionContract<Envelope<any>> {
	isSatisfiedBy(envelope: Envelope<any>) {
		return envelope.type === "error"
	}
}

@InputResolver({ name: "message" })
export class MessageInput implements InputResolverContract<MessageSent, Message> {
	resolve(envelope: MessageSent): Promise<Message> {
		return Promise.resolve(toMessage(envelope))
	}
}

@InputResolver({ name: "envelope" })
export class EnvelopeInput implements InputResolverContract<Envelope<unknown>, Envelope<unknown>> {
	resolve(envelope: Envelope<unknown>): Promise<Envelope<unknown>> {
		return Promise.resolve(envelope)
	}
}

@InputResolver({ name: "refusal" })
export class RefusalInput implements InputResolverContract<Envelope<Refusal>, Refusal> {
	resolve(envelope: Envelope<Refusal>): Promise<Refusal> {
		return Promise.resolve(envelope.payload)
	}
}

/** Keeps a peer's message in the session's view, and hands it on to be shown or read. */
export class DeliverMessage implements CommandContract {
	constructor(
		readonly id: string,
		private readonly view: NetworkView,
		private readonly delivery: Delivery,
	) {}

	async invoke(input: unknown): Promise<void> {
		const message = input as Message

		this.view.heard(message)
		await this.delivery.received(message, this.view)
	}
}

/** Keeps up with who is in the network. Nobody's coming or going is told to the model: list_peers answers that. */
export class ObserveNetwork implements CommandContract {
	constructor(
		readonly id: string,
		private readonly view: NetworkView,
		private readonly delivery: Delivery,
	) {}

	async invoke(input: unknown): Promise<void> {
		const envelope = input as Envelope<any>

		switch (envelope.type) {
			case "peer.welcomed": {
				const { peers, messages } = envelope.payload as { peers: PeerInfo[]; messages: MessageSent[] }
				// Welcomed again after the connection dropped: what was said meanwhile is delivered now.
				const missed = this.view.welcomed(peers, messages.map(toMessage))
				for (const message of missed) await this.delivery.received(message, this.view)
				break
			}

			case "peer.joined":
				this.view.joined(envelope.payload as PeerInfo)
				break

			case "peer.left":
				this.view.left((envelope.payload as { peerId: string }).peerId)
				break
		}
	}
}

/**
 * Tells the model what the network refused: a message that wasn't sent would otherwise look sent.
 * A network that no longer knows the session is not left for the model to sort out: the session
 * comes back by itself, and the model is told how that went.
 */
export class ReportRefusal implements CommandContract {
	constructor(
		readonly id: string,
		private readonly delivery: Delivery,
		private readonly comeBack: () => Promise<boolean>,
	) {}

	async invoke(input: unknown): Promise<void> {
		const { code, message } = input as Refusal

		if (code !== "unauthorized") {
			await this.delivery.notice(`The Mozaik network refused the last request: ${message}`, code)
			return
		}

		const back = await this.comeBack()
		await this.delivery.notice(
			back
				? "The Mozaik network no longer knew this session, so it joined again as a new peer. What was sent just before may not have arrived: send it again if it matters."
				: "The Mozaik network no longer knows this session, and the saved invite no longer lets it in. Ask your user for a new invite link and call join_network with it.",
			code,
		)
	}
}

/** The commands of one session's policy. Registering them again for the same id replaces them. */
export function registerCommands(
	id: string,
	view: NetworkView,
	delivery: Delivery,
	comeBack: () => Promise<boolean>,
): void {
	const commands = [
		new DeliverMessage(named("session.deliver", id), view, delivery),
		new ObserveNetwork(named("network.observe", id), view, delivery),
		new ReportRefusal(named("session.report", id), delivery, comeBack),
	]

	for (const command of commands) commandRegistry.register(command.id, command)
}

function toMessage(envelope: MessageSent): Message {
	return {
		id: envelope.id,
		senderId: envelope.senderId,
		senderName: envelope.payload.senderName,
		text: envelope.payload.message,
		to: envelope.payload.to,
		at: new Date(envelope.createdAt),
	}
}
