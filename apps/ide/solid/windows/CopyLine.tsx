import { createSignal, Show } from 'solid-js'
import { IconButton } from '@salplabs/ui'

/** One line of text to copy, such as an address or a command. */
export function CopyLine(props: {
  text: string
  label: string
  /** Rejects when the clipboard doesn't take it. */
  onCopy(text: string): Promise<void>
}) {
  const [failed, setFailed] = createSignal(false)
  async function copy() {
    try {
      await props.onCopy(props.text)
      setFailed(false)
    } catch {
      setFailed(true)
    }
  }
  return (
    <div>
      <div class="flex items-center gap-1 rounded-md border border-[var(--salp-border)] px-2 py-1">
        <code class="min-w-0 flex-1 truncate font-mono text-xs select-all">{props.text}</code>
        <IconButton
          icon="copy"
          label={props.label}
          size="xs"
          variant="ghost"
          onClick={() => void copy()}
        />
      </div>
      <Show when={failed()}>
        <p role="alert" class="mt-1 text-xs text-[var(--salp-danger)]">
          Could not copy. Click the text and copy it with your keyboard.
        </p>
      </Show>
    </div>
  )
}
