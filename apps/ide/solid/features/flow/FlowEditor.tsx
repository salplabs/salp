import { Show } from 'solid-js'
import { Button, EditorPanelHost } from '@salpland/ui'
import type { FlowModel } from './contracts'
import { useNativeFeatureModel } from '../../editor/useNativeFeatureModel'
import { FlowCanvas } from './FlowCanvas'
import { FlowLibrary } from './FlowLibrary'
import { FlowInspector } from './FlowInspector'
import { FlowDialogs } from './FlowDialogs'
/** Native graph presentation; source, layout, LSP and undo remain in its canonical session. */
export function FlowEditor(props: { model: FlowModel }) {
  const { state, commands } = useNativeFeatureModel(() => props.model)
  return (
    <div
      class="flex h-full min-h-0 min-w-0 flex-col bg-[var(--salp-surface)] text-[var(--salp-text)]"
      data-native-flow-editor
    >
      <Show when={state().error}>
        <div
          class="flex items-center gap-2 border-b border-[var(--salp-danger)]/30 bg-[var(--salp-danger)]/5 px-3 py-2 text-xs text-[var(--salp-danger)]"
          role="alert"
        >
          <span class="min-w-0 flex-1">{state().error}</span>
          <Show when={state().layoutError}>
            <Button
              size="xs"
              disabled={state().readonly}
              onClick={() => commands().call('resetLayout')}
            >
              Repair layout file
            </Button>
          </Show>
        </div>
      </Show>
      <Show when={!state().error && state().sourceOnlyNodeCount}>
        <div
          class="flex items-center gap-2 border-b border-[var(--salp-border)] px-3 py-1 text-xs text-[var(--salp-warning)]"
          role="status"
        >
          <span class="flex-1">
            {`${state().sourceOnlyNodeCount} source-only nodes are shown in gray.`}
          </span>
          <Button size="xs" variant="link" onClick={() => commands().openSource()}>
            Text editor
          </Button>
        </div>
      </Show>
      <EditorPanelHost
        layout={state().panels}
        commands={commands().panels}
        ariaLabel="Flow editor panels"
        renderPanel={panel =>
          panel.id === 'library' ? (
            <FlowLibrary state={state()} commands={commands()} />
          ) : panel.id === 'inspector' ? (
            <FlowInspector state={state()} commands={commands()} />
          ) : (
            <FlowCanvas state={state()} commands={commands()} />
          )
        }
      />
      <FlowDialogs state={state()} commands={commands()} />
    </div>
  )
}
