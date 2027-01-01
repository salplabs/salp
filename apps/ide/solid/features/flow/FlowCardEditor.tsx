import { createEffect, onCleanup, onSettled, untrack } from 'solid-js'
import { NONE } from '@salplabs/json-source/tape'
import { ToolbarButton } from '@salplabs/ui'
import { Cell } from '../../../app/utils/cell'
import { JsonForm } from '../../../app/features/json-form/jsonForm'
import { describePart } from '../../../app/features/flow/flowCards'
import type { FlowOverlay as Overlay } from '../../../app/features/flow/flowOverlays'
import type { FlowPane } from '../../../app/features/flow/flowPane'
import { JsonFormSurface } from '../json-form/JsonFormSurface'
import type { FlowServices } from './contracts'
import { FlowOverlay } from './FlowOverlay'

/**
 * Everything below a row as a form, next to its card. It works on the text of the entity itself, and
 * can go on to the groups around the row.
 */
export function FlowCardEditor(props: {
  pane: FlowPane
  overlay: Extract<Overlay, { kind: 'form' }>
  services: FlowServices
}) {
  const { pane, overlay } = props
  /** The card and its row, unless this is the whole card. */
  const title = describePart(pane.flow, overlay.node, overlay.index)
  const { filePath, identity, codeOptions, commandForKey } = untrack(() => props.services)
  const json = new JsonForm(pane.flow.document, {
    root: overlay.pointer,
    outermost: pane.flow.tape.pointer(pane.flow.entity),
    filePath,
    identity,
    codeOptions,
    commandForKey
  })
  const { form, view } = json
  const heading = new Cell(title)
  const name = () => {
    if (!form.isWide) heading.set(describePart(pane.flow, overlay.node, overlay.index))
    else if (form.root !== NONE) {
      const isKey = view.showsKeys && form.tape.key(form.root) >= 0
      heading.set(isKey ? form.tape.keyText(form.root) : form.labelAt(form.root))
    }
  }
  const canWiden = new Cell(form.canWiden)
  json.onMoved = () => {
    // Somebody has removed everything that it shows.
    if (form.root === NONE && !form.isBroken) return void pane.overlays.close()
    canWiden.set(form.canWiden)
    if (!form.isWide) return
    overlay.isWide = true
    name()
  }
  /** Goes to the group around what the form shows, for those who don't use the arrow keys. */
  const widen = () => {
    view.widen()
    view.go(0)
    view.focus()
  }
  json.schemas.connect(pane.catalogs.server)
  createEffect(
    () => pane.files.isReadonly.value,
    isReadonly => json.setReadonly(isReadonly)
  )
  createEffect(
    () => pane.state.value.showsKeys,
    showsKeys => {
      view.setShowsKeys(showsKeys)
      name()
    }
  )
  // The first row is what it was opened for, so commands are about that right away.
  onSettled(() => view.go(0))
  onCleanup(() => json.dispose())
  return (
    <FlowOverlay
      pane={pane}
      label={`Edit ${title}`}
      class="flex max-h-[min(32rem,calc(100%-1rem))] w-[min(24rem,calc(100%-1rem))] flex-col rounded-xl border border-[var(--salp-border)] bg-[var(--salp-surface)] shadow-xl"
    >
      <div class="flex shrink-0 items-center gap-2 border-b border-[var(--salp-border)] py-1 pr-1 pl-3">
        <span class="min-w-0 flex-1 truncate text-xs font-medium">{heading.value}</span>
        <ToolbarButton
          size="xs"
          icon="corner-left-up"
          label="Show the group around it"
          disabled={!canWiden.value}
          onClick={widen}
        />
        <ToolbarButton
          size="xs"
          icon="plus"
          label="Add"
          disabled={pane.files.isReadonly.value}
          onClick={() => view.add(form.root)}
        />
        <ToolbarButton
          size="xs"
          icon="file-code"
          label="Text editor"
          onClick={() => pane.openSource()}
        />
        <ToolbarButton size="xs" icon="x" label="Close" onClick={() => pane.overlays.close()} />
      </div>
      <JsonFormSurface
        json={json}
        label={title}
        isFitted
        takesFocus
        isAdding={overlay.isAdding}
        class="flex-1 py-1"
      />
    </FlowOverlay>
  )
}
