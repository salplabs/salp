import { For, Show } from 'solid-js'
import {
  Button,
  ConfirmationDialog,
  TreeActionButton,
  SidebarNotice,
  Empty,
  SidebarFilterInput,
  SidebarMediaRow,
  SidebarSection,
  SidebarSections,
  SidebarView,
  useSidebarSections
} from '@salpland/ui'
import { useSidebarPanelFocus } from '../sidebar/SidebarContext'
import { PanelLoading } from './PanelLoading'
import { PanelTree } from './PanelTree'
import type { WorldsPanelCommands, WorldsPanelSnapshot } from './contracts'

const sectionTitle = {
  project: 'Project Worlds',
  minecraft: 'Minecraft Worlds',
  server: 'Server Worlds'
} as const
const sectionIcon = { project: 'map', minecraft: 'globe', server: 'server' } as const
const emptyTitle = {
  project: 'No project worlds',
  minecraft: 'No Minecraft worlds installed',
  server: 'No server worlds yet'
} as const

/** Register under SidebarSections so a navigation request can expand it. */
function WorldsPanelFocus(props: { focus(): void; clearFilter(): void }) {
  const sections = useSidebarSections()
  useSidebarPanelFocus('worlds', request => {
    if (request.section === 'server') {
      sections?.setOpen('server', true)
      props.clearFilter()
    }
    props.focus()
  })
  return null
}

export function WorldsPanel(props: { state: WorldsPanelSnapshot; commands: WorldsPanelCommands }) {
  // Each section owns its creation action, so it stays reachable while collapsed.
  const sectionActions = (location: 'project' | 'minecraft' | 'server') =>
    location === 'project'
      ? [
          {
            id: 'new-world',
            label: 'New World…',
            icon: 'plus',
            disabled: !props.state.canCreate,
            run: () => props.commands.create()
          }
        ]
      : location === 'server'
        ? [
            {
              id: 'open-server',
              label: 'Open Server Panel',
              icon: 'server',
              run: () => props.commands.openServer()
            },
            {
              id: 'new-server-world',
              label: 'New World…',
              icon: 'plus',
              disabled: props.state.busy,
              run: () => props.commands.createServer()
            }
          ]
        : undefined
  let filter: HTMLInputElement | undefined
  return (
    <SidebarView
      title="World Explorer"
      icon="globe"
      eyebrow="Minecraft"
      description="Open and sync local worlds"
      meta={
        props.state.listed ? (
          <span>{`${props.state.total} ${props.state.total === 1 ? 'world' : 'worlds'}`}</span>
        ) : undefined
      }
      busy={props.state.loading || props.state.busy}
      actions={[
        {
          id: 'refresh',
          label: 'Refresh Worlds',
          icon: 'refresh-cw',
          disabled: !props.state.available,
          loading: props.state.loading,
          run: () => props.commands.refresh()
        }
      ]}
      toolbar={
        <Show
          when={
            props.state.available &&
            props.state.listed &&
            (props.state.total > 4 || !!props.state.filter)
          }
        >
          <SidebarFilterInput
            label="Filter worlds"
            placeholder="Filter worlds"
            value={props.state.filter}
            onValueChange={value => props.commands.filter(value)}
            inputRef={element => {
              filter = element
            }}
          />
        </Show>
      }
    >
      <Show when={props.state.error}>
        <SidebarNotice tone="danger">{props.state.error}</SidebarNotice>
      </Show>
      <Show
        when={props.state.available}
        fallback={
          <Empty
            variant="sidebar"
            compact
            icon="folder-open"
            title="Open a project folder"
            description="World Explorer needs a project to list and sync worlds."
          />
        }
      >
        <SidebarSections storageKey="worlds">
          <WorldsPanelFocus
            focus={() => filter?.focus({ preventScroll: true })}
            clearFilter={() => props.commands.filter('')}
          />
          <For each={['project', 'minecraft', 'server'] as const}>
            {location => (
              <Show
                when={
                  location === 'project' ||
                  (props.state.desktop && (location !== 'server' || props.state.serverAvailable))
                }
              >
                <SidebarSection
                  id={location}
                  title={sectionTitle[location]}
                  icon={sectionIcon[location]}
                  count={props.state.rows.filter(row => row.location === location).length}
                  actions={sectionActions(location)}
                >
                  <Show
                    when={
                      location !== 'minecraft' ||
                      !props.state.listed ||
                      props.state.minecraftRoots.length
                    }
                    fallback={
                      <Empty
                        variant="sidebar"
                        compact
                        icon="search-x"
                        tone="warning"
                        title="Minecraft worlds folder not found"
                        description="Install Minecraft Bedrock or set SALP_COM_MOJANG_PATH to your com.mojang folder."
                      />
                    }
                  >
                    <Show
                      when={props.state.rows.some(row => row.location === location)}
                      fallback={
                        props.state.loading && !props.state.listed ? (
                          <PanelLoading label="Loading worlds" />
                        ) : (
                          <Empty
                            variant="sidebar"
                            compact
                            icon={
                              location === 'project'
                                ? 'map'
                                : location === 'server'
                                  ? 'server'
                                  : 'box'
                            }
                            title={props.state.filter ? 'No matching worlds' : emptyTitle[location]}
                            description={
                              props.state.filter
                                ? undefined
                                : location === 'project'
                                  ? `Create a world in ${props.state.projectRoot ?? 'the configured worlds folder'} to preview and sync it.`
                                  : location === 'server'
                                    ? 'Create a test world, or push a project or Minecraft world here to test with it.'
                                    : undefined
                            }
                            actions={
                              props.state.filter ? undefined : location === 'project' ? (
                                <Button
                                  size="sm"
                                  variant="soft"
                                  icon="plus"
                                  label="New World"
                                  disabled={!props.state.canCreate}
                                  onClick={() => props.commands.create()}
                                />
                              ) : location === 'server' ? (
                                <Button
                                  size="sm"
                                  variant="soft"
                                  icon="plus"
                                  label="New World"
                                  onClick={() => props.commands.createServer()}
                                />
                              ) : undefined
                            }
                          />
                        )
                      }
                    >
                      <PanelTree
                        revision={props.state.revision}
                        label={sectionTitle[location]}
                        items={props.state.rows.filter(row => row.location === location)}
                        itemKey={row => row.key}
                        rowHeight={48}
                        typeAheadLabel={row => row.displayName ?? row.name}
                        onOpen={row => props.commands.act(row.key, 'open')}
                        prepareMenu={key => props.commands.prepareMenu(key)}
                        runMenu={id => props.commands.runMenu(id)}
                        renderRow={context => (
                          <SidebarMediaRow
                            title={context.item.displayName ?? context.item.name}
                            subtitle={context.item.subtitle}
                            icon={
                              location === 'project'
                                ? 'globe'
                                : location === 'server'
                                  ? 'server'
                                  : 'box'
                            }
                            image={context.item.preview}
                            selected={context.selected}
                            focused={context.focused}
                            actions={
                              <Show
                                when={location !== 'server'}
                                fallback={
                                  <Show
                                    when={!context.item.active}
                                    fallback={
                                      <span class="px-1 text-2xs text-[var(--salp-text-muted)]">
                                        Active
                                      </span>
                                    }
                                  >
                                    <TreeActionButton
                                      icon="circle-check"
                                      label="Activate"
                                      size="xs"
                                      variant="ghost"
                                      disabled={props.state.busy}
                                      onClick={event => {
                                        event.stopPropagation()
                                        props.commands.act(context.item.key, 'open')
                                      }}
                                    />
                                  </Show>
                                }
                              >
                                <TreeActionButton
                                  icon={location === 'project' ? 'eye' : 'play'}
                                  label={location === 'project' ? 'Open' : 'Play'}
                                  size="xs"
                                  variant="ghost"
                                  disabled={props.state.busy}
                                  onClick={event => {
                                    event.stopPropagation()

                                    props.commands.act(context.item.key, 'open')
                                  }}
                                />
                                <TreeActionButton
                                  icon="globe"
                                  label="Export .mcworld"
                                  size="xs"
                                  variant="ghost"
                                  disabled={props.state.busy}
                                  onClick={event => {
                                    event.stopPropagation()

                                    props.commands.act(context.item.key, 'export')
                                  }}
                                />
                                <TreeActionButton
                                  icon="package"
                                  label="Export .mctemplate"
                                  size="xs"
                                  variant="ghost"
                                  disabled={props.state.busy}
                                  onClick={event => {
                                    event.stopPropagation()

                                    props.commands.act(context.item.key, 'template')
                                  }}
                                />
                                <Show when={props.state.desktop}>
                                  <TreeActionButton
                                    icon={location === 'project' ? 'upload' : 'download'}
                                    label={
                                      location === 'project'
                                        ? 'Push to Minecraft'
                                        : 'Pull into Project'
                                    }
                                    size="xs"
                                    variant="ghost"
                                    disabled={
                                      props.state.busy ||
                                      (location === 'project' && !props.state.canSync)
                                    }
                                    onClick={event => {
                                      event.stopPropagation()

                                      props.commands.act(
                                        context.item.key,
                                        location === 'project' ? 'push' : 'pull'
                                      )
                                    }}
                                  />
                                </Show>
                                <Show when={props.state.serverAvailable}>
                                  <TreeActionButton
                                    icon="server"
                                    label="Push to Server"
                                    size="xs"
                                    variant="ghost"
                                    disabled={props.state.busy}
                                    onClick={event => {
                                      event.stopPropagation()
                                      props.commands.act(context.item.key, 'pushServer')
                                    }}
                                  />
                                </Show>
                              </Show>
                            }
                          />
                        )}
                      />
                    </Show>
                  </Show>
                </SidebarSection>
              </Show>
            )}
          </For>
          <Show when={!props.state.desktop}>
            <SidebarNotice icon="monitor">
              Syncing with Minecraft is available in Salp Desktop.
            </SidebarNotice>
          </Show>
        </SidebarSections>
      </Show>
      <ConfirmationDialog
        ticket={
          props.state.confirmation
            ? {
                id: props.state.confirmation.token,
                title:
                  props.state.confirmation.kind === 'delete'
                    ? `Delete “${props.state.confirmation.name}”?`
                    : props.state.confirmation.kind === 'pushServer'
                      ? `Push “${props.state.confirmation.name}” to the server?`
                      : `Sync “${props.state.confirmation.name}”?`,
                description: props.state.confirmation.description,
                confirmLabel: props.state.confirmation.action,
                danger: props.state.confirmation.kind === 'delete'
              }
            : null
        }
        pending={props.state.busy}
        onResolve={(token, confirmed) => props.commands.settle(Number(token), confirmed)}
      />
    </SidebarView>
  )
}
