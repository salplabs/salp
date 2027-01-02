import { PROVIDER_LABELS } from '@salplabs/agent-host/protocol'
import { createSignal, onSettled, Show, untrack } from 'solid-js'
import {
  AgentThreadHeader,
  AgentWelcome,
  AgentWorkspace,
  Button,
  Empty,
  Menu,
  ToolbarButton,
  type MenuItem
} from '@salplabs/ui'
import { modelLabel } from '../models'
import { quoted } from '../threads/references'
import type { ToolActivity } from '../threads/outcomes'
import { panelMenuItems } from '~/shell/sidebar/ui/PanelTree'
import type { PanelMenu } from '~/shell/sidebar/panelContracts'
import { THREAD_TONES } from '../threads/threadTone'
import { AgentChangeTray } from './AgentChangeTray'
import { AgentComposer } from './AgentComposer'
import { AgentConnection } from './AgentConnection'
import { AgentQueue } from './AgentQueue'
import { AgentRequests } from './AgentRequests'
import { AgentTakes } from './AgentTakes'
import { AgentTranscript } from './AgentTranscript'
import { useAgent } from './AgentContext'

const ACTIVITY: { value: ToolActivity; label: string }[] = [
  { value: 'all', label: 'Show all' },
  { value: 'quiet', label: 'Hide successful' },
  { value: 'hidden', label: 'Hide all' },
  { value: 'zen', label: 'Zen: replies only' }
]
const starters = [
  'Add a glowing firefly mob that spawns at night',
  'Review the open file for mistakes',
  'Fix every problem in this project'
]
export function AgentConversation(props: { threadId: string }) {
  const ui = useAgent()
  const [menu, setMenu] = createSignal<PanelMenu>([])
  let focus: (() => void) | undefined
  const thread = () => ui.thread(props.threadId)
  const status = () => {
    if (ui.agent.providers.error.value) return 'Host unavailable'
    if (!ui.connected(thread()?.settings.provider)) return 'Not connected'
    return thread()
      ? `${PROVIDER_LABELS[thread()!.settings.provider]} · ${modelLabel(thread()!.settings.provider, thread()!.settings.model) || thread()!.settings.model}`
      : ''
  }
  const menuItems = (): MenuItem[][] => [
    // The sidebar renames in place, so renaming starts there.
    ...panelMenuItems(
      menu().map(group => group.filter(item => item.id !== 'rename')),
      item => ui.runMenu(props.threadId, item)
    ),
    [
      {
        id: 'activity',
        label: 'Tool activity',
        iconName: 'list-tree',
        children: [
          ACTIVITY.map(({ value, label }) => ({
            id: `activity:${value}`,
            label,
            checked: ui.activity() === value,
            onCheckedChange: () => ui.setActivity(value),
            closeOnSelect: true
          }))
        ]
      }
    ]
  ]
  const state = () => {
    const away = thread()?.rest
    if (away) return { label: away, tone: 'neutral' as const }
    const status = thread()?.status
    return status
      ? { label: status.label, tone: THREAD_TONES[status.kind], busy: status.kind === 'working' }
      : null
  }
  onSettled(() => untrack(() => ui.showPane(props.threadId)))
  return (
    <Show when={thread()} fallback={<Empty title="This thread was deleted" />}>
      {current => (
        <AgentWorkspace
          data-agent-thread
          header={
            <AgentThreadHeader
              title={current().title}
              status={status()}
              state={state()}
              actions={
                <>
                  <Show when={current().parent}>
                    {parent => (
                      <Button
                        size="xs"
                        variant="ghost"
                        icon={current().side ? 'message-circle' : 'corner-left-up'}
                        class="max-w-48"
                        aria-label={`Open ${parent().title}`}
                        onClick={() => ui.agent.actions.open(parent().id)}
                      >
                        <span class="truncate">
                          {current().side ? `Side chat of ${parent().title}` : parent().title}
                        </span>
                      </Button>
                    )}
                  </Show>
                  <Show when={current().rest}>
                    <Button
                      size="xs"
                      variant="soft"
                      icon="alarm-clock-off"
                      onClick={() => ui.agent.actions.wake(props.threadId)}
                    >
                      {current().waiting ? 'Start now' : 'Wake up'}
                    </Button>
                  </Show>
                  <Button
                    size="xs"
                    variant="ghost"
                    icon="plus"
                    onClick={() => ui.agent.actions.create()}
                  >
                    New thread
                  </Button>
                  <Menu
                    placement="bottom-end"
                    groups={menuItems()}
                    onOpenChange={open => {
                      if (open) setMenu(ui.menu(props.threadId))
                    }}
                    renderTrigger={attributes => (
                      <ToolbarButton
                        {...attributes}
                        size="xs"
                        icon="ellipsis"
                        label="Thread actions"
                        tooltip="Actions"
                      />
                    )}
                  />
                </>
              }
            />
          }
          context={
            <>
              <AgentConnection provider={current().settings.provider} />
              <AgentRequests threadId={props.threadId} />
              <AgentTakes jobId={props.threadId} />
              <AgentChangeTray threadId={props.threadId} />
              <AgentQueue threadId={props.threadId} />
            </>
          }
          composer={
            <AgentComposer
              threadId={props.threadId}
              variant="pane"
              focusRef={value => {
                focus = value
              }}
            />
          }
        >
          <Show
            when={current().started}
            fallback={
              <div class="min-h-0 flex-1 overflow-auto">
                <AgentWelcome
                  title={
                    current().side
                      ? 'Ask on the side'
                      : current().job
                        ? current().title
                        : 'What are we building?'
                  }
                  description={
                    current().side
                      ? `This chat knows what happened in ${current().parent?.title ?? 'its thread'} and changes nothing there.`
                      : current().job
                        ? 'The threads below this one work on it, and their changes come together here. Write a message to change the whole.'
                        : 'Describe a feature or a fix. The agent works in a draft: your files change only when you keep the result. Press ⌘I anywhere to ask without leaving your editor.'
                  }
                  starters={current().side || current().job || current().waiting ? [] : starters}
                  onStarter={text => {
                    ui.setDraft(props.threadId, text)
                    focus?.()
                  }}
                />
              </div>
            }
          >
            <AgentTranscript
              thread={current()}
              onQuote={text => {
                const draft = ui.draft(props.threadId).trim()
                ui.setDraft(props.threadId, `${draft ? `${draft}\n\n` : ''}${quoted(text)}`)
                focus?.()
              }}
            />
          </Show>
        </AgentWorkspace>
      )}
    </Show>
  )
}
