/**
 * How a piece of text moves a language's lexer from one state to another, for every state it
 * could start in. Up to eight states, three bits each, packed into one integer.
 *
 * Composing the flows of two neighbours gives the flow of both, so a text tree can answer
 * "which state is the lexer in at this position?" without lexing what comes before it.
 */
export type Flow = number

const STATES = 8

/** Text that leaves every state as it was. */
export const UNCHANGED: Flow = packFlow([0, 1, 2, 3, 4, 5, 6, 7])

export function packFlow(ends: ArrayLike<number>): Flow {
  let flow = 0
  for (let state = 0; state < STATES; state++) flow |= (ends[state] ?? state) << (state * 3)
  return flow
}

export function stateAfter(flow: Flow, state: number): number {
  return (flow >> (state * 3)) & 7
}

export function composeFlow(first: Flow, second: Flow): Flow {
  if (second === UNCHANGED) return first
  if (first === UNCHANGED) return second
  let flow = 0
  for (let shift = 0; shift < STATES * 3; shift += 3)
    flow |= ((second >> (((first >> shift) & 7) * 3)) & 7) << shift
  return flow
}

/** Computes the flow of a piece of text. It may start and end anywhere, even inside a token. */
export type FlowScanner = (text: string) => Flow

export const scanNothing: FlowScanner = () => UNCHANGED
