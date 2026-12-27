import { Show } from 'solid-js'
import { Menu, ToolbarButton } from '@salpland/ui'
import type { ItemDisplayContext } from '@salpland/model-viewer/core'
import { ITEM_DISPLAY_LABELS } from '../../../app/features/model/runtime/itemDisplayPreview'
import type { ModelPreviewController } from './useModelRuntime'

const vector = (value: readonly number[]) =>
  value.map(part => Math.round(part * 1000) / 1000).join(', ')

/** Pick where the model is shown as an item; the model itself stays as authored. */
export function ModelItemDisplayMenu(props: { preview: ModelPreviewController }) {
  const exposed = () => props.preview.exposed
  return (
    <Show when={exposed().itemDisplayAvailable()}>
      <Menu
        ariaLabel="Show as item"
        groups={[
          [
            {
              id: 'model',
              label: 'Model',
              checked: exposed().itemDisplayContext() === null,
              onSelect: () => exposed().showItemDisplay(null)
            }
          ],
          (Object.keys(ITEM_DISPLAY_LABELS) as ItemDisplayContext[]).map(context => ({
            id: context,
            label: ITEM_DISPLAY_LABELS[context],
            checked: exposed().itemDisplayContext() === context,
            onSelect: () => exposed().showItemDisplay(context)
          }))
        ]}
        renderTrigger={attributes => (
          <ToolbarButton
            {...attributes}
            label="Show as item"
            tooltip="Item display"
            icon="package"
            size="xs"
            active={exposed().itemDisplayContext() !== null}
          />
        )}
      />
    </Show>
  )
}

/** What is shown, with the transform the game applies, or why it cannot be shown. */
export function ModelItemDisplayStatus(props: { preview: ModelPreviewController }) {
  const exposed = () => props.preview.exposed
  const ready = () => {
    const display = exposed().itemDisplay()
    return display?.status === 'ready' ? display : null
  }
  const reason = () => {
    const display = exposed().itemDisplay()
    return display?.status === 'unavailable' ? display.reason : null
  }
  return (
    <Show when={exposed().itemDisplayContext()}>
      {context => (
        <p
          role="status"
          class="flex flex-wrap gap-x-2 rounded-lg border border-[var(--salp-border)] bg-[var(--salp-surface)]/90 px-2 py-1 text-2xs backdrop-blur-sm"
        >
          <span class="font-medium text-[var(--salp-text)]">{ITEM_DISPLAY_LABELS[context()]}</span>
          <Show when={ready()}>
            {display => (
              <span class="text-[var(--salp-text-muted)]">
                {`Move ${vector(display().values.translation)} · Turn ${vector(display().values.rotation)}° · Scale ${vector(display().values.scale)}`}
                {display().authored.length ? '' : ' · game defaults'}
                {display().note ? ` · ${display().note}` : ''}
              </span>
            )}
          </Show>
          <Show when={reason()}>
            {text => <span class="text-[var(--salp-warning)]">{text()}</span>}
          </Show>
        </p>
      )}
    </Show>
  )
}
