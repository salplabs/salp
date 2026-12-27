import { createMemo, createSignal, Show } from 'solid-js'
import { Button, Input, Popover, Select, Slider } from '@salpland/ui'
import { effortLabel, modelLabel } from '../../app/workbench/agent/models'
import { useAgentUi } from './AgentContext'

export function AgentModelSettings(props: { threadId: string | null }) {
  const ui = useAgentUi()
  const [open, setOpen] = createSignal(false)
  const thread = createMemo(() => ui.state.threads.find(entry => entry.id === props.threadId))
  const running = () => !!thread()?.run
  const settings = createMemo(() => thread()?.settings ?? ui.state.defaults)
  const modelValue = () =>
    settings().models.some(choice => choice.value === settings().model)
      ? settings().model
      : 'custom'
  const provider = (value: string | null) => {
    if (value === 'claude' || value === 'codex')
      ui.run({ type: 'provider', thread: props.threadId, value })
  }
  return (
    <Popover
      open={open()}
      onOpenChange={setOpen}
      placement="top-start"
      ariaLabel="Model settings"
      class="w-72"
      renderTrigger={attributes => (
        <Button
          {...attributes}
          size="xs"
          variant="ghost"
          class="max-w-56 font-normal"
          aria-label="Model settings"
          trailingIcon="chevron-up"
        >
          <span class="inline-flex min-w-0 items-center gap-1.5">
            <span class="truncate">
              {modelLabel(settings().provider, settings().model) || 'Custom'}
            </span>
            <span class="text-[var(--salp-text-muted)]">{effortLabel(settings().effort)}</span>
          </span>
        </Button>
      )}
    >
      <div class="flex flex-col gap-3">
        <Select
          size="xs"
          label="Provider"
          ariaLabel="Agent provider"
          value={settings().provider}
          options={[
            { value: 'claude', label: 'Claude Code' },
            { value: 'codex', label: 'Codex' }
          ]}
          disabled={running()}
          onValueChange={provider}
        />
        <Select
          size="xs"
          label="Model"
          value={modelValue()}
          options={[...settings().models, { value: 'custom', label: 'Custom…' }]}
          disabled={running()}
          onValueChange={value => {
            if (value !== null) ui.run({ type: 'model', thread: props.threadId, value })
          }}
        />
        <Show when={modelValue() === 'custom'}>
          <Input
            size="xs"
            ariaLabel="Custom model id"
            placeholder="Model id"
            value={settings().model}
            disabled={running()}
            onValueChange={value => ui.run({ type: 'model', thread: props.threadId, value })}
          />
        </Show>
        <div class="flex justify-between gap-3 text-xs">
          <span class="text-[var(--salp-text-muted)]">Reasoning effort</span>
          <span class="font-medium text-[var(--salp-text-highlighted)]" data-effort>
            {effortLabel(settings().effort)}
          </span>
        </div>
        <Slider
          size="xs"
          ariaLabel="Reasoning effort"
          formatValue={index => effortLabel(settings().efforts[index] ?? settings().effort)}
          value={Math.max(0, settings().efforts.indexOf(settings().effort))}
          min={0}
          max={Math.max(0, settings().efforts.length - 1)}
          step={1}
          disabled={running()}
          onValueChange={index => {
            const value = settings().efforts[index]
            if (value) ui.run({ type: 'effort', thread: props.threadId, value })
          }}
        />
        <div class="flex justify-between text-3xs text-[var(--salp-text-muted)]">
          <span>{settings().efforts[0] ? effortLabel(settings().efforts[0]!) : ''}</span>
          <span>{settings().efforts.at(-1) ? effortLabel(settings().efforts.at(-1)!) : ''}</span>
        </div>
        <Show when={props.threadId && thread()?.messages.length}>
          <p class="text-2xs text-[var(--salp-text-muted)]">
            Switching provider starts a new session that picks up this conversation.
          </p>
        </Show>
      </div>
    </Popover>
  )
}
