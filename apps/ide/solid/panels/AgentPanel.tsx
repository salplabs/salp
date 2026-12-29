import { For, Show } from 'solid-js'
import {
  Button,
  Kbd,
  Empty,
  SidebarFilterInput,
  SidebarNotice,
  SidebarSection,
  SidebarSections,
  SidebarView,
  SidebarViewChip,
  type SidebarAction
} from '@salpland/ui'
import { useSidebarPanelFocus } from '../sidebar/SidebarContext'
import type { AgentThreads } from '../runtime/panels/agentThreads'
import { ThreadTree } from './ThreadTree'

const SECTIONS = [
  { id: 'pinned', title: 'Pinned', icon: 'pin' },
  { id: 'needsYou', title: 'Needs you', icon: 'hand' },
  { id: 'working', title: 'Working', icon: 'activity' },
  { id: 'snoozed', title: 'Snoozed', icon: 'moon' }
] as const

export function AgentPanel(props: { threads: AgentThreads }) {
  let filter: HTMLInputElement | undefined
  const state = () => props.threads.state
  const agent = () => props.threads.agent
  const actions: SidebarAction[] = [
    { id: 'new', label: 'New thread', icon: 'plus', run: () => agent().newThread() }
  ]
  const storageError = () => state().reviewStorageError ?? state().threadStorageError
  useSidebarPanelFocus('agent', () => filter?.focus({ preventScroll: true }))
  return (
    <SidebarView
      title="Agent"
      icon="bot"
      eyebrow="Salp"
      description={state().description}
      meta={
        <Show
          when={props.threads.running()}
          fallback={
            <Show when={props.threads.count()}>
              <span>{`${props.threads.count()} ${props.threads.count() === 1 ? 'thread' : 'threads'}`}</span>
            </Show>
          }
        >
          <SidebarViewChip
            label={`${props.threads.running()} running`}
            color="var(--salp-accent)"
          />
        </Show>
      }
      busy={!!props.threads.running()}
      actions={actions}
      toolbar={
        <Button
          size="sm"
          class="w-full justify-start"
          variant="soft"
          icon="sparkles"
          label="Ask the agent…"
          trailing={<Kbd keys={['mod', 'I']} />}
          disabled={!state().canEdit}
          onClick={() => agent().requestSummon()}
        />
      }
    >
      <Show when={state().reviewLoading}>
        <SidebarNotice icon="loader-circle">Restoring changes to review…</SidebarNotice>
      </Show>
      <Show when={state().hostError}>
        <SidebarNotice
          tone="danger"
          actions={
            <Button
              size="xs"
              variant="link"
              disabled={state().reviewLoading}
              onClick={() => props.threads.run(agent().refreshStatus)}
            >
              Check connection
            </Button>
          }
        >
          <span class="flex min-w-0 flex-col gap-1">
            <span class="font-medium text-[var(--salp-text-highlighted)]">
              Agent host unavailable
            </span>
            <span>{state().hostError}</span>
          </span>
        </SidebarNotice>
      </Show>
      <Show when={storageError()}>
        <SidebarNotice
          tone="warning"
          actions={
            <Button
              size="xs"
              variant="link"
              disabled={state().reviewLoading}
              onClick={() => props.threads.run(agent().retryStorage)}
            >
              Retry
            </Button>
          }
        >
          {storageError()}
        </SidebarNotice>
      </Show>
      <Show when={state().undoText}>
        {text => (
          <SidebarNotice
            icon="undo-2"
            actions={
              <Button size="xs" variant="link" onClick={() => agent().undo()}>
                Undo
              </Button>
            }
          >
            {text()}
          </SidebarNotice>
        )}
      </Show>
      <SidebarSections storageKey="agent">
        <For each={SECTIONS}>
          {section => (
            <Show when={props.threads.sections()[section.id].length}>
              <SidebarSection
                id={section.id}
                title={section.title}
                icon={section.icon}
                count={props.threads.sections()[section.id].length}
                fit
              >
                <ThreadTree
                  label={section.title}
                  nodes={props.threads.sections()[section.id]}
                  threads={props.threads}
                />
              </SidebarSection>
            </Show>
          )}
        </For>
        <SidebarSection
          id="done"
          title="Done"
          icon="history"
          count={props.threads.sections().done.length}
        >
          <Show when={props.threads.count() > 6 || !!props.threads.filter()}>
            <div class="px-2 py-1.5">
              <SidebarFilterInput
                label="Search threads"
                placeholder="Search threads"
                value={props.threads.filter()}
                onValueChange={value => props.threads.setFilter(value)}
                inputRef={element => {
                  filter = element
                }}
              />
            </div>
          </Show>
          <Show
            when={
              props.threads.sections().done.length ||
              props.threads.sections().archived.length ||
              SECTIONS.some(section => props.threads.sections()[section.id].length)
            }
            fallback={
              <Empty
                variant="sidebar"
                compact
                icon="message-square"
                title={props.threads.filter() ? 'No matching threads' : 'No threads yet'}
                description={
                  props.threads.filter()
                    ? 'Try another title or provider.'
                    : 'Press ⌘I anywhere and describe a feature or a fix. Your files change only when you keep the result.'
                }
                actions={
                  props.threads.filter() ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      label="Clear search"
                      onClick={() => props.threads.setFilter('')}
                    />
                  ) : undefined
                }
              />
            }
          >
            <ThreadTree
              label="Done"
              nodes={props.threads.sections().done}
              threads={props.threads}
            />
          </Show>
        </SidebarSection>
        <Show when={props.threads.sections().archived.length}>
          <SidebarSection
            id="archived"
            title="Archived"
            icon="archive"
            count={props.threads.sections().archived.length}
            defaultOpen={false}
          >
            <ThreadTree
              label="Archived"
              nodes={props.threads.sections().archived}
              threads={props.threads}
            />
          </SidebarSection>
        </Show>
      </SidebarSections>
    </SidebarView>
  )
}
