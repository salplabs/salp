export type AsyncGeneration = {
  begin(): number
  generation(): number
  isCurrent(generation: number): boolean
  invalidate(): number
}

/** Shared stale-work guard for async editor loads that do not own a runtime. */
export function createAsyncGeneration(): AsyncGeneration {
  let generation = 0
  return {
    begin: () => ++generation,
    generation: () => generation,
    isCurrent: candidate => candidate === generation,
    invalidate: () => ++generation
  }
}
