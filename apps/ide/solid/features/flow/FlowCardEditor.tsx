import { createEffect, onCleanup, onSettled, untrack } from 'solid-js'
import { ToolbarButton } from '@salpland/ui'
import { JsonForm } from '../../../app/features/json-form/jsonForm'
import type { FlowOverlay as Overlay, FlowPane } from '../../../app/features/flow/flowPane'
import { JsonFormSurface } from '../json-form/JsonFormSurface'
import type { FlowServices } from './contracts'
import { FlowOverlay } from './FlowOverlay'

/** Everything below a row as a form, next to its card. It works on the text of the entity itself. */
export function FlowCardEditor(props: {
  pane: FlowPane
  overlay: Extract<Overlay, { kind: 'form' }>
  services: FlowServices
}) {
  const { pane, overlay } = props
  /** The card and its row, unless this is the whole card. */
  const title = pane.describePart(overlay.node, overlay.index)
  const { filePath, identity, codeOptions, commandForKey } = untrack(() => props.services)
  const json = new JsonForm(pane.flow.document, {
    root: overlay.pointer,
    rootLabel: title,
    filePath,
    identity,
    codeOptions,
    commandForKey
  })
  json.schemas.connect(pane.catalogs.server)
  createEffect(
    () => pane.isReadonly.value,
    isReadonly => json.setReadonly(isReadonly)
  )
  onSettled(() => json.view.focus())
  onCleanup(() => json.dispose())
  return (
    <FlowOverlay
      pane={pane}
      label={`Edit ${title}`}
      class="flex max-h-[min(32rem,calc(100%-1rem))] w-[min(24rem,calc(100%-1rem))] flex-col rounded-xl border border-[var(--salp-border)] bg-[var(--salp-surface)] shadow-xl"
    >
      <div class="flex shrink-0 items-center gap-2 border-b border-[var(--salp-border)] py-1 pr-1 pl-3">
        <span class="min-w-0 flex-1 truncate text-xs font-medium">{title}</span>
        <ToolbarButton
          size="xs"
          icon="plus"
          label="Add"
          disabled={pane.isReadonly.value}
          onClick={() => json.view.add(json.form.root)}
        />
        <ToolbarButton
          size="xs"
          icon="file-code"
          label="Text editor"
          onClick={() => pane.openSource()}
        />
        <ToolbarButton size="xs" icon="x" label="Close" onClick={() => pane.close()} />
      </div>
      <JsonFormSurface json={json} label={title} isFitted class="flex-1 py-1" />
    </FlowOverlay>
  )
}
