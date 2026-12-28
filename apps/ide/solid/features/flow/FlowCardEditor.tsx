import { createMemo, onSettled, Show } from 'solid-js'
import { LoadingState, ToolbarButton } from '@salpland/ui'
import type { FlowOverlay as Overlay, FlowPane } from '../../../app/features/flow/flowPane'
import { SolidJsonForm } from '../json-form/SolidJsonForm'
import type { FlowServices } from './contracts'
import { FlowOverlay } from './FlowOverlay'

/** Everything below a row as a form, next to its card. */
export function FlowCardEditor(props: {
  pane: FlowPane
  overlay: Extract<Overlay, { kind: 'form' }>
  services: FlowServices
}) {
  const { pane, overlay } = props
  let content!: HTMLDivElement
  const value = createMemo(() => {
    void pane.revision.value
    return pane.valueAt(overlay.pointer)
  })
  onSettled(() => content.focus({ preventScroll: true }))
  /** The card and its row, unless this is the whole card. */
  const title = pane.describePart(overlay.node, overlay.index)
  const isObject = () => !!value() && typeof value() === 'object' && !Array.isArray(value())
  return (
    <FlowOverlay
      pane={pane}
      label={`Edit ${title}`}
      class="flex max-h-[min(32rem,calc(100%-1rem))] w-[min(22rem,calc(100%-1rem))] flex-col rounded-xl border border-[var(--salp-border)] bg-[var(--salp-surface)] shadow-xl"
    >
      <div class="flex shrink-0 items-center gap-2 border-b border-[var(--salp-border)] py-1 pr-1 pl-3">
        <span class="min-w-0 flex-1 truncate text-xs font-medium">{title}</span>
        <ToolbarButton
          size="xs"
          icon="file-code"
          label="Text editor"
          onClick={() => pane.openSource()}
        />
        <ToolbarButton size="xs" icon="x" label="Close" onClick={() => pane.close()} />
      </div>
      <div ref={content} tabindex="-1" class="min-h-0 flex-1 overflow-auto p-3 outline-none">
        <Show when={pane.form.value} fallback={<LoadingState label="Loading…" />}>
          {form => (
            <SolidJsonForm
              schema={form().schema}
              value={value()}
              rootPointer={overlay.pointer}
              rootLabel={isObject() ? undefined : title}
              readOnly={pane.isReadonly.value}
              diagnostics={form().issues}
              loadOptions={pointer => pane.formOptions(pointer)}
              codeOptions={props.services.codeOptions}
              commandForKey={props.services.commandForKey}
              documentKey={props.services.documentKey}
              filePath={props.services.filePath}
              onEdit={edit => pane.editForm(edit)}
            />
          )}
        </Show>
      </div>
    </FlowOverlay>
  )
}
