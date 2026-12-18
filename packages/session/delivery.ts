import { Message, NetworkView } from "./network-view"

/**
 * How what happens in the network gets to the model of a session: the part that is different in
 * every harness. A harness that can show a peer's words as a peer's words shows them right away;
 * for the others there is Inbox.
 */
export interface Delivery {
	/** `view` knows the names: a message carries its sender's id. */
	received(message: Message, view: NetworkView): void | Promise<void>
	/** Something the network told the session itself: `code` is the network's, such as `unauthorized`. */
	notice(text: string, code: string): void | Promise<void>
	/** The session left: nothing of that network is to be read any more. */
	clear?(): void
}
