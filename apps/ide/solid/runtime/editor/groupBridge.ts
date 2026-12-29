import { live } from '../live'
import {
  createEffect,
  createMemo,
  createSignal,
  getContext,
  mapArray,
  onCleanup
} from '@solidjs/signals'
import type {
  useSalpEditorGroup,
  SalpEditorGroupInput
} from '../../../app/workbench/editor/useSalpEditorGroup'
import type {
  EditorGroupSnapshot,
  EditorTabSection,
  EditorTabSnapshot
} from '../../editor/contracts'
import type { WorkbenchEditorWorkspaceBridge } from './bridge'
import { createEditorMenus, createEditorToolbar } from './chrome'
import { ideContributions } from '~/workbench/editor/ideCompositionStore'
import type { IdeFeatureCatalog } from '~/workbench/editor/ideFeatureCatalog'
import { createTabMenuAdmission } from './tabMenuAdmission'
import { AgentControllerKey } from '~/workbench/agent/useAgentSidebar'
import { THREAD_TONES } from '../../agent/threadTone'

type GroupController = ReturnType<typeof useSalpEditorGroup>
export function useWorkbenchEditorGroupBridge(
  props: SalpEditorGroupInput,
  api: GroupController,
  bridge: WorkbenchEditorWorkspaceBridge,
  focus: () => void,
  split: () => void,
  selectTab: (select: () => void) => void = select => select()
) {
  const menus = createEditorMenus()
  const toolbar = createEditorToolbar(api.localActionGroups, menus, () => ({
    hasProject: true,
    dirtyCount: props.tabs.reduce((count, tab) => count + ('dirty' in tab && tab.dirty ? 1 : 0), 0),
    editorFocused: !!props.focused,
    editorGroupId: props.group.id
  }))
  const registrations = createMemo(() => {
    props.tabHost.definitionRevision()
    return (
      (props.tabHost.definitionRegistry as Partial<IdeFeatureCatalog> | null)?.nativeEditors ??
      ideContributions().nativeEditors
    )
  })
  const nativeRevision = createSignal(0)
  createEffect(registrations, current =>
    current.subscribe(() => nativeRevision[1](value => value + 1))
  )
  const requestedIcons = createSignal(new Set<string>())
  const fileItems = createMemo(() =>
    api.addFileItems().map(item => ({
      ...item,
      editors:
        item.editors ??
        (requestedIcons[0]().has(item.path) ? api.featureNavigation.editors(item.path) : undefined)
    }))
  )
  const fileIcons = createMemo(() =>
    Object.fromEntries([...requestedIcons[0]()].map(path => [path, api.fileIcon(path)]))
  )
  {
    let initialized = false
    createEffect(
      () => [api.featureNavigation.openTabId(), api.headerMenuGroupId[0]()],
      () => {
        if (!initialized) {
          initialized = true
          return
        }
        requestedIcons[1](() => new Set<string>())
      }
    )
  }
  const tab = (id: string) => (props.currentTabs?.() ?? props.tabs).find(entry => entry.id === id)
  const groupMembers = (anchor: SalpEditorGroupInput['tabs'][number]) => {
    const record = api.tabGroup(anchor)
    if (!record || record.featureKey !== null) return undefined
    return record.tabIds.flatMap(id => {
      const entry = tab(id)
      if (!entry) return []
      const path = api.tabPath(entry),
        icon = api.tabIcon(entry),
        slash = path.lastIndexOf('/')
      return [
        {
          tabId: entry.id,
          path,
          label: entry.title,
          description: slash > 0 ? path.slice(0, slash) : path,
          icon: icon.name,
          color: icon.style?.color,
          current: entry.id === props.group.activeTabId,
          dirty: api.tabDirty(entry),
          added: true
        }
      ]
    })
  }
  const menuAdmission = createTabMenuAdmission({
    menus,
    tab,
    editorGroup: () => props.currentGroup?.() ?? props.group,
    tabGroup: target => api.tabGroup(target)?.id ?? null,
    identity: target => props.tabHost.identity(target),
    items: (target, header) => api.tabMenuItems(target, header),
    open: () => !!api.featureNavigation.openTabId()
  })
  const binding = bridge.registerGroup(props.group.id, {
    focus,
    split,
    select: id => {
      const target = tab(id)
      if (target) api.onTabClick(new MouseEvent('click'), target)
    },
    tabEvent: (id, type, event) => {
      const target = tab(id)
      if (!target) return
      const index = api.tabIndex(target)
      switch (type) {
        case 'mouseDown':
          api.onTabMouseDown(event as MouseEvent, target)
          break
        case 'click':
          api.onTabClick(event as MouseEvent, target)
          break
        case 'keyDown':
          api.onTabKeydown(event as KeyboardEvent, index)
          break
        case 'pointerDown':
          api.startTabDrag(event as PointerEvent, target)
          break
      }
    },
    pin: id => {
      const target = tab(id)
      if (target) api.onPinTab(target)
    },
    close: id => {
      const target = tab(id)
      if (target) api.requestClose(target)
    },
    toggleGroup: id => {
      const target = tab(id)
      if (target) api.toggleTabGroup(target)
    },
    openMenu: (id, group) => {
      const target = tab(id)
      if (!target) return
      if (group) api.onTabGroupContextMenu(new MouseEvent('contextmenu'), target)
      else api.setTabMenuOpen(target, true)
    },
    setMenuOpen: open => {
      const target = api.featureNavigation.tab()
      if (target) api.featureNavigation.setOpen(target, open)
    },
    runMenu: id => {
      void menuAdmission.dispatch(id)
    },
    runAction: id => {
      void toolbar.run(id)
    },
    search: toolbar.search,
    searchKey: toolbar.searchKey,
    selectControl: (id, value) => {
      void api
        .toolbarControls()
        .find(control => control.id === id)
        ?.select(value)
    },
    rename: name => {
      if (name === null) api.renameGroup[1](() => null)
      else void api.submitGroupName(name)
    },
    feature: (command, value, tabId) => {
      switch (command) {
        case 'selectGroup':
          if (value) api.featureNavigation.selectGroup(value)
          break
        case 'selectFile':
          if (value)
            selectTab(() => {
              void api.featureNavigation.selectFile(value, tabId)
            })
          break
        case 'changeGroup':
          api.featureNavigation.changeGroup()
          break
        case 'retry':
          {
            const target = api.featureNavigation.tab()
            if (target) api.retryHeaderMenu(target)
          }
          break
        case 'query':
          api.fileQuery[1](() => value ?? '')
          break
        case 'addFile':
          if (value) void api.featureNavigation.addFile(value, tabId)
          break
        case 'focusFile':
          if (value && tabId) selectTab(() => api.featureNavigation.focusFile(value, tabId))
          break
        // Moves one member out of its group into its own tab, like "Open in Separate Tab".
        case 'detachFile':
          if (tabId) api.featureNavigation.state?.().detach(tabId)
          break
        case 'requestFileIcon':
          if (
            value &&
            api.featureNavigation.openTabId() &&
            api.addFileItems().some(item => item.path === value) &&
            !requestedIcons[0]().has(value)
          )
            requestedIcons[1](previous => new Set([...previous, value]))
          break
      }
    }
  })
  createEffect(
    () => binding.elements[0](),
    elements => {
      api.tablistEl[1](() => elements?.tabs ?? null)
      api.tabInsertLineEl[1](() => elements?.insertLine ?? null)
      const strip =
        elements?.tabs.closest<HTMLElement>('[data-salp-tab-strip]') ?? elements?.tabs ?? null
      return strip ? api.bindTabStrip(strip) : undefined
    }
  )
  const agent = getContext(AgentControllerKey)
  /** Status of the threads open here. A running thread changes all the time, its status rarely. */
  const threadStatuses = createMemo(
    () => {
      const open = props.tabs.flatMap(entry => (entry.kind === 'agent' ? [entry.threadId] : []))
      const statuses = agent && open.length ? agent.read().statuses : {}
      return new Map(open.map(id => [id, statuses[id] ?? null]))
    },
    {
      equals: (before, next) =>
        before?.size === next.size &&
        [...next].every(([id, status]) => before.get(id)?.kind === status?.kind)
    }
  )
  type Tab = SalpEditorGroupInput['tabs'][number]
  type Section = ReturnType<typeof api.tabSections>[number]
  /** Lives as long as its tab is in the strip, so a change reaches only what shows it. */
  const liveTab = (entry: () => Tab): EditorTabSnapshot => {
    const icon = createMemo(() => api.tabIcon(entry()))
    const record = createMemo(() => api.tabGroup(entry()))
    const status = createMemo<EditorTabSnapshot['status']>(
      () => {
        const tab = entry()
        const status = tab.kind === 'agent' ? threadStatuses().get(tab.threadId) : null
        return status
          ? {
              label: status.label,
              tone: THREAD_TONES[status.kind],
              busy: status.kind === 'working'
            }
          : null
      },
      { equals: (before, next) => before?.label === next?.label && before?.tone === next?.tone }
    )
    return live({
      id: () => entry().id,
      label: () => api.tabLabel(entry()),
      kind: () => api.tabKind(entry()),
      title: () => entry().title,
      path: () => api.tabPath(entry()),
      icon: () => icon().name,
      color: () => icon().style?.color,
      backIcon: () => api.tabBackIcon(entry())?.name,
      preview: () => !!entry().preview,
      dirty: () => api.tabDirty(entry()),
      saving: () => props.isSaving?.(api.tabDocumentId(entry())) ?? false,
      status,
      selected: () => props.group.activeTabId === entry().id,
      menu: () => api.featureNavigation.available(entry()) || !!record(),
      collapsed: () => {
        const group = record()
        return !!group && !group.expanded
      },
      count: () => record()?.tabIds.length ?? 1
    })
  }
  const liveSection = (section: () => Section): EditorTabSection => {
    const tabs = mapArray(() => section().tabs, liveTab, { keyed: tab => tab.id })
    const grouped = createMemo(() => !!section().group)
    // Read only while the section is a group.
    const group: NonNullable<EditorTabSection['group']> = live({
      id: () => section().group?.id ?? '',
      label: () => section().group?.label ?? '',
      expanded: () => section().group?.expanded ?? false,
      count: () => section().group?.tabIds.length ?? 0,
      dirty: () => api.tabGroupDirty(section().group?.tabIds ?? []),
      color: () => tabs()[0]?.color
    })
    return live({
      id: () => section().key,
      tabs,
      group: () => (grouped() ? group : null)
    })
  }
  const sections = mapArray(() => api.tabSections(), liveSection, { keyed: section => section.key })
  const controls = createMemo<EditorGroupSnapshot['controls']>(() => api.toolbarControls())
  const featureMenu = createMemo<EditorGroupSnapshot['featureMenu']>(() => {
    const menuTab = api.featureNavigation.tab()
    const header = !!api.headerMenuGroupId[0]()
    return menuTab
      ? {
          open: api.featureNavigation.openTabId() === menuTab.id,
          tabId: menuTab.id,
          group: header,
          // A regular group's panel is about the group, whichever member opened it.
          title:
            header || api.tabMenuMode(menuTab) === 'add-files'
              ? (api.tabGroup(menuTab)?.label ?? menuTab.title)
              : api.tabLabel(menuTab),
          path: api.tabPath(menuTab),
          icon: api.tabIcon(menuTab).name,
          color: api.tabIcon(menuTab).style?.color,
          mode: header
            ? api.tabGroup(menuTab)?.featureKey
              ? 'features'
              : 'add-files'
            : api.tabMenuMode(menuTab),
          groups: api.featureNavigation.groups(),
          selectedGroupId: api.featureNavigation.selectedGroupId(),
          sections: api.featureNavigation.sections(),
          actions: menuAdmission.capture(menuTab, header),
          loading: api.featureNavigation.loading(),
          error: api.featureNavigation.error(),
          status: api.featureNavigation.status(),
          fileItems: fileItems(),
          members: groupMembers(menuTab),
          fileIcons: fileIcons(),
          query: api.fileQuery[0](),
          filesLoading: api.addFilesLoading(),
          filesError: api.addFilesError()
        }
      : null
  })
  binding.show(
    live({
      id: () => props.group.id,
      activeTabId: () => props.group.activeTabId,
      focused: () => props.focused,
      sections,
      canSplit: () => props.canSplit ?? false,
      toolbar: toolbar.groups,
      controls,
      rename: () => api.renameGroup[0](),
      dropHint: () => api.dropHint(),
      pane: () => {
        nativeRevision[0]()
        const current = api.activeTab()
        if (!current) return 'empty'
        if (current.kind === 'file') return 'file'
        return registrations().hasAdapter(current.kind) ? 'feature' : 'unsupported'
      },
      paneKey: () => {
        const current = api.activeTab()
        return current ? `${current.id}:${props.tabHost.identity(current)}` : 'empty'
      },
      fontSize: () => props.fontSize ?? 13,
      featureMenu
    })
  )
  onCleanup(() => {
    api.tablistEl[1](() => null)
    api.tabInsertLineEl[1](() => null)
  })
  return { binding }
}
