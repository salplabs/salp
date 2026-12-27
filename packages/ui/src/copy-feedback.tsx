import { createSignal, onSettled } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { writeClipboardText } from './clipboard'

export type CopyOutcome = 'copied' | 'failed'

/** Words for a copy action in each state; `copied` and `failed` default to `Copied` and `Not copied`. */
export type CopyLabels = { idle: string; copied?: string; failed?: string }

export type CopyFeedback = {
  /** The last copy's outcome until it fades, else null. */
  outcome(): CopyOutcome | null
  /**
   * Copy text to the clipboard, or run another copy, and show its outcome. A
   * copy that throws, rejects or returns `false` failed. Resolves to whether
   * it copied.
   */
  copy(source: string | (() => Promise<unknown> | unknown)): Promise<boolean>
  /** The action's icon: `copy`, then `check` or `circle-alert` while an outcome shows. */
  icon(): 'copy' | 'check' | 'circle-alert'
  /** The action's words for the current outcome. */
  label(labels: CopyLabels): string
  /**
   * The one polite live region that announces each outcome. Render it once
   * next to the action; it stays mounted so announcements are heard.
   */
  Status(props: { copied?: string; failed?: string }): JSX.Element
}

/**
 * The outcome of a copy action, such as a Copy button turning into a check,
 * that fades after `duration` ms (2000 by default). Each copy restarts it,
 * and the timer is released with the owner. Text goes through `write`,
 * which defaults to the clipboard with a fallback for webviews.
 */
export function createCopyFeedback(
  options: { duration?: number; write?: (text: string) => Promise<void> } = {}
): CopyFeedback {
  const [outcome, setOutcome] = createSignal<CopyOutcome | null>(null)
  let timer: ReturnType<typeof setTimeout> | undefined
  let attempt = 0
  let disposed = false
  onSettled(() => () => {
    disposed = true
    clearTimeout(timer)
  })
  async function copy(source: string | (() => Promise<unknown> | unknown)) {
    const current = ++attempt
    clearTimeout(timer)
    setOutcome(null)
    const write =
      typeof source === 'string' ? () => (options.write ?? writeClipboardText)(source) : source
    let copied: boolean
    try {
      copied = (await write()) !== false
    } catch {
      copied = false
    }
    // A later copy, or the owner's disposal, supersedes this one.
    if (disposed || current !== attempt) return copied
    setOutcome(copied ? 'copied' : 'failed')
    timer = setTimeout(() => setOutcome(null), options.duration ?? 2000)
    return copied
  }
  const icon = () =>
    outcome() === 'copied' ? 'check' : outcome() === 'failed' ? 'circle-alert' : 'copy'
  const label = (labels: CopyLabels) =>
    outcome() === 'copied'
      ? (labels.copied ?? 'Copied')
      : outcome() === 'failed'
        ? (labels.failed ?? 'Not copied')
        : labels.idle
  function Status(props: { copied?: string; failed?: string }) {
    return (
      <span class="sr-only" role="status" aria-live="polite" data-slot="copy-status">
        {outcome() === 'copied'
          ? (props.copied ?? 'Copied')
          : outcome() === 'failed'
            ? (props.failed ?? 'Could not copy')
            : ''}
      </span>
    )
  }
  return { outcome, copy, icon, label, Status }
}
