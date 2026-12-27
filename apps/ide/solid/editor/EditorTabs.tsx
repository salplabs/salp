import { useEditorServices } from './useEditorServices'
import { For, Show } from 'solid-js'
import { FileTab, TabAction, TabGroup, TabList, TabStrip, ToolbarButton } from '@salpland/ui'
import type { EditorGroupServices, EditorGroupSnapshot, EditorTabSnapshot } from './contracts'
import { EditorFeatureMenu } from './EditorFeatureMenu'

function EditorTab(props: {
  tab: EditorTabSnapshot
  group: EditorGroupSnapshot
  services: EditorGroupServices | undefined
  panelId: string
}) {
  const { value: services, current: commands } = useEditorServices(() => props.services)
  const openActions = (event: MouseEvent | KeyboardEvent) => {
    event.preventDefault()
    event.stopPropagation()
    commands()?.select(props.tab.id)
    commands()?.openMenu(props.tab.id)
  }
  return (
    <FileTab
      label={props.tab.label}
      kind={props.tab.kind}
      aria-description={props.tab.path || props.tab.title}
      icon={props.tab.icon}
      backIcon={props.tab.backIcon}
      color={props.tab.color}
      preview={props.tab.preview}
      dirty={props.tab.dirty}
      saving={props.tab.saving}
      status={props.tab.status}
      collapsed={props.tab.collapsed}
      count={props.tab.count}
      onExpand={() => commands()?.toggleGroup(props.tab.id)}
      onClose={() => commands()?.close(props.tab.id)}
      closeVisibility={props.tab.dirty || !props.tab.selected ? 'hover' : 'always'}
      value={props.tab.id}
      controlsId={props.panelId}
      selectOnPointerDown={false}
      class="salp-editor-tab"
      data-tab-id={props.tab.id}
      onPointerDown={event => commands()?.tabEvent(props.tab.id, 'pointerDown', event)}
      onMouseDown={event => commands()?.tabEvent(props.tab.id, 'mouseDown', event)}
      onClick={event => {
        commands()?.tabEvent(props.tab.id, 'click', event)
        event.preventDefault()
      }}
      onDblClick={() => commands()?.pin(props.tab.id)}
      onAuxClick={event => {
        if (event.button === 1) {
          event.preventDefault()
          commands()?.close(props.tab.id)
        }
      }}
      onContextMenu={openActions}
      onKeyDown={event => {
        if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey))
          openActions(event)
        else commands()?.tabEvent(props.tab.id, 'keyDown', event)
      }}
      renderLeading={content => (
        <EditorFeatureMenu
          menu={props.group.featureMenu}
          tabId={props.tab.id}
          browse={props.tab.menu}
          services={services()}
          renderTrigger={attributes => (
            <TabAction
              {...attributes}
              label="Show files & actions"
              tooltip="Files & actions"
              class="size-6! min-h-6!"
            >
              {content}
            </TabAction>
          )}
        />
      )}
    />
  )
}
export function EditorTabs(props: {
  group: EditorGroupSnapshot
  services: EditorGroupServices | undefined
  panelId: string
  tabsRef: (element: HTMLDivElement) => void
  insertRef: (element: HTMLSpanElement) => void
}) {
  const { value: services, current: commands } = useEditorServices(() => props.services)
  const groupMenu = (tabId: string | undefined, event: MouseEvent | KeyboardEvent) => {
    event.preventDefault()
    event.stopPropagation()
    if (tabId) commands()?.openMenu(tabId, true)
  }
  return (
    <TabStrip
      class="salp-native-editor-tabs"
      focused={props.group.focused}
      data-salp-tab-strip
      actions={
        <Show when={props.group.canSplit}>
          <ToolbarButton
            icon="columns-2"
            label="Split editor right"
            variant="ghost"
            size="xs"
            onClick={() => commands()?.split()}
          />
        </Show>
      }
    >
      <TabList
        ariaLabel={`Editor group ${props.group.id}`}
        variant="strip"
        keyboardNavigation={false}
        ref={element => props.tabsRef(element)}
        onMouseDown={event => event.stopPropagation()}
      >
        <span
          ref={element => props.insertRef(element)}
          class="pointer-events-none absolute top-1/2 start-0 z-30 h-5 w-0.5 -translate-y-1/2 rounded-full bg-[var(--salp-accent)] opacity-0"
          aria-hidden="true"
        />
        <For each={props.group.sections} keyed={section => section.id}>
          {section => (
            <Show
              when={section().group}
              fallback={
                <For each={section().tabs} keyed={tab => tab.id}>
                  {tab => (
                    <EditorTab
                      tab={tab()}
                      group={props.group}
                      services={services()}
                      panelId={props.panelId}
                    />
                  )}
                </For>
              }
            >
              <TabGroup
                label={section().group?.label ?? ''}
                expanded={section().group?.expanded ?? false}
                color={section().group?.color}
                count={section().group?.count}
                dirty={section().group?.dirty}
                data-tab-group={section().group?.id}
                onExpandedChange={() => {
                  const tab = section().tabs[0]
                  if (tab) commands()?.toggleGroup(tab.id)
                }}
                headerProps={{
                  onContextMenu: event => groupMenu(section().tabs[0]?.id, event),
                  onKeyDown: event => {
                    if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey))
                      groupMenu(section().tabs[0]?.id, event)
                  }
                }}
                headerActions={
                  <EditorFeatureMenu
                    menu={props.group.featureMenu}
                    tabId={section().tabs[0]?.id ?? ''}
                    group
                    services={services()}
                    renderTrigger={attributes => (
                      <TabAction
                        {...attributes}
                        icon="ellipsis"
                        label={`Actions for ${section().group?.label}`}
                        tooltip="Group actions"
                      />
                    )}
                  />
                }
                collapsed={
                  <Show when={section().tabs[0]}>
                    {tab => (
                      <EditorTab
                        tab={tab()}
                        group={props.group}
                        services={services()}
                        panelId={props.panelId}
                      />
                    )}
                  </Show>
                }
              >
                <For each={section().tabs} keyed={tab => tab.id}>
                  {tab => (
                    <EditorTab
                      tab={tab()}
                      group={props.group}
                      services={services()}
                      panelId={props.panelId}
                    />
                  )}
                </For>
              </TabGroup>
            </Show>
          )}
        </For>
      </TabList>
    </TabStrip>
  )
}
