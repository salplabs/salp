import type { LatePart } from '~/runtime/latePart'

/** A part whose code is already there. */
export const latePart = <T>(part: T): LatePart<T> =>
  Object.assign(() => part, { error: () => null, load: async () => part, show() {} })
