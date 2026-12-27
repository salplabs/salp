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
  SidebarViewChip
} from '@salpland/ui'
import { useSidebarPanelFocus } from '../sidebar/SidebarContext'
import { AgentThreads } from './AgentThreads'
import type { AgentPanelCommands, AgentPanelSnapshot } from './contracts'

const SECTIONS = [
  { id: 'pinned', title: 'Pinned', icon: 'pin' },
  { id: 'needsYou', title: 'Needs you', icon: 'hand' },
  { id: 'working', title: 'Working', icon: 'activity' },
  { id: 'snoozed', title: 'Snoozed', icon: 'moon' }
] as const

export function AgentPanel(props: { state: AgentPanelSnapshot; commands: AgentPanelCommands }) {
  let filter: HTMLInputElement | undefined
  useSidebarPanelFocus('agent', () => filter?.focus({ preventScroll: true }))
  return (
    <SidebarView
      title="Agent"
      icon="bot"
      eyebrow="Salp"
      description={props.state.description}
      meta={
        props.state.running ? (
          <SidebarViewChip label={`${props.state.running} running`} color="var(--salp-accent)" />
        ) : props.state.threadCount ? (
          <span>{`${props.state.threadCount} ${props.state.threadCount === 1 ? 'thread' : 'threads'}`}</span>
        ) : undefined
      }
      busy={!!props.state.running}
      actions={[
        {
          id: 'new',
          label: 'New thread',
          icon: 'plus',
          run: () => props.commands.newThread()
        }
      ]}
      toolbar={
        <Button
          size="sm"
          class="w-full justify-start"
          variant="soft"
          icon="sparkles"
          label="Ask the agent…"
          trailing={<Kbd keys={['mod', 'I']} />}
          disabled={!props.state.canEdit}
          onClick={() => props.commands.summon()}
        />
      }
    >
      <Show when={props.state.loading}>
        <SidebarNotice icon="loader-circle">Restoring changes to review…</SidebarNotice>
      </Show>
      <Show when={props.state.error}>
        <SidebarNotice
          tone="danger"
          actions={
            <Button
              size="xs"
              variant="link"
              disabled={props.state.loading}
              onClick={() => props.commands.refresh()}
            >
              Check connection
            </Button>
          }
        >
          <span class="flex min-w-0 flex-col gap-1">
            <span class="font-medium text-[var(--salp-text-highlighted)]">
              Agent host unavailable
            </span>
            <span>{props.state.error}</span>
          </span>
        </SidebarNotice>
      </Show>
      <Show when={props.state.storageError}>
        <SidebarNotice
          tone="warning"
          actions={
            <Button
              size="xs"
              variant="link"
              disabled={props.state.loading}
              onClick={() => props.commands.retryStorage()}
            >
              Retry
            </Button>
          }
        >
          {props.state.storageError}
        </SidebarNotice>
      </Show>
      <Show when={props.state.undo}>
        {text => (
          <SidebarNotice
            icon="undo-2"
            actions={
              <Button size="xs" variant="link" onClick={() => props.commands.undo()}>
                Undo
              </Button>
            }
          >
            {text()}
          </SidebarNotice>
        )}
      </Show>
      <SidebarSections storageKey="agent">
        <For each={SECTIONS} keyed>
          {section => (
            <Show when={props.state[section.id].length}>
              <SidebarSection
                id={section.id}
                title={section.title}
                icon={section.icon}
                count={props.state[section.id].length}
                fit
              >
                <AgentThreads
                  label={section.title}
                  threads={props.state[section.id]}
                  state={props.state}
                  commands={props.commands}
                />
              </SidebarSection>
            </Show>
          )}
        </For>
        <SidebarSection id="done" title="Done" icon="history" count={props.state.done.length}>
          <Show when={props.state.threadCount > 6 || !!props.state.filter}>
            <div class="px-2 py-1.5">
              <SidebarFilterInput
                label="Search threads"
                placeholder="Search threads"
                value={props.state.filter}
                onValueChange={value => props.commands.filter(value)}
                inputRef={element => {
                  filter = element
                }}
              />
            </div>
          </Show>
          <Show
            when={
              props.state.done.length ||
              props.state.archived.length ||
              SECTIONS.some(section => props.state[section.id].length)
            }
            fallback={
              <Empty
                variant="sidebar"
                compact
                icon="message-square"
                title={props.state.filter ? 'No matching threads' : 'No threads yet'}
                description={
                  props.state.filter
                    ? 'Try another title or provider.'
                    : 'Press ⌘I anywhere and describe a feature or a fix. Your files change only when you keep the result.'
                }
                actions={
                  props.state.filter ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      label="Clear search"
                      onClick={() => props.commands.filter('')}
                    />
                  ) : undefined
                }
              />
            }
          >
            <AgentThreads
              label="Done"
              threads={props.state.done}
              state={props.state}
              commands={props.commands}
            />
          </Show>
        </SidebarSection>
        <Show when={props.state.archived.length}>
          <SidebarSection
            id="archived"
            title="Archived"
            icon="archive"
            count={props.state.archived.length}
            defaultOpen={false}
          >
            <AgentThreads
              label="Archived"
              threads={props.state.archived}
              state={props.state}
              commands={props.commands}
            />
          </SidebarSection>
        </Show>
      </SidebarSections>
    </SidebarView>
  )
}
