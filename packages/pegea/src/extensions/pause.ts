/** A single cancellable job. No promises or controllers until the pause expires. */
export function pause(run: (signal: AbortSignal) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let controller: AbortController | undefined
  const start = () => {
    timer = undefined
    controller = new AbortController()
    run(controller.signal)
  }
  return (delay?: number) => {
    if (timer !== undefined) clearTimeout(timer)
    controller?.abort()
    controller = undefined
    timer = delay === undefined ? undefined : setTimeout(start, delay)
  }
}
