import { createSignal } from 'solid-js'
import { Button, Window } from '@salpland/ui'
import type { SettingsModel } from './contracts'
import { useWindowModel } from './useWindowModel'
import { WorkflowPicker, WorkflowPreview } from './EditorDefaultSettings'

/** First-run choice of default editors. Closing keeps the current workflow. */
export function WorkflowWelcome(props: { model: SettingsModel }) {
  const state = useWindowModel(() => props.model)
  const current = () =>
    String(state().fields.find(field => field.id === 'editorWorkflow')?.value ?? 'balanced')
  const [choice, setChoice] = createSignal<string | null>(null)
  const selected = () => choice() ?? current()
  const finish = (workflow = selected()) => props.model.commands.chooseWorkflow(workflow)
  return (
    <Window
      open={!!state().workflowPending && !state().open}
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
          <WorkflowPreview workflow={selected()} rows={state().editorDefaults ?? []} />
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
