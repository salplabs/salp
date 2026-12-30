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
  useSidebarSections,
  type SidebarAction
} from '@salpland/ui'
import type { WorldAction, WorldRow, Worlds } from '../runtime/panels/worlds'
import { useSidebarPanelFocus } from '../sidebar/SidebarContext'
import { PanelLoading } from './PanelLoading'
import { PanelTree } from './PanelTree'

const SECTIONS = [
  {
    id: 'project',
    title: 'Project Worlds',
    icon: 'map',
    rowIcon: 'globe',
    empty: 'No project worlds'
  },
  {
    id: 'minecraft',
    title: 'Minecraft Worlds',
    icon: 'globe',
    rowIcon: 'box',
    empty: 'No Minecraft worlds installed'
  },
  {
    id: 'server',
    title: 'Server Worlds',
    icon: 'server',
    rowIcon: 'server',
    empty: 'No server worlds yet'
  }
] as const
type Section = (typeof SECTIONS)[number]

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

export function WorldsPanel(props: { worlds: Worlds }) {
  let filter: HTMLInputElement | undefined
  const actions: SidebarAction[] = [
    {
      id: 'refresh',
      label: 'Refresh Worlds',
      icon: 'refresh-cw',
      get disabled() {
        return !props.worlds.available()
      },
      get loading() {
        return props.worlds.loading()
      },
      run: () => props.worlds.refresh()
    }
  ]
  // Each section owns its creation action, so it stays reachable while collapsed.
  const sectionActions: Partial<Record<Section['id'], SidebarAction[]>> = {
    project: [
      {
        id: 'new-world',
        label: 'New World…',
        icon: 'plus',
        get disabled() {
          return !props.worlds.canCreate()
        },
        run: () => props.worlds.create()
      }
    ],
    server: [
      {
        id: 'open-server',
        label: 'Open Server Panel',
        icon: 'server',
        run: () => props.worlds.openServer()
      },
      {
        id: 'new-server-world',
        label: 'New World…',
        icon: 'plus',
        get disabled() {
          return props.worlds.busy()
        },
        run: () => props.worlds.createServer()
      }
    ]
  }
  const offered = ({ id }: Section) =>
    id === 'project' || (id === 'server' ? props.worlds.serverAvailable() : props.worlds.desktop())
  return (
    <SidebarView
      title="World Explorer"
      icon="globe"
      eyebrow="Minecraft"
      description="Open and sync local worlds"
      meta={
        <Show when={props.worlds.listed()}>
          <span>{`${props.worlds.total()} ${props.worlds.total() === 1 ? 'world' : 'worlds'}`}</span>
        </Show>
      }
      busy={props.worlds.loading() || props.worlds.busy()}
      actions={actions}
      toolbar={
        <Show
          when={
            props.worlds.available() &&
            props.worlds.listed() &&
            (props.worlds.total() > 4 || !!props.worlds.filter())
          }
        >
          <SidebarFilterInput
            label="Filter worlds"
            placeholder="Filter worlds"
            value={props.worlds.filter()}
            onValueChange={value => props.worlds.setFilter(value)}
            inputRef={element => {
              filter = element
            }}
          />
        </Show>
      }
    >
      <Show when={props.worlds.error()}>
        <SidebarNotice tone="danger">{props.worlds.error()}</SidebarNotice>
      </Show>
      <Show
        when={props.worlds.available()}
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
            clearFilter={() => props.worlds.setFilter('')}
          />
          <For each={SECTIONS}>
            {section => (
              <Show when={offered(section)}>
                <SidebarSection
                  id={section.id}
                  title={section.title}
                  icon={section.icon}
                  count={props.worlds.rows()[section.id].length}
                  actions={sectionActions[section.id]}
                >
                  <Show
                    when={
                      section.id === 'minecraft' &&
                      props.worlds.canFilter() &&
                      !props.worlds.filter()
                    }
                  >
                    <Button size="xs" variant="soft" onClick={() => props.worlds.toggleAll()}>
                      {props.worlds.showAll() ? 'Show project worlds' : 'Show all worlds'}
                    </Button>
                  </Show>
                  <Show
                    when={props.worlds.rows()[section.id].length}
                    fallback={<NoWorlds section={section} worlds={props.worlds} />}
                  >
                    <PanelTree
                      revision={props.worlds.revision()}
                      label={section.title}
                      items={props.worlds.rows()[section.id]}
                      itemKey={row => row.key}
                      rowHeight={48}
                      typeAheadLabel={row => row.title}
                      onOpen={row => props.worlds.act(row, 'open')}
                      prepareMenu={key => props.worlds.rowMenu(key)}
                      runMenu={id => props.worlds.runMenu(id)}
                      renderRow={context => (
                        <SidebarMediaRow
                          title={context.item.title}
                          subtitle={context.item.subtitle}
                          icon={section.rowIcon}
                          image={props.worlds.preview(context.item)}
                          selected={context.selected}
                          focused={context.focused}
                          actions={
                            section.id === 'server' ? (
                              <ServerWorldActions row={context.item} worlds={props.worlds} />
                            ) : (
                              <WorldActions
                                row={context.item}
                                own={section.id === 'project'}
                                worlds={props.worlds}
                              />
                            )
                          }
                        />
                      )}
                    />
                  </Show>
                </SidebarSection>
              </Show>
            )}
          </For>
          <Show when={!props.worlds.desktop()}>
            <SidebarNotice icon="monitor">
              Syncing with Minecraft is available in Salp Desktop.
            </SidebarNotice>
          </Show>
        </SidebarSections>
      </Show>
      <ConfirmationDialog
        ticket={props.worlds.confirmation()}
        pending={props.worlds.busy()}
        onResolve={(id, confirmed) => props.worlds.settle(id, confirmed)}
      />
    </SidebarView>
  )
}

function NoWorlds(props: { section: Section; worlds: Worlds }) {
  const id = () => props.section.id
  const filtered = () => !!props.worlds.filter()
  const description = () => {
    if (filtered()) return undefined
    if (id() === 'project')
      return `Create a world in ${props.worlds.projectRoot() ?? 'the configured worlds folder'} to preview and sync it.`
    return id() === 'server'
      ? 'Create a test world, or push a project or Minecraft world here to test with it.'
      : undefined
  }
  return (
    <Show
      when={props.worlds.listed() || !props.worlds.loading()}
      fallback={<PanelLoading label="Loading worlds" />}
    >
      <Show
        when={id() !== 'minecraft' || !props.worlds.listed() || props.worlds.minecraftFound()}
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
        <Empty
          variant="sidebar"
          compact
          icon={id() === 'minecraft' ? 'box' : props.section.icon}
          title={filtered() ? 'No matching worlds' : props.section.empty}
          description={description()}
          actions={
            <Show when={!filtered() && id() !== 'minecraft'}>
              <Button
                size="sm"
                variant="soft"
                icon="plus"
                label="New World"
                disabled={id() === 'project' && !props.worlds.canCreate()}
                onClick={() =>
                  id() === 'project' ? props.worlds.create() : props.worlds.createServer()
                }
              />
            </Show>
          }
        />
      </Show>
    </Show>
  )
}

function WorldButton(props: {
  row: WorldRow
  worlds: Worlds
  action: WorldAction
  icon: string
  label: string
  disabled?: boolean
}) {
  return (
    <TreeActionButton
      icon={props.icon}
      label={props.label}
      size="xs"
      variant="ghost"
      disabled={props.worlds.busy() || props.disabled}
      onClick={event => {
        event.stopPropagation()
        props.worlds.act(props.row, props.action)
      }}
    />
  )
}

function ServerWorldActions(props: { row: WorldRow; worlds: Worlds }) {
  return (
    <Show
      when={!props.row.active}
      fallback={<span class="px-1 text-2xs text-[var(--salp-text-muted)]">Active</span>}
    >
      <WorldButton
        row={props.row}
        worlds={props.worlds}
        action="open"
        icon="circle-check"
        label="Activate"
      />
    </Show>
  )
}

function WorldActions(props: { row: WorldRow; own: boolean; worlds: Worlds }) {
  return (
    <>
      <WorldButton
        row={props.row}
        worlds={props.worlds}
        action="open"
        icon={props.own ? 'eye' : 'play'}
        label={props.own ? 'Open' : 'Play'}
      />
      <WorldButton
        row={props.row}
        worlds={props.worlds}
        action="export"
        icon="globe"
        label="Export .mcworld"
      />
      <WorldButton
        row={props.row}
        worlds={props.worlds}
        action="template"
        icon="package"
        label="Export .mctemplate"
      />
      <Show when={props.worlds.desktop()}>
        <WorldButton
          row={props.row}
          worlds={props.worlds}
          action={props.own ? 'push' : 'pull'}
          icon={props.own ? 'upload' : 'download'}
          label={props.own ? 'Push to Minecraft' : 'Pull into Project'}
          disabled={props.own && !props.worlds.canSync()}
        />
      </Show>
      <Show when={props.worlds.serverAvailable()}>
        <WorldButton
          row={props.row}
          worlds={props.worlds}
          action="pushServer"
          icon="server"
          label="Push to Server"
        />
      </Show>
    </>
  )
}
