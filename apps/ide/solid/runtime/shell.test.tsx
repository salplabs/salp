import { afterEach, describe, expect, it, vi } from 'vitest'
import { flush } from 'solid-js'
import { mountSolidShell } from '../shell/mountShell'
import { createWorkbenchHost, type WorkbenchCommands } from './host'
import type { ExplorerSnapshot } from '../explorer/contracts'
import { explorerSnapshot } from '../../test/explorer'
function explorerState(): ExplorerSnapshot {
  return explorerSnapshot(
    'Pack',
    ['manifest.json', 'config.json'].map(name => ({
      type: 'entry' as const,
      key: name,
      path: name,
      name,
      kind: 'file' as const,
      depth: 0,
      expanded: false,
      loading: false
    }))
  )
}

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.replaceChildren()
  window.localStorage.clear()
})

function mountedShell() {
  const host = createWorkbenchHost()
  const calls: Array<[string, ...unknown[]]> = []
  const commands = new Proxy({} as WorkbenchCommands, {
    get:
      (_, name: string) =>
      (...args: unknown[]) => {
        calls.push([name, ...args])
        if (name === 'selectOutputTab')
          host.publish({
            ...host.getSnapshot(),
            output: { ...host.getSnapshot().output, activeTab: String(args[0]) }
          })
      }
  })
  const detach = host.attach(commands)
  const root = document.createElement('div')
  document.body.append(root)
  const shell = mountSolidShell(root, host)
  disposers.push(() => {
    detach()
    shell.dispose()
  })
  return { host, calls, root, shell }
}

function mountBothSidebars() {
  const shell = mountedShell()
  const { host } = shell
  const initial = host.getSnapshot()
  host.publish({
    ...initial,
    ready: true,
    hasEditor: true,
    hasProject: true,
    navigation: { ...initial.navigation, regions: { left: 'explorer', right: 'agent' } }
  })
  flush()
  return shell
}

describe('the Solid shell around canonical workbench owners', () => {
  it('restores the saved workspace in place without a splash or a library flash', () => {
    const { host, root } = mountedShell()
    const initial = host.getSnapshot()
    const restoringGroup = {
      id: 'main',
      activeTabId: 'b',
      focused: true,
      sections: [
        {
          id: 'main-s',
          group: null,
          tabs: ['a', 'b'].map(id => ({
            id,
            label: `${id}.json`,
            title: `${id}.json`,
            path: `BP/${id}.json`,
            icon: 'file',
            preview: false,
            dirty: false,
            saving: false,
            selected: id === 'b',
            menu: false,
            collapsed: false,
            count: 1
          }))
        }
      ],
      canSplit: false,
      toolbar: [],
      controls: [],
      featureMenu: null,
      rename: null,
      dropHint: null,
      pane: 'restoring' as const,
      paneKey: 'restoring',
      fontSize: 13
    }
    host.publish({
      ...initial,
      ready: true,
      restore: { phase: 'opening', project: { id: 'p', name: 'Pack' } },
      library: { ...initial.library, visible: true },
      navigation: { ...initial.navigation, regions: { left: 'explorer', right: null } },
      editor: { groups: [restoringGroup], focusedGroupId: 'main', widths: [] }
    })
    flush()
    expect(document.documentElement.dataset.salpRestoring).toBe('')
    expect((root.querySelector('[aria-label="Project library"]') as HTMLElement).hidden).toBe(true)
    expect((root.querySelector('[aria-label="Editor workspace"]') as HTMLElement).hidden).toBe(
      false
    )
    const sidebar = root.querySelector('[aria-label="Primary Sidebar"]') as HTMLElement
    expect(sidebar.hidden).toBe(false)
    expect(sidebar.querySelector('[aria-label="Opening project…"]')).not.toBeNull()
    expect(root.querySelector('.salp-shell-titlebar')?.textContent).toContain('Pack')
    const editor = document.querySelector('[data-salp-native-editor-workspace]') as HTMLElement
    expect(editor.textContent).toContain('a.json')
    expect(editor.textContent).toContain('b.json')
    expect(editor.querySelector('[aria-label="Restoring editor…"]')).not.toBeNull()

    host.publish({
      ...host.getSnapshot(),
      restore: { phase: 'tabs', project: { id: 'p', name: 'Pack' } },
      hasProject: true,
      hasEditor: true,
      project: { id: 'p', name: 'Pack' }
    })
    flush()
    expect(sidebar.querySelector('[aria-label="Opening project…"]')).toBeNull()

    host.publish({
      ...host.getSnapshot(),
      restore: { phase: 'idle', project: null },
      library: { ...initial.library, visible: false },
      editor: {
        groups: [{ ...restoringGroup, pane: 'file', paneKey: 'b' }],
        focusedGroupId: 'main',
        widths: []
      }
    })
    flush()
    expect('salpRestoring' in document.documentElement.dataset).toBe(false)
    expect(editor.querySelector('[aria-label="Restoring editor…"]')).toBeNull()
    expect((root.querySelector('[aria-label="Project library"]') as HTMLElement).hidden).toBe(true)
  })

  it('paints the restored editor before building the explorer tree', async () => {
    const { host, root } = mountedShell()
    const initial = host.getSnapshot()
    const restoring = {
      ...initial,
      ready: true,
      hasProject: true,
      hasEditor: true,
      project: { id: 'p', name: 'Pack' },
      library: { ...initial.library, visible: false },
      navigation: { ...initial.navigation, regions: { left: 'explorer', right: null } },
      explorer: explorerState()
    }
    host.publish({ ...restoring, restore: { phase: 'tabs', project: { id: 'p', name: 'Pack' } } })
    flush()
    const sidebar = root.querySelector('[aria-label="Primary Sidebar"]') as HTMLElement
    expect(sidebar.textContent).not.toContain('manifest.json')
    host.publish({ ...restoring, restore: { phase: 'idle', project: null } })
    flush()
    await vi.waitFor(() => {
      flush()
      expect(sidebar.textContent).toContain('manifest.json')
    })
  })

  it('defers a cold explorer until paint but honors an early focus request and keeps its tree', async () => {
    const { host, root } = mountedShell()
    const initial = host.getSnapshot()
    const ready = {
      ...initial,
      ready: true,
      hasProject: true,
      library: { ...initial.library, visible: false },
      navigation: { ...initial.navigation, regions: { left: 'explorer', right: null } },
      explorer: explorerState()
    }
    host.publish(ready)
    flush()
    const sidebar = root.querySelector('[aria-label="Primary Sidebar"]')!
    expect(sidebar.textContent).not.toContain('manifest.json')
    host.publish({
      ...ready,
      sidebar: { focusRequest: { pane: 'explorer', serial: 1 } } as NonNullable<
        typeof ready.sidebar
      >
    })
    flush()
    await Promise.resolve()
    const tree = sidebar.querySelector('[role="tree"][aria-label="Project files"]')
    expect(tree).not.toBeNull()
    expect(tree!.contains(document.activeElement)).toBe(true)
    host.publish({
      ...ready,
      navigation: { ...ready.navigation, regions: { left: null, right: null } }
    })
    flush()
    host.publish(ready)
    flush()
    expect(sidebar.querySelector('[role="tree"][aria-label="Project files"]')).toBe(tree)
  })

  it('does not build the hidden library behind a restoring workspace', () => {
    const { host } = mountedShell()
    const library = vi.fn(() => null)
    host.getWindowServices = () =>
      ({
        get library() {
          return library()
        }
      }) as never
    const initial = host.getSnapshot()
    host.publish({
      ...initial,
      ready: true,
      restore: { phase: 'opening', project: { id: 'p', name: 'Pack' } },
      library: { ...initial.library, visible: true }
    })
    flush()
    expect(library).not.toHaveBeenCalled()
  })

  it('shows the library at once when there is nothing to restore', () => {
    const { host, root } = mountedShell()
    const initial = host.getSnapshot()
    host.publish({ ...initial, ready: true, library: { ...initial.library, visible: true } })
    flush()
    expect((root.querySelector('[aria-label="Project library"]') as HTMLElement).hidden).toBe(false)
    expect((root.querySelector('[aria-label="Primary Sidebar"]') as HTMLElement).hidden).toBe(true)
  })

  it('mirrors the activity rail and groups navigation around the preferred sidebar side', () => {
    const { host, root } = mountedShell()
    const initial = host.getSnapshot()
    const item = (id: string, region: 'left' | 'right') => ({
      id,
      label: id,
      region,
      disabled: false,
      active: false,
      kbds: []
    })
    host.publish({
      ...initial,
      ready: true,
      navigation: {
        ...initial.navigation,
        railSide: 'right',
        primary: [item('Agent', 'left'), item('Explorer', 'right')]
      }
    })
    flush()
    expect(root.querySelector('.salp-shell-workbench')?.getAttribute('data-rail-side')).toBe(
      'right'
    )
    const rail = root.querySelector('[aria-label="Activity bar"]')!
    expect(rail.getAttribute('data-side')).toBe('right')
    expect(
      [...rail.querySelectorAll('.salp-shell-nav-button')].map(node =>
        node.getAttribute('aria-label')
      )
    ).toEqual(['Explorer', 'Agent'])
    expect(rail.querySelectorAll('.salp-shell-rail-divider')).toHaveLength(1)
    host.publish({
      ...host.getSnapshot(),
      navigation: { ...host.getSnapshot().navigation, railSide: 'left' }
    })
    flush()
    expect(root.querySelector('[aria-label="Activity bar"]')).toBe(rail)
    expect(root.querySelector('.salp-shell-workbench')?.getAttribute('data-rail-side')).toBe('left')
    expect(
      [...rail.querySelectorAll('.salp-shell-nav-button')].map(node =>
        node.getAttribute('aria-label')
      )
    ).toEqual(['Agent', 'Explorer'])
  })

  it('keeps island nodes and their contents connected across navigation and panel changes', () => {
    const { host, shell } = mountedShell()
    const editorMarker = document.createElement('textarea')
    editorMarker.value = 'unsaved document content'
    shell.outlets.editor.append(editorMarker)
    const original = { ...shell.outlets }
    const ready = {
      ...host.getSnapshot(),
      ready: true,
      hasEditor: true,
      hasProject: true,
      project: { id: 'project', name: 'Demo' },
      library: { visible: false, loading: false, error: null },
      navigation: {
        ...host.getSnapshot().navigation,
        activePanel: 'editor',
        activePane: 'explorer',
        regions: { left: 'explorer', right: 'agent' }
      }
    }
    host.publish(ready)
    flush()
    host.publish({ ...ready, library: { ...ready.library, visible: true } })
    flush()
    host.publish({ ...ready, output: { ...ready.output, open: true, maximized: true } })
    flush()
    host.publish({
      ...ready,
      navigation: { ...ready.navigation, mobileViewport: true, mobilePane: 'explorer' }
    })
    flush()
    for (const [name, outlet] of Object.entries(original)) {
      expect(shell.outlets[name as keyof typeof shell.outlets]).toBe(outlet)
      expect(outlet?.isConnected).toBe(true)
    }
    expect(editorMarker.parentElement).toBe(original.editor)
    expect(editorMarker.value).toBe('unsaved document content')
  })

  it('delegates navigation, keyboard panel selection and native controls to the current session', () => {
    const { host, calls, root } = mountedShell()
    const initial = host.getSnapshot()
    host.publish({
      ...initial,
      ready: true,
      hasEditor: true,
      hasProject: true,
      runtimeKind: 'tauri',
      platform: 'other',
      library: { visible: false, loading: false, error: null },
      navigation: {
        ...initial.navigation,
        activePanel: 'editor',
        activePane: 'explorer',
        regions: { left: 'explorer', right: 'agent' },
        primary: [
          {
            id: 'primary:1',
            label: 'Explorer',
            icon: 'files',
            disabled: false,
            active: true,
            kbds: []
          }
        ]
      },
      output: {
        ...initial.output,
        open: true,
        activeTab: 'compiler',
        tabs: [
          { id: 'compiler', label: 'Build' },
          { id: 'problems', label: 'Problems' }
        ]
      }
    })
    flush()
    root.querySelector<HTMLButtonElement>('[aria-label="Explorer"]')!.click()
    const buildTab = root.querySelector<HTMLButtonElement>('[role="tab"]')!
    buildTab.focus()
    buildTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    flush()
    root.querySelector<HTMLButtonElement>('[aria-label="Minimize window"]')!.click()
    expect(calls).toContainEqual(['selectNavigation', 'primary:1'])
    expect(calls).toContainEqual(['selectOutputTab', 'problems'])
    expect(calls).toContainEqual(['windowControl', 'minimize'])
    expect(document.activeElement?.getAttribute('id')).toBe('solid-output-tab-problems')
  })

  it('connects application menus for hover switching without replacing their triggers', async () => {
    const { host, root, calls } = mountedShell()
    const entry = (id: string, label: string) => ({ id, label, disabled: false, kbds: [] })
    host.publish({
      ...host.getSnapshot(),
      ready: true,
      menus: [
        { id: 'file', label: 'File', items: [[entry('new', 'New file')]] },
        { id: 'edit', label: 'Edit', items: [[entry('undo', 'Undo')]] }
      ]
    })
    flush()
    const group = root.querySelector('[role="menubar"][aria-label="Application menus"]')!
    const file = group.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')[0]!
    const edit = group.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')[1]!
    edit.dispatchEvent(new PointerEvent('pointerenter', { buttons: 0, pointerType: 'mouse' }))
    flush()
    expect(document.querySelector('[role="menu"]')).toBeNull()
    file.focus()
    file.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
    )
    flush()
    await vi.waitFor(() =>
      expect(document.querySelector('[role="menuitem"][aria-label="New file"]')).not.toBeNull()
    )
    edit.dispatchEvent(new PointerEvent('pointerenter', { buttons: 0, pointerType: 'mouse' }))
    flush()
    await vi.waitFor(() =>
      expect(document.querySelector('[role="menuitem"][aria-label="Undo"]')).not.toBeNull()
    )
    await vi.waitFor(() =>
      expect(document.querySelector('[role="menuitem"][aria-label="New file"]')).toBeNull()
    )
    expect(calls.filter(call => call[0] === 'openMenu')).toEqual([
      ['openMenu', 'file'],
      ['openMenu', 'edit']
    ])
    expect(group.querySelectorAll('[role="menuitem"]')[0]).toBe(file)
    expect(group.querySelectorAll('[role="menuitem"]')[1]).toBe(edit)
    document
      .querySelector<HTMLElement>('[role="menuitem"][aria-label="Undo"]')!
      .dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      )
    flush()
    await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).toBeNull())
    await vi.waitFor(() => expect(document.activeElement).toBe(edit))
  })

  it('keeps the hovered activity button and focus while replacement navigation records update', () => {
    const { host, root } = mountedShell()
    const initial = host.getSnapshot()
    const item = {
      id: 'explorer',
      label: 'Explorer',
      icon: 'files',
      disabled: false,
      active: true,
      kbds: ['Ctrl', 'E'],
      region: 'left' as const,
      badge: 1
    }
    host.publish({
      ...initial,
      ready: true,
      hasEditor: true,
      hasProject: true,
      navigation: {
        ...initial.navigation,
        primary: [item],
        regions: { left: 'explorer', right: null }
      }
    })
    flush()
    const rail = root.querySelector('[aria-label="Activity bar"]')!
    const button = rail.querySelector<HTMLButtonElement>('[aria-label="Explorer"]')!
    button.dispatchEvent(new MouseEvent('pointerenter', { bubbles: true }))
    button.focus()
    for (let badge = 2; badge <= 12; badge++) {
      host.publish({
        ...host.getSnapshot(),
        navigation: {
          ...host.getSnapshot().navigation,
          primary: [{ ...item, badge, active: badge % 2 === 0 }]
        },
        build: { ...host.getSnapshot().build, elapsedMs: badge * 100 }
      })
      flush()
      expect(rail.querySelector('[aria-label="Explorer"]')).toBe(button)
      expect(document.activeElement).toBe(button)
      expect(button.textContent).toContain(String(badge))
      expect(button.getAttribute('aria-pressed')).toBe(badge % 2 === 0 ? 'true' : 'false')
    }
  })

  it('separates primary and secondary activity groups as panes move between regions', () => {
    const { host, root } = mountedShell()
    const initial = host.getSnapshot()
    const item = (id: string, region?: 'left' | 'right') => ({
      id,
      label: id,
      icon: 'files',
      disabled: false,
      active: false,
      kbds: [],
      region
    })
    const publish = (primary: ReturnType<typeof item>[]) => {
      host.publish({
        ...host.getSnapshot(),
        ready: true,
        hasEditor: true,
        hasProject: true,
        navigation: { ...host.getSnapshot().navigation, primary }
      })
      flush()
    }
    const rail = root.querySelector('[aria-label="Activity bar"]')!
    const main = rail.querySelector('.salp-shell-activity-main')!
    const boundaries = () => [...main.querySelectorAll<HTMLElement>('.salp-divider')]
    const groupOrder = () =>
      [...main.querySelectorAll<HTMLElement>('.salp-shell-nav-button, .salp-divider')].map(
        element =>
          element.classList.contains('salp-divider')
            ? 'divider'
            : element.getAttribute('aria-label')
      )
    publish([
      item('Library'),
      item('Explorer', 'left'),
      item('Search', 'left'),
      item('Agent', 'right'),
      item('Preview', 'right')
    ])
    expect(groupOrder()).toEqual(['Library', 'Explorer', 'Search', 'divider', 'Agent', 'Preview'])
    expect(boundaries()[0]!.getAttribute('data-orientation')).toBe('horizontal')
    expect(boundaries()[0]!.getAttribute('aria-hidden')).toBe('true')
    const explorer = main.querySelector('[aria-label="Explorer"]')!
    publish([
      item('Library'),
      item('Explorer', 'left'),
      item('Search', 'right'),
      item('Agent', 'right'),
      item('Preview', 'right')
    ])
    expect(groupOrder()).toEqual(['Library', 'Explorer', 'divider', 'Search', 'Agent', 'Preview'])
    expect(main.querySelector('[aria-label="Explorer"]')).toBe(explorer)
    publish([
      item('Library'),
      item('Explorer', 'left'),
      item('Search', 'left'),
      item('Agent', 'left')
    ])
    expect(boundaries()).toHaveLength(0)
    publish([item('Agent', 'right'), item('Preview', 'right')])
    expect(boundaries()).toHaveLength(0)
    host.publish(initial)
    flush()
    expect(boundaries()).toHaveLength(0)
  })

  it('keeps both sidebar outlets stable while views move between independent regions', () => {
    const { host, shell, root } = mountedShell()
    const left = shell.outlets.sidebar
    const right = shell.outlets.sidebarRight
    const initial = host.getSnapshot()
    const ready = {
      ...initial,
      ready: true,
      hasEditor: true,
      hasProject: true,
      library: { ...initial.library, visible: false },
      navigation: { ...initial.navigation, regions: { left: 'explorer', right: 'agent' } }
    }
    host.publish(ready)
    flush()
    expect(root.querySelector('[aria-label="Primary Sidebar"]')?.hasAttribute('hidden')).toBe(false)
    expect(root.querySelector('[aria-label="Secondary Sidebar"]')?.hasAttribute('hidden')).toBe(
      false
    )
    host.publish({
      ...ready,
      navigation: { ...ready.navigation, regions: { left: null, right: 'explorer' } }
    })
    flush()
    expect(root.querySelector('[aria-label="Primary Sidebar"]')?.hasAttribute('hidden')).toBe(true)
    expect(root.querySelector('[aria-label="Secondary Sidebar"]')?.hasAttribute('hidden')).toBe(
      false
    )
    expect(shell.outlets.sidebar).toBe(left)
    expect(shell.outlets.sidebarRight).toBe(right)
    expect(left.isConnected && right.isConnected).toBe(true)
  })

  it('resizes and persists the two islands independently with keyboard controls', () => {
    const { root } = mountBothSidebars()
    root
      .querySelector('[aria-label="Resize primary sidebar"]')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    root
      .querySelector('[aria-label="Resize secondary sidebar"]')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    flush()
    expect((root.querySelector('[aria-label="Primary Sidebar"]') as HTMLElement).style.width).toBe(
      '330px'
    )
    expect(
      (root.querySelector('[aria-label="Secondary Sidebar"]') as HTMLElement).style.width
    ).toBe('374px')
    expect(
      JSON.parse(window.localStorage.getItem('salp-ide-layout-sidebar-sidebar-content')!).size
    ).toBe(330 / 16)
    expect(
      JSON.parse(window.localStorage.getItem('salp-ide-layout-sidebar-sidebar-content-right')!).size
    ).toBe(374 / 16)
  })

  it('collapses a region below its width threshold without losing its expanded width', () => {
    const { root, calls } = mountBothSidebars()
    root
      .querySelector('[aria-label="Resize primary sidebar"]')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
    flush()
    expect(calls).toContainEqual(['toggleSidebarRegion', 'left'])
    expect((root.querySelector('[aria-label="Primary Sidebar"]') as HTMLElement).style.width).toBe(
      '320px'
    )
    expect(
      JSON.parse(window.localStorage.getItem('salp-ide-layout-sidebar-sidebar-content')!).size
    ).toBe(20)
  })

  it('uses actual build cancellation and island commands from the titlebar', () => {
    const { host, root, calls } = mountedShell()
    host.publish({ ...host.getSnapshot(), ready: true, hasEditor: true, hasProject: true })
    flush()
    // The agent is summoned from its footer pill, not the titlebar.
    expect(root.querySelector('header [aria-label="Ask the agent"]')).toBeNull()
    root.querySelector<HTMLButtonElement>('[aria-label="Build project"]')!.click()
    root.querySelector<HTMLButtonElement>('[aria-label="Toggle Secondary Sidebar"]')!.click()
    host.publish({
      ...host.getSnapshot(),
      build: {
        ...host.getSnapshot().build,
        busy: true,
        phase: 'building',
        elapsedMs: 1200,
        progress: 'compile'
      }
    })
    flush()
    const cancel = root.querySelector<HTMLButtonElement>('[aria-label="Cancel build"]')!
    expect(cancel.disabled).toBe(false)
    expect(cancel.textContent).toContain('1.2s')
    cancel.click()
    expect(calls).toContainEqual(['runBuild'])
    expect(calls).toContainEqual(['cancelBuild'])
    expect(calls).toContainEqual(['toggleSidebarRegion', 'right'])
  })

  it('tracks repeated build progress inside the shell owner and releases its rendered label', async () => {
    const warnings = vi.spyOn(console, 'warn')
    try {
      const { host, root, shell } = mountedShell()
      host.publish({ ...host.getSnapshot(), ready: true, hasEditor: true, hasProject: true })
      flush()
      for (const [elapsedMs, label] of [
        [250, 'Building'],
        [1250, '1.3s'],
        [2350, '2.4s']
      ] as const) {
        host.publish({
          ...host.getSnapshot(),
          build: { ...host.getSnapshot().build, busy: true, phase: 'building', elapsedMs }
        })
        flush()
        await Promise.resolve()
        expect(root.querySelector('[aria-label="Cancel build"]')?.textContent).toContain(label)
      }
      host.publish({
        ...host.getSnapshot(),
        build: { ...host.getSnapshot().build, busy: false, phase: 'success' }
      })
      flush()
      expect(root.querySelector('[aria-label="Build project"]')?.textContent).toContain('Build')
      shell.dispose()
      host.publish({
        ...host.getSnapshot(),
        build: { ...host.getSnapshot().build, busy: true, elapsedMs: 3000 }
      })
      flush()
      expect(root.childElementCount).toBe(0)
      expect(warnings.mock.calls.flat().join(' ')).not.toMatch(
        /NO_OWNER_EFFECT|STRICT_READ_UNTRACKED/
      )
    } finally {
      warnings.mockRestore()
    }
  })

  it('unsubscribes and releases all island targets when the shell disposes', () => {
    const { host, shell, root } = mountedShell()
    shell.dispose()
    host.publish({ ...host.getSnapshot(), ready: true, dirtyCount: 9 })
    flush()
    expect(root.childElementCount).toBe(0)
    expect(shell.outlets.editor.isConnected).toBe(false)
  })
})
