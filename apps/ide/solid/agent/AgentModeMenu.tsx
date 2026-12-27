import { createSignal } from 'solid-js'
import { Button, ChoiceCards, Popover } from '@salpland/ui'
import type { AgentThreadMode } from '../../app/workbench/agent/threads'
import { useAgentUi } from './AgentContext'

const MODES: { value: AgentThreadMode; label: string; description: string; icon: string }[] = [
  {
    value: 'ask',
    label: 'Ask first',
    description: 'You approve commands and tools of your own that it wants to use.',
    icon: 'hand'
  },
  {
    value: 'auto',
    label: 'Auto',
    description: 'Claude Code or Codex reviews each step and asks you when it is unsure.',
    icon: 'shield-check'
  },
  {
    value: 'full',
    label: 'Full access',
    description: 'Commands run on your computer without asking.',
    icon: 'zap'
  }
]

/** What a thread may do on its own. */
export function AgentModeMenu(props: { threadId: string; mode: AgentThreadMode }) {
  const ui = useAgentUi()
  const [open, setOpen] = createSignal(false)
  const current = () => MODES.find(mode => mode.value === props.mode)!
  return (
    <Popover
      open={open()}
      onOpenChange={setOpen}
      placement="top-start"
      ariaLabel="Access"
      class="w-72"
      renderTrigger={attributes => (
        <Button
          {...attributes}
          size="xs"
          variant="ghost"
          class="font-normal"
          icon={current().icon}
          trailingIcon="chevron-up"
          aria-label={`Access: ${current().label}`}
        >
          {current().label}
        </Button>
      )}
    >
      <ChoiceCards
        class="sm:grid-cols-1!"
        ariaLabel="Access"
        value={props.mode}
        options={MODES}
        onValueChange={value => {
          ui.run({ type: 'mode', thread: props.threadId, value: value as AgentThreadMode })
          setOpen(false)
        }}
      />
    </Popover>
  )
}
