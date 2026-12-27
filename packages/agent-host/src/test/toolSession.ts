import type { ToolSession } from '../runners'

/** Tools nobody calls. */
export const toolSession = (token: string): ToolSession => ({
  token,
  begin: () => () => {},
  resultOf: () => undefined,
  close: () => {}
})
