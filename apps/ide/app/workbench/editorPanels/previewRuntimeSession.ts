import type { Signal, Accessor } from '@solidjs/signals'

type PreviewRuntimeSession<T> = {
  current: Signal<T | null>
  begin(): number
  generation(): number
  isCurrent(generation: number): boolean
  attach(value: T, generation: number): boolean
  reset(): void
  dispose(): void
}

export type PreviewRuntimeHost<T> = PreviewRuntimeSession<T> & {
  readonly loading: Accessor<boolean>
  readonly error: Accessor<string | null>
  /** Run a complete generation-owned load and attach its result if current. */
  run(loader: (generation: number, signal: AbortSignal) => Promise<T>): Promise<boolean>
}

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
