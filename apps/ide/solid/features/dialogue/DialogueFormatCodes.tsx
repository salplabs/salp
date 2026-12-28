import { createSignal, For } from 'solid-js'
import {
  Button,
  MINECRAFT_FORMAT_CODES,
  Popover,
  ToolbarButton,
  Tooltip,
  classes
} from '@salpland/ui'

const COLORS = MINECRAFT_FORMAT_CODES.filter(entry => entry.kind === 'color')
const STYLES = MINECRAFT_FORMAT_CODES.filter(entry => entry.kind !== 'color')

export function DialogueFormatCodes(props: { disabled?: boolean; onInsert(code: string): void }) {
  const [open, setOpen] = createSignal(false)
  const insert = (code: string) => {
    props.onInsert(`§${code}`)
    setOpen(false)
  }
  return (
    <Popover
      open={open()}
      onOpenChange={setOpen}
      title="Formatting codes"
      renderTrigger={attributes => (
        <ToolbarButton
          {...attributes}
          label="Insert formatting code"
          icon="palette"
          size="xs"
          disabled={props.disabled}
        />
      )}
    >
      <div class="w-64 space-y-2">
        <div class="grid grid-cols-7 gap-1" role="group" aria-label="Colors">
          <For each={COLORS}>
            {entry => (
              <Tooltip
                content={`§${entry.code} ${entry.label}`}
                trigger={attributes => (
                  <button
                    {...attributes}
                    type="button"
                    aria-label={`Insert §${entry.code} (${entry.label})`}
                    disabled={props.disabled}
                    class="flex h-7 w-full items-center justify-center rounded border border-[var(--salp-border)] font-mono text-3xs font-semibold text-white/90 shadow-inner outline-none [text-shadow:0_1px_0_rgb(0_0_0/0.6)] hover:scale-105 focus-visible:ring-2 focus-visible:ring-[var(--salp-accent)]/50 disabled:opacity-50"
                    style={{ background: entry.color }}
                    onClick={() => insert(entry.code)}
                  >
                    {entry.code}
                  </button>
                )}
              />
            )}
          </For>
        </div>
        <div class="grid grid-cols-4 gap-1" role="group" aria-label="Styles">
          <For each={STYLES}>
            {entry => (
              <Button
                variant="outline"
                size="xs"
                aria-label={`Insert §${entry.code} (${entry.label})`}
                disabled={props.disabled}
                children={
                  <span
                    class={classes(
                      entry.code === 'l' && 'font-bold',
                      entry.code === 'o' && 'italic'
                    )}
                  >
                    {entry.label}
                  </span>
                }
                onClick={() => insert(entry.code)}
              />
            )}
          </For>
        </div>
        <p class="text-3xs leading-4 text-[var(--salp-text-muted)]">
          Bedrock replaces Java's underline and strikethrough with material colors.
        </p>
      </div>
    </Popover>
  )
}
