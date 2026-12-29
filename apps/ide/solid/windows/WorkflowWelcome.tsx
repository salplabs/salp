import { createSignal } from 'solid-js'
import { Button, Window } from '@salpland/ui'
import type { Settings } from '../runtime/windows/settings'
import { WorkflowPicker, WorkflowPreview } from './EditorDefaultSettings'

/** First-run choice of default editors. Closing keeps the current workflow. */
export function WorkflowWelcome(props: { settings: Settings }) {
  const current = () =>
    String(
      props.settings.fields().find(field => field.id === 'editorWorkflow')?.value ?? 'balanced'
    )
  const [choice, setChoice] = createSignal<string | null>(null)
  const selected = () => choice() ?? current()
  const finish = (workflow = selected()) => props.settings.chooseWorkflow(workflow)
  return (
    <Window
      open={props.settings.workflowPending() && !props.settings.open()}
      onOpenChange={open => {
        if (!open) finish(current())
      }}
      icon="sparkles"
      title="How do you like to work?"
      description="Salp picks the editor that opens when you click a file. You can change this any time in Settings, and Open With always lists every editor."
      onPrimary={() => finish()}
      dropThrough
    >
      <div class="space-y-5">
        <WorkflowPicker value={selected()} onChange={setChoice} columns={2} />
        <div class="space-y-2">
          <p class="text-2xs font-medium tracking-wide text-[var(--salp-text-dimmed)] uppercase">
            What opens by default
          </p>
          <WorkflowPreview workflow={selected()} rows={props.settings.editorDefaults()} />
        </div>
        <div class="flex justify-end gap-2">
          <Button variant="ghost" onClick={() => finish(current())}>
            Skip
          </Button>
          <Button
            variant="solid"
            tone="primary"
            trailingIcon="arrow-right"
            onClick={() => finish()}
          >
            {selected() === 'custom' ? 'Choose editors' : 'Start creating'}
          </Button>
        </div>
      </div>
    </Window>
  )
}
