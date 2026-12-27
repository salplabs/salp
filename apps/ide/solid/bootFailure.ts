/**
 * Show why the workbench did not start. The entry imports this module first:
 * when a statically linked workbench module throws while the graph evaluates,
 * the entry body never runs, but the error still reaches `window`.
 */
const root = () => document.getElementById('solid-root')

export function showBootFailure(error: unknown): void {
  const container = root()
  if (!container) return
  container.replaceChildren()
  const message = document.createElement('p')
  message.textContent = `Unable to start the Solid workbench: ${error instanceof Error ? error.message : String(error)}`
  const retry = document.createElement('button')
  retry.type = 'button'
  retry.textContent = 'Reload IDE'
  retry.addEventListener('click', () => location.reload())
  container.append(message, retry)
}

const beforeEntry = (event: ErrorEvent) => showBootFailure(event.error ?? event.message)
window.addEventListener('error', beforeEntry)

/** The entry runs: from here on it reports its own failures. */
export function entryStarted(): void {
  window.removeEventListener('error', beforeEntry)
}
