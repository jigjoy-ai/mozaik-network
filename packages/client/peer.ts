import { Envelope } from "./envelope"
import { expressBehavior, DnaDefinition } from "@jigjoy/mozaik-dna"
import { PeerManifest } from "./peer-manifest"

export type PeerRole = "agent" | "application" | "device"

export class Peer {
	readonly id: string
	/** What the peer joins a network with. The network shows it once, when the peer is created. */
	readonly token: string
	/** The network the peer was invited to, when it was created with an invite. */
	readonly invitedTo: string | undefined
	private dna: DnaDefinition
	private manifest: PeerManifest

	constructor(id: string, manifest: PeerManifest, dna: DnaDefinition, token: string, invitedTo?: string) {
		this.id = id
		this.dna = dna
		this.manifest = manifest
		this.token = token
		this.invitedTo = invitedTo
	}

	getDna(): DnaDefinition {
		return this.dna
	}

	getManifest(): PeerManifest {
		return { ...this.manifest }
	}

	async receive(envelope: Envelope<any>): Promise<void> {
		await expressBehavior(this.dna, envelope)
	}
}
