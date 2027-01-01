import { Show, For, createSignal } from 'solid-js'
import { Kbd, Icon, ToolbarButton } from '@salplabs/ui'

const WELCOME_KEY = 'salp.voxelStudio.welcomeDismissed'
function readWelcome() {
  try {
    return window.localStorage.getItem(WELCOME_KEY) === '1'
  } catch {
    return false
  }
}
/** First-run controls for building; dismissal is a per-browser convenience. */
export function StudioWelcome() {
  const [dismissed, setDismissed] = createSignal(readWelcome())
  const dismiss = () => {
    setDismissed(true)
    try {
      window.localStorage.setItem(WELCOME_KEY, '1')
    } catch {
      // Storage may be unavailable; the card simply returns next time.
    }
  }
  const rows: Array<[string[], string]> = [
    [['Click'], 'place blocks with the Pencil'],
    [['Right click'], 'remove a block'],
    [['Right drag'], 'look around'],
    [['W', 'A', 'S', 'D'], 'fly'],
    [['1–9'], 'choose a hotbar block'],
    [['?'], 'all shortcuts']
  ]
  return (
    <Show when={!dismissed()}>
      <section
        aria-label="Start building"
        class="pointer-events-auto absolute right-3 top-32 z-30 w-64 rounded-xl border border-[var(--salp-border)] bg-[var(--salp-surface-elevated)]/97 p-3 text-xs shadow-xl"
      >
        <div class="mb-2 flex items-center gap-2">
          <Icon name="hammer" size="sm" class="text-[var(--salp-accent)]" />
          <h3 class="flex-1 font-semibold text-[var(--salp-text-highlighted)]">Start building</h3>
          <ToolbarButton label="Dismiss" icon="x" size="xs" onClick={dismiss} />
        </div>
        <ul class="space-y-1.5 text-[var(--salp-text)]">
          <For each={rows}>
            {row => (
              <li class="flex items-center gap-2">
                <span class="flex shrink-0 gap-0.5">
                  <For each={row[0]}>{key => <Kbd size="xs">{key}</Kbd>}</For>
                </span>
                <span class="text-[var(--salp-text-muted)]">{row[1]}</span>
              </li>
            )}
          </For>
        </ul>
      </section>
    </Show>
  )
}
