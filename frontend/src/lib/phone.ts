import type { LayoutDoc } from "../api/types";
// `.ts` on the specifier, and it is load-bearing: `tests/test_phone.ts` is a
// plain Node script that loads this file directly, and Node's resolver will not
// complete a bare or `.js` specifier for it. See the note in `tsconfig.json`.
import type { LayoutBody, StackState } from "./stack.ts";
import { stackFromDoc, stackToDoc } from "./stack.ts";

export type { Channel, LayoutBody } from "./stack.ts";
export { moveChannel } from "./stack.ts";

/** `/m`'s state is a stack, and the shape is shared with `/mini` — see
 *  `lib/stack.ts` for why. What is genuinely the phone's own is below. */
export type PhoneState = StackState;

/** Slower than the dashboard by default, and that is the point of a per-view
 *  document. A phone in a pocket on a wireless link has no use for 1 Hz — these
 *  numbers change meaningfully over minutes, and the radio cost of pretending
 *  otherwise is paid in battery. */
export const DEFAULT_INTERVAL = 5;

export const INTERVAL_CHOICES = [2, 5, 15] as const;

/** How many channels a first run gets.
 *
 * The shared starter list is eight, which is right for a twelve-column desktop
 * grid and too many for a phone: the point of this route is numbers large
 * enough to read at arm's length, and eight rows of that is a scroll. Six fits
 * without one on a 6" screen, and the picker adds the rest. */
export const STARTER_ROWS = 6;

export function fromDoc(doc: LayoutDoc): PhoneState {
  return stackFromDoc(doc, DEFAULT_INTERVAL);
}

export function toDoc(state: PhoneState): LayoutBody {
  return stackToDoc(state);
}
