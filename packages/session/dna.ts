import {
	Activator,
	ActivatorContract,
	BehaviorContract,
	behaviorRegistry,
	DnaDefinition,
	Translator,
	TranslatorContract,
} from "@jigjoy/mozaik-epigenetics"
import { Envelope } from "@jigjoy/mozaik-network/envelope"
import { Delivery } from "./delivery"
import { Message, NetworkView, PeerInfo } from "./network-view"

type MessageSent = Envelope<{ message: string; senderName?: string; to?: string }>

type Refusal = { code: string; message: string }

/**
 * How a session acts on what happens in the network. The engine keeps its behaviors in one
 * place for the whole process, and a harness can run many sessions in one: the behaviors' names
 * carry the session's id, so a message gets to the session it was sent to.
 */
export function sessionDna(id: string): DnaDefinition {
	return {
		genes: [
			{ activator: "message.received", translator: "message", behavior: named("session.deliver", id) },
			{ activator: "membership.changed", translator: "envelope", behavior: named("network.observe", id) },
			{ activator: "request.refused", translator: "refusal", behavior: named("session.report", id) },
		],
	}
}

const named = (behavior: string, id: string) => `${behavior}:${id}`

@Activator({ name: "message.received" })
export class MessageReceivedActivator extends ActivatorContract<Envelope<any>> {
	isSatisfiedBy(envelope: Envelope<any>) {
		return envelope.type === "message.sent"
	}
}

@Activator({ name: "membership.changed" })
export class MembershipChangedActivator extends ActivatorContract<Envelope<any>> {
	isSatisfiedBy(envelope: Envelope<any>) {
		return ["peer.welcomed", "peer.joined", "peer.left"].includes(envelope.type)
	}
}

@Activator({ name: "request.refused" })
export class RequestRefusedActivator extends ActivatorContract<Envelope<any>> {
	isSatisfiedBy(envelope: Envelope<any>) {
		return envelope.type === "error"
	}
}

@Translator({ name: "message" })
export class MessageTranslator implements TranslatorContract<MessageSent, Message> {
	translate(envelope: MessageSent): Promise<Message> {
		return Promise.resolve(toMessage(envelope))
	}
}

@Translator({ name: "envelope" })
export class EnvelopeTranslator implements TranslatorContract<Envelope<unknown>, Envelope<unknown>> {
	translate(envelope: Envelope<unknown>): Promise<Envelope<unknown>> {
		return Promise.resolve(envelope)
	}
}

@Translator({ name: "refusal" })
export class RefusalTranslator implements TranslatorContract<Envelope<Refusal>, Refusal> {
	translate(envelope: Envelope<Refusal>): Promise<Refusal> {
		return Promise.resolve(envelope.payload)
	}
}

/** Keeps a peer's message in the session's view, and hands it on to be shown or read. */
export class DeliverMessage implements BehaviorContract {
	constructor(
		readonly id: string,
		private readonly view: NetworkView,
		private readonly delivery: Delivery,
	) {}

	async perform(input: unknown): Promise<void> {
		const message = input as Message

		this.view.heard(message)
		await this.delivery.received(message, this.view)
	}
}

/** Keeps up with who is in the network. Nobody's coming or going is told to the model: list_peers answers that. */
export class ObserveNetwork implements BehaviorContract {
	constructor(
		readonly id: string,
		private readonly view: NetworkView,
		private readonly delivery: Delivery,
	) {}

	async perform(input: unknown): Promise<void> {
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
export class ReportRefusal implements BehaviorContract {
	constructor(
		readonly id: string,
		private readonly delivery: Delivery,
		private readonly comeBack: () => Promise<boolean>,
	) {}

	async perform(input: unknown): Promise<void> {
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

/** The behaviors of one session's DNA. Registering them again for the same id replaces them. */
export function registerBehaviors(
	id: string,
	view: NetworkView,
	delivery: Delivery,
	comeBack: () => Promise<boolean>,
): void {
	const behaviors = [
		new DeliverMessage(named("session.deliver", id), view, delivery),
		new ObserveNetwork(named("network.observe", id), view, delivery),
		new ReportRefusal(named("session.report", id), delivery, comeBack),
	]

	for (const behavior of behaviors) behaviorRegistry.register(behavior.id, behavior)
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
