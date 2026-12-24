import { describe, expect, test } from "@rstest/core"
import { RequestError } from "@application/errors"
import { EnvelopeDistribution } from "@application/services/envelope-distribution"
import { SendEnvelopeUseCase } from "@application/use-cases/send-envelope"
import { Envelope } from "@domain/envelope"
import { EnvelopeDelivery } from "@domain/envelope-delivery"
import { Allowance, Metering } from "@domain/metering"
import { Network } from "@domain/network"
import { InMemoryEnvelopeRepository } from "@infrastructure/in-memory-envelope-repository"
import { InMemoryNetworkRepository } from "@infrastructure/in-memory-network-repository"

class FakeMetering implements Metering {
	readonly sent = new Map<string, number>()
	limit = Infinity

	async allowance(accountId: string): Promise<Allowance> {
		return (this.sent.get(accountId) ?? 0) < this.limit
			? { allowed: true }
			: { allowed: false, reason: "Your free messages are used up: add balance in Mozaik Cloud" }
	}

	async record(accountId: string, messages: number) {
		this.sent.set(accountId, (this.sent.get(accountId) ?? 0) + messages)
	}
}

/** Delivers to nobody, or fails to, as told. */
class FakeDelivery implements EnvelopeDelivery {
	readonly delivered: Envelope[] = []
	failing = false

	async deliver(envelope: Envelope): Promise<void> {
		if (this.failing) throw new Error("socket closed")
		this.delivered.push(envelope)
	}
}

/** Keeps nothing, and says so. */
class FailingEnvelopeRepository extends InMemoryEnvelopeRepository {
	async save(): Promise<void> {
		throw new Error("table unavailable")
	}
}

const ana = { id: "peer-ana", name: "ana@api", role: "agent" as const }
const bob = { id: "peer-bob", name: "bob@api", role: "agent" as const }

async function setUp(envelopes = new InMemoryEnvelopeRepository()) {
	const networks = new InMemoryNetworkRepository()
	const network = Network.create("team", "account-a")
	network.connect(ana)
	network.connect(bob)
	await networks.save(network)

	const delivery = new FakeDelivery()
	const metering = new FakeMetering()
	const useCase = new SendEnvelopeUseCase(networks, envelopes, new EnvelopeDistribution(delivery), metering)
	return { networkId: network.getId(), envelopes, delivery, metering, useCase }
}

describe("sending a message", () => {
	test("a message that reached the others is counted once", async () => {
		const { networkId, delivery, metering, useCase } = await setUp()

		await useCase.execute(networkId, ana, "hello")

		expect(delivery.delivered).toHaveLength(1)
		expect(metering.sent.get("account-a")).toBe(1)
	})

	test("a message to one peer is counted once", async () => {
		const { networkId, delivery, metering, useCase } = await setUp()

		await useCase.execute(networkId, ana, "hello bob", bob.id)

		expect(delivery.delivered).toHaveLength(1)
		expect(metering.sent.get("account-a")).toBe(1)
	})

	test("a message that couldn't be kept isn't counted", async () => {
		const { networkId, delivery, metering, useCase } = await setUp(new FailingEnvelopeRepository())

		await expect(useCase.execute(networkId, ana, "hello")).rejects.toThrow("table unavailable")

		expect(delivery.delivered).toHaveLength(0)
		expect(metering.sent.get("account-a")).toBeUndefined()
	})

	test("a message that couldn't be delivered isn't counted", async () => {
		const { networkId, delivery, metering, useCase } = await setUp()
		delivery.failing = true

		await expect(useCase.execute(networkId, ana, "hello bob", bob.id)).rejects.toThrow("socket closed")

		expect(metering.sent.get("account-a")).toBeUndefined()
	})

	test("a message over the allowance is refused before anything is kept or delivered", async () => {
		const { networkId, envelopes, delivery, metering, useCase } = await setUp()
		metering.limit = 0

		await expect(useCase.execute(networkId, ana, "hello")).rejects.toBeInstanceOf(RequestError)

		expect(await envelopes.findRecent(networkId, 10)).toHaveLength(0)
		expect(delivery.delivered).toHaveLength(0)
		expect(metering.sent.get("account-a")).toBeUndefined()
	})
})
