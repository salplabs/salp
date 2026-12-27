import { createStore, Errored, Loading, onSettled, Show, untrack } from 'solid-js'
import { Alert, Empty, LoadingState } from '@salpland/ui'
import {
  selectionExists,
  type InspectorProps,
  type InspectorScope,
  type InspectorSections
} from './inspectorModel'
import { StructureInspector } from './StructureInspector'
import { SetInspector } from './SetInspector'
import { PoolInspector } from './PoolInspector'
import { PieceInspector } from './PieceInspector'
import { ConnectorInspector } from './ConnectorInspector'

export function JigsawInspector(props: InspectorProps) {
  const [opened, setOpened] = createStore<Record<string, boolean>>({})
  const sections: InspectorSections = {
    open: label => opened[label],
    setOpen: (label, open) =>
      setOpened(draft => {
        draft[label] = open
      })
  }
  return (
    <div class="text-xs text-[var(--salp-text)]" aria-label="Jigsaw inspector">
      <Show
        when={props.editor.model() && props.editor.selectionKey()}
        fallback={
          <Empty
            variant="inline"
            compact
            title="Select a pool, piece or connector"
            description="Choose it in Parts or the viewport to inspect and edit its settings."
          />
        }
        keyed
      >
        {key => <InspectorSelection {...props} sections={sections} selectionKey={key} />}
      </Show>
    </div>
  )
}
function InspectorSelection(
  props: InspectorProps & { sections: InspectorSections; selectionKey: string }
) {
  let active = true
  const editor = untrack(() => props.editor)
  const key = untrack(() => props.selectionKey)
  onSettled(() => () => {
    active = false
  })
  const isCurrent = () =>
    active &&
    editor === props.editor &&
    editor.selectionKey() === key &&
    selectionExists(editor, editor.selection[0]())
  const scope: InspectorScope = {
    editor,
    isCurrent,
    onOpen: path => {
      if (isCurrent()) props.onOpen(path)
    },
    sections: untrack(() => props.sections),
    blocks: () => props.blocks?.() ?? [],
    write: work => {
      if (isCurrent() && !editor.busy[0]()) void work()
    }
  }
  const kind = () => editor.selection[0]()?.kind
  return (
    <Errored
      fallback={error => (
        <Alert tone="danger" title="Cannot read Jigsaw properties" description={String(error())} />
      )}
    >
      <Loading fallback={<LoadingState label="Reading Jigsaw properties" />}>
        <Show when={!selectionExists(editor, editor.selection[0]())}>
          <Empty variant="inline" compact title="This item is no longer part of the pack" />
        </Show>
        <Show when={selectionExists(editor, editor.selection[0]())}>
          <Show when={kind() === 'structure'}>
            <StructureInspector scope={scope} />
          </Show>
          <Show when={kind() === 'set'}>
            <SetInspector scope={scope} />
          </Show>
          <Show when={kind() === 'pool'}>
            <PoolInspector scope={scope} />
          </Show>
          <Show when={kind() === 'element' || kind() === 'template'}>
            <PieceInspector scope={scope} />
          </Show>
          <Show when={kind() === 'connector'}>
            <ConnectorInspector scope={scope} />
          </Show>
        </Show>
      </Loading>
    </Errored>
  )
}
