/**
 * How a piece of text moves a language's lexer from one state to another, for every state it
 * could start in. Nine base-nine digits fit one small integer (9⁹ < 2²⁹).
 *
 * Composing the flows of two neighbours gives the flow of both, so a text tree can answer
 * "which state is the lexer in at this position?" without lexing what comes before it.
 */
export type Flow = number

export const STATES = 9

/** Text that leaves every state as it was. */
export const UNCHANGED: Flow = packFlow([])

export function packFlow(ends: ArrayLike<number>): Flow {
  let flow = 0
  for (let state = STATES - 1; state >= 0; state--) flow = flow * STATES + (ends[state] ?? state)
  return flow
}

export function stateAfter(flow: Flow, state: number): number {
  return Math.floor(flow / STATES ** state) % STATES
}

export function composeFlow(first: Flow, second: Flow): Flow {
  if (second === UNCHANGED) return first
  if (first === UNCHANGED) return second
  let flow = 0
  for (let place = 1; place < STATES ** STATES; place *= STATES) {
    flow += place * stateAfter(second, first % STATES)
    first = Math.floor(first / STATES)
  }
  return flow
}
