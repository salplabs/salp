/// <reference lib="webworker" />

/**
 * Posted by a worker before a Rust panic traps its WASM module. The salp_wasm
 * panic hook calls `salpReportPanic(message)` on the worker global when it is
 * defined, so the page fails the worker with the panic message at once
 * instead of a bare `unreachable` after its request deadlines.
 */
type WorkerPanic = { type: typeof WORKER_PANIC; message: string }

/** Tags the report, so no protocol message can be mistaken for one. */
const WORKER_PANIC = 'salp:panic'

/** Worker side: forward panics from any salp_wasm artifact to the page. */
export function reportWorkerPanics(): void {
  ;(self as unknown as { salpReportPanic?: (message: string) => void }).salpReportPanic = message =>
    (self as unknown as DedicatedWorkerGlobalScope).postMessage({
      type: WORKER_PANIC,
      message
    } satisfies WorkerPanic)
}

/** Page side: the panic message when a worker message is a panic report. */
export function workerPanicMessage(data: unknown): string | undefined {
  if (typeof data !== 'object' || data === null) return undefined
  const report = data as Partial<WorkerPanic>
  return report.type === WORKER_PANIC && typeof report.message === 'string'
    ? report.message
    : undefined
}
