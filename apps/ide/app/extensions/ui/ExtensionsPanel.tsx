import { createMemo, createSignal, For, lazy, Loading, Show } from 'solid-js'
import {
  Button,
  ConfirmationDialog,
  Popover,
  TreeActionButton,
  Empty,
  SidebarFilterInput,
  SidebarMediaRow,
  SidebarNotice,
  SidebarSection,
  SidebarSections,
  SidebarView,
  type SidebarAction
} from '@salplabs/ui'
import type { ExtensionAction, ExtensionRow, Extensions } from '../extensions'
import { useSidebarPanelFocus } from '~/shell/sidebar/ui/SidebarContext'
import { PanelLoading } from '~/shell/sidebar/ui/PanelLoading'
import { PanelTree } from '~/shell/sidebar/ui/PanelTree'

const ExtensionDetails = lazy(() =>
  import('./ExtensionDetails').then(module => ({ default: module.ExtensionDetails }))
)

const SECTIONS = [
  {
    id: 'project',
    title: 'This project',
    icon: 'folder-cog',
    empty: 'No extensions in this project'
  },
  { id: 'global', title: 'All projects', icon: 'globe', empty: 'None installed for all projects' },
  { id: 'available', title: 'Available', icon: 'puzzle', empty: 'No other extensions' }
] as const
const ACTIONS: Record<ExtensionAction, string> = {
  add: 'Add',
  install: 'Install',
  update: 'Update',
  allow: 'Allow'
}

export function ExtensionsPanel(props: { extensions: Extensions }) {
  let filter: HTMLInputElement | undefined
  useSidebarPanelFocus('extensions', () => filter?.focus({ preventScroll: true }))
  const actions: SidebarAction[] = [
    {
      id: 'refresh',
      label: 'Refresh extensions',
      icon: 'refresh-cw',
      get loading() {
        return props.extensions.loading()
      },
      get disabled() {
        return !!props.extensions.busy()
      },
      run: () => props.extensions.refresh()
    }
  ]
  return (
    <SidebarView
      title="Extensions"
      icon="puzzle"
      eyebrow="Salp"
      description="Tools, themes, languages and build steps"
      busy={props.extensions.loading()}
      actions={actions}
      toolbar={
        <SidebarFilterInput
          label="Search extensions"
          placeholder="Search extensions"
          value={props.extensions.filter()}
          onValueChange={value => props.extensions.setFilter(value)}
          inputRef={element => {
            filter = element
          }}
        />
      }
    >
      <Show when={props.extensions.error()}>
        <SidebarNotice tone="danger">{props.extensions.error()}</SidebarNotice>
      </Show>
      <Show when={props.extensions.scriptsBlocked()}>
        <SidebarNotice
          tone="warning"
          actions={
            <Button size="xs" variant="soft" onClick={() => props.extensions.allowScripts()}>
              Allow…
            </Button>
          }
        >
          This project has scripts that don’t run until you allow them.
        </SidebarNotice>
      </Show>
      <SidebarSections storageKey="extensions">
        <For each={SECTIONS}>
          {section => (
            <SidebarSection
              id={section.id}
              title={section.title}
              icon={section.icon}
              count={props.extensions.rows()[section.id].length}
              defaultOpen={
                section.id === 'available' ||
                props.extensions.rows()[section.id].length > 0 ||
                !!props.extensions.filter()
              }
            >
              <Show when={section.id === 'available' && props.extensions.catalogError()}>
                {error => <SidebarNotice tone="danger">{error()}</SidebarNotice>}
              </Show>
              <Show when={section.id === 'available' && props.extensions.stale()}>
                <SidebarNotice>
                  The registry can’t be reached, so this list may be outdated.
                </SidebarNotice>
              </Show>
              <Show
                when={props.extensions.rows()[section.id].length}
                fallback={
                  <Show
                    when={!props.extensions.loading()}
                    fallback={<PanelLoading label="Loading extensions" />}
                  >
                    <Show when={section.id !== 'available' || !props.extensions.catalogError()}>
                      <Empty
                        variant="inline"
                        title={props.extensions.filter() ? 'No matching extensions' : section.empty}
                      />
                    </Show>
                  </Show>
                }
              >
                <PanelTree
                  revision={props.extensions.revision()}
                  label={section.title}
                  items={props.extensions.rows()[section.id]}
                  itemKey={row => row.key}
                  rowHeight={52}
                  typeAheadLabel={row => row.name}
                  onOpen={row => props.extensions.open(row.key)}
                  prepareMenu={key => props.extensions.rowMenu(key)}
                  renderRow={context => (
                    <SidebarMediaRow
                      title={context.item.name}
                      subtitle={context.item.description}
                      icon={context.item.icon}
                      image={props.extensions.icon(context.item.iconUrl)}
                      selected={context.selected}
                      focused={context.focused}
                      muted={context.item.off}
                      badges={
                        <>
                          <Show when={context.item.version}>
                            <span class="text-3xs text-[var(--salp-text-dimmed)]">
                              {`v${context.item.version}`}
                            </span>
                          </Show>
                          <Show when={context.item.errors.length}>
                            <ExtensionErrors errors={context.item.errors} />
                          </Show>
                        </>
                      }
                      trailing={
                        <Show when={context.item.action}>
                          {action => (
                            <RowAction
                              extensions={props.extensions}
                              row={context.item}
                              action={action()}
                            />
                          )}
                        </Show>
                      }
                    />
                  )}
                />
              </Show>
            </SidebarSection>
          )}
        </For>
      </SidebarSections>
      <Show when={props.extensions.details.id()}>
        <Loading>
          <ExtensionDetails extensions={props.extensions} />
        </Loading>
      </Show>
      <ConfirmationDialog
        ticket={props.extensions.confirmation()}
        onResolve={(id, confirmed) => props.extensions.settle(id, confirmed)}
      />
    </SidebarView>
  )
}

/** A press on the button doesn't open the row that it is on. */
function RowAction(props: { extensions: Extensions; row: ExtensionRow; action: ExtensionAction }) {
  return (
    <span
      onMouseDown={event => event.stopPropagation()}
      onPointerDown={event => event.stopPropagation()}
      onClick={event => event.stopPropagation()}
      onDblClick={event => event.stopPropagation()}
    >
      <Button
        size="2xs"
        variant="soft"
        tone="primary"
        aria-label={`${ACTIONS[props.action]} ${props.row.name}`}
        loading={props.extensions.busy() === props.row.id}
        disabled={!!props.extensions.busy()}
        onClick={() => props.extensions.act(props.row)}
      >
        {ACTIONS[props.action]}
      </Button>
    </span>
  )
}

function ExtensionErrors(props: { errors: readonly string[] }) {
  // The list reuses the row for other extensions, which start closed.
  const text = createMemo(() => props.errors.join('\n'))
  const [open, setOpen] = createSignal(() => (text(), false))
  return (
    <Popover
      open={open()}
      onOpenChange={setOpen}
      title="Extension errors"
      ariaLabel="Extension errors"
      renderTrigger={attributes => (
        <TreeActionButton
          {...attributes}
          icon="circle-alert"
          label="Extension errors"
          reveal="always"
          class="text-[var(--salp-danger)]"
        />
      )}
    >
      <div class="max-w-80 space-y-2 text-xs">
        <For each={props.errors}>{error => <p>{error}</p>}</For>
      </div>
    </Popover>
  )
}
