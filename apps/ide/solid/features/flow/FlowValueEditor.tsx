import { createMemo, createSignal, createUniqueId, For, onSettled, Show } from 'solid-js'
import type { FlowOverlay as Overlay } from '../../../app/features/flow/flowOverlays'
import type { FlowPane } from '../../../app/features/flow/flowPane'
import { FlowOverlay } from './FlowOverlay'

const MOST_SUGGESTIONS = 8

/** Types a value right where it is on the card. */
export function FlowValueEditor(props: {
  pane: FlowPane
  overlay: Extract<Overlay, { kind: 'value' }>
}) {
  const { pane, overlay } = props
  const { value } = overlay
  const isNumber = typeof value.value === 'number'
  const [text, setText] = createSignal(String(value.value))
  const [known, setKnown] = createSignal<readonly string[]>([])
  const [chosen, setChosen] = createSignal(-1)
  const [isInvalid, setInvalid] = createSignal(false)
  const listId = createUniqueId()
  let input!: HTMLInputElement
  let isDone = false
  const found = createMemo(() => {
    const query = text().trim().toLowerCase()
    // Until something is typed, all of them are choices.
    const isTyped = text() !== String(value.value)
    return known()
      .filter(name => !isTyped || name.toLowerCase().includes(query))
      .slice(0, MOST_SUGGESTIONS)
  })
  onSettled(() => {
    input.focus({ preventScroll: true })
    input.select()
    let isOpen = true
    void pane.editing.suggestions(overlay).then(names => {
      if (isOpen) setKnown(names)
    })
    return () => {
      isOpen = false
    }
  })
  const commit = (next = input.value): boolean => {
    if (isDone) return true
    const parsed = isNumber ? Number(next) : next
    if (isNumber && (!next.trim() || !Number.isFinite(parsed))) {
      setInvalid(true)
      return false
    }
    // Edits run before the editor closes, so its own blur must not run them again.
    isDone = true
    isDone = pane.editing.commitValue(parsed)
    setInvalid(!isDone)
    return isDone
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing) return
    const { key } = event
    if ((key === 'ArrowDown' || key === 'ArrowUp') && found().length) {
      const step = key === 'ArrowDown' ? 1 : -1
      setChosen(at => Math.min(Math.max(at + step, -1), found().length - 1))
    } else if (key === 'Enter') {
      if (commit(found()[chosen()] ?? input.value)) pane.overlays.close()
    } else if (key === 'Tab') {
      if (commit()) pane.editing.editNext(event.shiftKey ? -1 : 1)
    } else if (key === 'Escape') {
      isDone = true
      return
    } else return
    event.preventDefault()
  }
  return (
    <FlowOverlay pane={pane} label="Edit value" class="origin-top-left">
      <input
        ref={input}
        class="h-[22px] w-full rounded border border-[var(--salp-accent)] bg-[var(--salp-surface)] px-1.5 text-xs text-[var(--salp-text)] outline-none [font-family:var(--salp-font)] aria-invalid:border-[var(--salp-danger)]"
        aria-label="Value"
        aria-invalid={isInvalid() ? 'true' : undefined}
        role="combobox"
        aria-expanded={found().length ? 'true' : 'false'}
        aria-controls={listId}
        aria-activedescendant={chosen() >= 0 ? `${listId}-${chosen()}` : undefined}
        inputmode={isNumber ? 'decimal' : 'text'}
        spellcheck="false"
        autocomplete="off"
        value={text()}
        onInput={event => {
          setText(event.currentTarget.value)
          setChosen(-1)
          setInvalid(false)
        }}
        onKeyDown={onKeyDown}
        onBlur={() => {
          commit()
          pane.overlays.closeValue(overlay)
        }}
      />
      <Show when={found().length}>
        <div
          id={listId}
          role="listbox"
          aria-label="Suggestions"
          class="mt-1 rounded-lg border border-[var(--salp-border)] bg-[var(--salp-surface)] p-1 text-xs shadow-xl"
        >
          <For each={found()}>
            {(name, index) => (
              <div
                id={`${listId}-${index()}`}
                role="option"
                aria-selected={chosen() === index() ? 'true' : 'false'}
                class="cursor-default truncate rounded px-1.5 py-1 hover:bg-[var(--salp-state-hover)] aria-selected:bg-[var(--salp-state-hover)]"
                onPointerDown={event => {
                  // Keeps the focus in the field, whose blur would close the list first.
                  event.preventDefault()
                  if (commit(name)) pane.overlays.close()
                }}
              >
                {name}
              </div>
            )}
          </For>
        </div>
      </Show>
    </FlowOverlay>
  )
}
