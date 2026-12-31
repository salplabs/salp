import { createSignal, For, Show } from 'solid-js'
import {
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
  Switch,
  type SidebarAction
} from '@salplabs/ui'
import type { Extensions } from '../runtime/panels/extensions'
import { useSidebarPanelFocus } from '../sidebar/SidebarContext'
import { PanelLoading } from './PanelLoading'
import { PanelTree } from './PanelTree'

const SCOPES = [
  { id: 'bundled', title: 'Built in', icon: 'globe', label: 'Built-in extensions', empty: '' },
  {
    id: 'workspace',
    title: 'This Project',
    icon: 'folder-cog',
    label: 'Project extensions',
    empty: 'No extensions in this project'
  },
  {
    id: 'global',
    title: 'Global',
    icon: 'globe',
    label: 'Global extensions',
    empty: 'No global extensions'
  }
] as const

export function ExtensionsPanel(props: { extensions: Extensions }) {
  let filter: HTMLInputElement | undefined
  useSidebarPanelFocus('extensions', () => filter?.focus({ preventScroll: true }))
  const actions: SidebarAction[] = [
    {
      id: 'refresh',
      label: 'Refresh Extensions',
      icon: 'refresh-cw',
      get loading() {
        return props.extensions.loading()
      },
      get disabled() {
        return props.extensions.busy() || !props.extensions.available()
      },
      run: () => props.extensions.refresh()
    }
  ]
  return (
    <SidebarView
      title="Extensions"
      icon="puzzle"
      eyebrow="Salp"
      description="Tools, themes and pack contributions"
      meta={
        <Show when={props.extensions.available() && props.extensions.installedCount()}>
          <span>{`${props.extensions.installedCount()} installed`}</span>
        </Show>
      }
      busy={props.extensions.loading()}
      actions={actions}
      toolbar={
        <SidebarFilterInput
          label="Search installed extensions"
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
      <Show
        when={props.extensions.installedCount() > 0 || props.extensions.loading()}
        fallback={
          <Empty
            variant="sidebar"
            compact
            icon="puzzle"
            title={props.extensions.filter() ? 'No matching extensions' : 'No extensions installed'}
            description="Extensions add themes and data-only contributions. Place them in the global or project extension folder."
          />
        }
      >
        <SidebarSections storageKey="extensions">
          <For each={SCOPES}>
            {scope => (
              <Show when={scope.id !== 'bundled' || props.extensions.rows().bundled.length}>
                <SidebarSection
                  id={scope.id}
                  title={scope.title}
                  icon={scope.icon}
                  count={props.extensions.rows()[scope.id].length}
                >
                  <Show
                    when={props.extensions.rows()[scope.id].length}
                    fallback={
                      <Show
                        when={props.extensions.installedCount() || !props.extensions.loading()}
                        fallback={<PanelLoading label="Loading extensions" />}
                      >
                        <Empty
                          variant="inline"
                          title={props.extensions.filter() ? 'No matching extensions' : scope.empty}
                        />
                      </Show>
                    }
                  >
                    <PanelTree
                      revision={props.extensions.revision()}
                      label={scope.label}
                      items={props.extensions.rows()[scope.id]}
                      itemKey={row => row.key}
                      rowHeight={52}
                      typeAheadLabel={row => row.name}
                      prepareMenu={key => props.extensions.rowMenu(key)}
                      runMenu={id => props.extensions.runMenu(id)}
                      renderRow={context => (
                        <SidebarMediaRow
                          title={context.item.name}
                          subtitle={context.item.description}
                          icon={context.item.icon}
                          selected={context.selected}
                          focused={context.focused}
                          muted={!context.item.enabled}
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
                            <Show when={context.item.controllable}>
                              <span
                                onMouseDown={event => event.stopPropagation()}
                                onClick={event => event.stopPropagation()}
                              >
                                <Switch
                                  size="xs"
                                  ariaLabel={`${context.item.enabled ? 'Disable' : 'Enable'} ${context.item.name}`}
                                  checked={context.item.enabled}
                                  disabled={props.extensions.loading() || props.extensions.busy()}
                                  onCheckedChange={enabled =>
                                    props.extensions.enable(context.item.key, enabled)
                                  }
                                />
                              </span>
                            </Show>
                          }
                        />
                      )}
                    />
                  </Show>
                </SidebarSection>
              </Show>
            )}
          </For>
        </SidebarSections>
      </Show>
      <ConfirmationDialog
        ticket={props.extensions.confirmation()}
        pending={props.extensions.busy()}
        onResolve={(id, confirmed) => props.extensions.settle(id, confirmed)}
      />
    </SidebarView>
  )
}

function ExtensionErrors(props: { errors: string[] }) {
  // The list reuses the row for other extensions, which start closed.
  const [open, setOpen] = createSignal(() => (props.errors, false))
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
