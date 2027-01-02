import { For, Show } from 'solid-js'
import {
  classes,
  FileTab,
  TabAction,
  TabGroup,
  TabList,
  TabStrip,
  ToolbarButton
} from '@salplabs/ui'
import type { EditorGroup, ShownTab as Tab } from '~/workbench/editor/group'
import { EditorFeatureMenu } from './EditorFeatureMenu'

const opensMenu = (event: KeyboardEvent) =>
  event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)

function EditorTab(props: { tab: Tab; group: EditorGroup; panelId: string }) {
  const openActions = (event: MouseEvent | KeyboardEvent) => {
    event.preventDefault()
    event.stopPropagation()
    props.group.select(props.tab.id)
    props.group.menu?.show(props.tab.id)
  }
  return (
    <FileTab
      label={props.tab.label()}
      kind={props.tab.kind()}
      aria-description={props.tab.path() || props.tab.title()}
      icon={props.tab.icon()}
      backIcon={props.tab.backIcon()}
      color={props.tab.color()}
      preview={props.tab.preview()}
      dirty={props.tab.dirty()}
      saving={props.tab.saving()}
      status={props.tab.status()}
      collapsed={props.tab.collapsed()}
      count={props.tab.count()}
      onExpand={() => props.group.toggleGroup(props.tab.id)}
      onClose={() => props.group.close(props.tab.id)}
      closeVisibility={props.tab.dirty() || !props.tab.selected() ? 'hover' : 'always'}
      value={props.tab.id}
      controlsId={props.panelId}
      selectOnPointerDown={false}
      class="salp-editor-tab"
      data-tab-id={props.tab.id}
      onPointerDown={event => props.group.onTabPointerDown(props.tab.id, event)}
      onMouseDown={event => props.group.onTabMouseDown(event)}
      onClick={event => {
        props.group.onTabClick(props.tab.id, event)
        event.preventDefault()
      }}
      onDblClick={() => props.group.pin(props.tab.id)}
      onAuxClick={event => {
        if (event.button === 1) {
          event.preventDefault()
          props.group.close(props.tab.id)
        }
      }}
      onContextMenu={openActions}
      onKeyDown={event => {
        if (opensMenu(event)) openActions(event)
        else if (event.target === event.currentTarget) props.group.onTabKeyDown(props.tab.id, event)
      }}
      renderLeading={content => (
        <EditorFeatureMenu
          menu={props.group.menu}
          tabId={props.tab.id}
          browse={props.tab.menu()}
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
  group: EditorGroup
  panelId: string
  tabsRef: (element: HTMLDivElement) => void
  insertRef: (element: HTMLSpanElement) => void
}) {
  const openGroupMenu = (tab: Tab | undefined, event: MouseEvent | KeyboardEvent) => {
    event.preventDefault()
    event.stopPropagation()
    if (tab) props.group.menu?.show(tab.id, true)
  }
  return (
    <TabStrip
      class={classes('salp-native-editor-tabs', props.group.kind() === 'empty' && 'hidden!')}
      focused={props.group.focused()}
      data-salp-tab-strip
      actions={
        <Show when={props.group.canSplit()}>
          <ToolbarButton
            icon="columns-2"
            label="Split editor right"
            variant="ghost"
            size="xs"
            onClick={() => props.group.split()}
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
        <For each={props.group.sections()} keyed={section => section.id}>
          {section => {
            const tabs = () => (
              <For each={section().tabs()} keyed={tab => tab.id}>
                {tab => <EditorTab tab={tab()} group={props.group} panelId={props.panelId} />}
              </For>
            )
            return (
              <Show when={section().group()} fallback={tabs()}>
                {group => (
                  <TabGroup
                    label={group().label()}
                    expanded={group().expanded()}
                    color={group().color()}
                    count={group().count()}
                    dirty={group().dirty()}
                    data-tab-group={group().id()}
                    onExpandedChange={() => {
                      const [tab] = section().tabs()
                      if (tab) props.group.toggleGroup(tab.id)
                    }}
                    headerProps={{
                      onContextMenu: event => openGroupMenu(section().tabs()[0], event),
                      onKeyDown: event => {
                        if (opensMenu(event)) openGroupMenu(section().tabs()[0], event)
                      }
                    }}
                    headerActions={
                      <EditorFeatureMenu
                        menu={props.group.menu}
                        tabId={section().tabs()[0]?.id ?? ''}
                        group
                        renderTrigger={attributes => (
                          <TabAction
                            {...attributes}
                            icon="ellipsis"
                            label={`Actions for ${group().label()}`}
                            tooltip="Group actions"
                          />
                        )}
                      />
                    }
                    collapsed={
                      <Show when={section().tabs()[0]}>
                        {tab => (
                          <EditorTab tab={tab()} group={props.group} panelId={props.panelId} />
                        )}
                      </Show>
                    }
                  >
                    {tabs()}
                  </TabGroup>
                )}
              </Show>
            )
          }}
        </For>
      </TabList>
    </TabStrip>
  )
}
