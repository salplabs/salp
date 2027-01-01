import type { ToolSession } from '../toolSession'

/** Tools nobody calls. */
export const toolSession = (token: string): ToolSession => ({
  token,
  begin: () => () => {},
  resultOf: () => undefined,
  close: () => {}
})
