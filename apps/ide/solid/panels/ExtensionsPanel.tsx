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
  Switch
} from '@salpland/ui'
import { useSidebarPanelFocus } from '../sidebar/SidebarContext'
import { PanelLoading } from './PanelLoading'
import { PanelTree } from './PanelTree'
import type { ExtensionsPanelCommands, ExtensionsPanelSnapshot } from './contracts'

export function ExtensionsPanel(props: {
  state: ExtensionsPanelSnapshot
  commands: ExtensionsPanelCommands
}) {
  let filter: HTMLInputElement | undefined
  useSidebarPanelFocus('extensions', () => filter?.focus({ preventScroll: true }))
  return (
    <SidebarView
      title="Extensions"
      icon="puzzle"
      eyebrow="Salp"
      description="Tools, themes and pack contributions"
      meta={
        props.state.available && props.state.installedCount ? (
          <span>{`${props.state.installedCount} installed`}</span>
        ) : undefined
      }
      busy={props.state.loading}
      actions={[
        {
          id: 'refresh',
          label: 'Refresh Extensions',
          icon: 'refresh-cw',
          loading: props.state.loading,
          disabled: props.state.busy || !props.state.available,
          run: () => props.commands.refresh()
        }
      ]}
      toolbar={
        <SidebarFilterInput
          label="Search installed extensions"
          placeholder="Search extensions"
          value={props.state.filter}
          onValueChange={value => props.commands.filter(value)}
          inputRef={element => {
            filter = element
          }}
        />
      }
    >
      <Show when={props.state.error}>
        <SidebarNotice tone="danger">{props.state.error}</SidebarNotice>
      </Show>
      <Show
        when={props.state.installedCount > 0 || props.state.loading}
        fallback={
          <Empty
            variant="sidebar"
            compact
            icon="puzzle"
            title={props.state.filter ? 'No matching extensions' : 'No extensions installed'}
            description="Extensions add themes and data-only contributions. Place them in the global or project extension folder."
          />
        }
      >
        <SidebarSections storageKey="extensions">
          <For
            each={(['bundled', 'workspace', 'global'] as const).filter(
              scope => scope !== 'bundled' || props.state.rows.some(row => row.scope === 'bundled')
            )}
          >
            {scope => (
              <SidebarSection
                id={scope}
                title={
                  scope === 'bundled'
                    ? 'Built in'
                    : scope === 'workspace'
                      ? 'This Project'
                      : 'Global'
                }
                icon={scope === 'workspace' ? 'folder-cog' : 'globe'}
                count={props.state.rows.filter(row => row.scope === scope).length}
              >
                <Show
                  when={props.state.rows.some(row => row.scope === scope)}
                  fallback={
                    props.state.loading && !props.state.installedCount ? (
                      <PanelLoading label="Loading extensions" />
                    ) : (
                      <Empty
                        variant="inline"
                        title={
                          props.state.filter
                            ? 'No matching extensions'
                            : scope === 'workspace'
                              ? 'No extensions in this project'
                              : 'No global extensions'
                        }
                      />
                    )
                  }
                >
                  <PanelTree
                    revision={props.state.revision}
                    label={
                      scope === 'bundled'
                        ? 'Built-in extensions'
                        : scope === 'workspace'
                          ? 'Project extensions'
                          : 'Global extensions'
                    }
                    items={props.state.rows.filter(row => row.scope === scope)}
                    itemKey={row => row.key}
                    rowHeight={52}
                    typeAheadLabel={row => row.name}
                    prepareMenu={key => props.commands.prepareMenu(key)}
                    runMenu={id => props.commands.runMenu(id)}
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
                          <Show when={context.item.valid && context.item.controllable !== false}>
                            <span
                              onMouseDown={event => event.stopPropagation()}
                              onClick={event => event.stopPropagation()}
                            >
                              <Switch
                                size="xs"
                                ariaLabel={`${context.item.enabled ? 'Disable' : 'Enable'} ${context.item.name}`}
                                checked={context.item.enabled}
                                disabled={props.state.loading || props.state.busy}
                                onCheckedChange={enabled =>
                                  props.commands.enable(context.item.key, enabled)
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
            )}
          </For>
        </SidebarSections>
      </Show>
      <ConfirmationDialog
        ticket={
          props.state.confirmation
            ? {
                id: props.state.confirmation.token,
                title: 'Delete extension',
                description: `Delete ${props.state.confirmation.name} and its files?`,
                confirmLabel: 'Delete',
                danger: true
              }
            : null
        }
        pending={props.state.busy}
        onResolve={(token, confirmed) => props.commands.settleDelete(Number(token), confirmed)}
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
