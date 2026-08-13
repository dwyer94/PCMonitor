import type { LayoutDoc } from "../api/types";
// `.ts` on the specifier for the same reason `lib/phone.ts` carries it: the
// tests load this file through Node, which needs a complete specifier.
import type { LayoutBody, StackState } from "./stack.ts";
import { stackFromDoc, stackToDoc } from "./stack.ts";

export type { Channel, LayoutBody } from "./stack.ts";
export { moveChannel } from "./stack.ts";

/** `/mini`'s state is a stack, the same shape `/m` stores — see `lib/stack.ts`
 *  for why one codec serves both. What is genuinely `/mini`'s own is below,
 *  and it is short: a rate and a starter count. */
export type MiniState = StackState;

/** 1 Hz, unlike the phone's 5s, and the difference is the whole reason these
 *  are separate documents.
 *
 * `/mini` sits on the desk of the machine being measured, connected over
 * loopback, and it is the window someone glances at *while* something is
 * happening — a fan spinning up, a temperature climbing under a compile. A
 * five-second refresh there would make a live instrument look laggy for a
 * saving that is meaningless on a local socket. The phone's 5s buys battery on
 * a radio; there is no radio here. */
export const DEFAULT_INTERVAL = 1;

export const INTERVAL_CHOICES = [1, 2, 5] as const;

/** How many channels a first run gets.
 *
 * The shared starter list is eight and `/mini` takes all of them. This is the
 * densest of the three views — a row is one line, not the phone's 76px block —
 * so eight rows is roughly 220px of window, which is the size this thing is
 * meant to be. Trimming the list here would mean a first run that shows less
 * than the desktop for no reason the operator could see. */
export const STARTER_ROWS = 8;

export function fromDoc(doc: LayoutDoc): MiniState {
  return stackFromDoc(doc, DEFAULT_INTERVAL);
}

export function toDoc(state: MiniState): LayoutBody {
  return stackToDoc(state);
}
