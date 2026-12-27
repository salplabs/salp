import { render, fireEvent } from '@solidjs/testing-library'
import { editorGroupServices } from '../../test/editorGroupServices'
import { screen } from '@testing-library/dom'
import { createStore, flush, reconcile } from 'solid-js'
import { describe, expect, it, vi } from 'vitest'
import { SolidEditorWorkspace } from './SolidEditorWorkspace'
import { mountSolidShell } from '../shell/mountShell'
import { createWorkbenchHost, type WorkbenchCommands } from '../runtime/host'
import type {
  EditorGroupServices,
  EditorGroupSnapshot,
  EditorTabSnapshot,
  EditorWorkspaceSnapshot
} from './contracts'

function tab(id: string, selected = false): EditorTabSnapshot {
  return {
    id,
    label: `${id}.json`,
    title: `${id}.json`,
    path: `BP/${id}.json`,
    icon: 'braces',
    preview: false,
    dirty: false,
    saving: false,
    selected,
    menu: true,
    collapsed: false,
    count: 1
  }
}
function group(id: string): EditorGroupSnapshot {
  return {
    id,
    activeTabId: 'one',
    focused: true,
    sections: [
      { id: 'one', group: null, tabs: [tab('one', true)] },
      { id: 'two', group: null, tabs: [tab('two')] }
    ],
    canSplit: true,
    controls: [],
    toolbar: [],
    featureMenu: null,
    rename: null,
    dropHint: null,
    pane: 'unsupported',
    paneKey: 'one:file',
    fontSize: 13
  }
}
function mockCommands() {
  const release = vi.fn()
  const commands: EditorGroupServices = {
    ...editorGroupServices(),
    bind: vi.fn(() => release)
  }
  return { commands, release }
}
function setup() {
  const { commands, release } = mockCommands()
  const [snapshot, setSnapshot] = createStore<EditorWorkspaceSnapshot>({
    groups: [group('main')],
    focusedGroupId: 'main',
    widths: ['100%']
  })
  const workspaceCommands = {
    group: () => commands,
    setSplitLayout: vi.fn(),
    resetWidths: vi.fn()
  }
  const view = render(() => (
    <SolidEditorWorkspace snapshot={snapshot} services={workspaceCommands} />
  ))
  flush()
  return {
    view,
    commands,
    workspaceCommands,
    release,
    snapshot,
    publish: (next: EditorWorkspaceSnapshot) => {
      setSnapshot(draft => reconcile(next, 'id')(draft))
      flush()
    }
  }
}
describe('native editor workspace presentation', () => {
  it('binds inactive splits after paint, using the latest pane and retaining the focused owner', async () => {
    const idle = vi.fn((_callback: IdleRequestCallback) => 1)
    vi.stubGlobal('requestIdleCallback', idle)
    const fixture = setup()
    try {
      const right = { ...group('right'), focused: false }
      const publish = (activeTabId: string) =>
        fixture.publish({
          groups: [group('main'), { ...right, activeTabId }],
          focusedGroupId: 'main',
          widths: ['60%', '40%']
        })
      publish('one')
      const panes = screen.getAllByRole('tabpanel')
      expect(panes).toHaveLength(2)
      expect(fixture.commands.bind).toHaveBeenCalledTimes(1)
      publish('two')
      const retry = vi.fn()
      fixture.commands.getNativePane = () => ({
        type: 'error',
        key: 'two',
        message: 'Cannot open two.json',
        retry
      })
      expect(screen.queryByText('Cannot open two.json')).toBeNull()
      expect(idle).not.toHaveBeenCalled()
      await vi.waitFor(() => expect(idle).toHaveBeenCalledOnce())
      flush()
      expect(fixture.commands.bind).toHaveBeenCalledTimes(1)
      idle.mock.calls[0]![0]({} as IdleDeadline)
      flush()
      expect(fixture.commands.bind).toHaveBeenCalledTimes(2)
      expect(vi.mocked(fixture.commands.bind).mock.calls[1]![0].pane).toBe(panes[1])
      expect(fixture.release).not.toHaveBeenCalled()
      expect(screen.getByText('Cannot open two.json')).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
      expect(retry).toHaveBeenCalledOnce()
    } finally {
      fixture.view.unmount()
      vi.unstubAllGlobals()
    }
  })

  it('promotes a focused split before paint without tearing down the previous editor', () => {
    const fixture = setup()
    const publish = (focusedGroupId: string) =>
      fixture.publish({
        groups: ['main', 'right'].map(id => ({ ...group(id), focused: id === focusedGroupId })),
        focusedGroupId,
        widths: ['50%', '50%']
      })
    publish('main')
    expect(fixture.commands.bind).toHaveBeenCalledTimes(1)
    publish('right')
    publish('main')
    expect(fixture.commands.bind).toHaveBeenCalledTimes(2)
    expect(fixture.release).not.toHaveBeenCalled()
    fixture.view.unmount()
    expect(fixture.release).toHaveBeenCalledTimes(2)
  })

  it('keeps pane hit testing enabled while the canonical owner mutes only nested editor content during a drag', () => {
    const fixture = setup()
    const elements = vi.mocked(fixture.commands.bind).mock.calls[0]![0]
    const paneTarget = fixture.view.container.querySelector<HTMLElement>('[data-salp-editor-pane]')!
    expect(elements.content).not.toBe(paneTarget)
    expect(paneTarget.contains(elements.content)).toBe(true)
    expect(elements.content.contains(elements.pane)).toBe(true)
    elements.content.style.pointerEvents = 'none'
    expect(paneTarget.style.pointerEvents).toBe('')
    const hint = {
      ...group('main'),
      dropHint: { label: 'Split Left', icon: 'panel-left', areaClass: 'left-1.5 right-1/2' }
    }
    fixture.publish({ groups: [hint], focusedGroupId: 'main', widths: ['100%'] })
    expect(screen.getByText('Split Left').closest('[data-salp-editor-content]')).toBeNull()
    expect(paneTarget.contains(screen.getByText('Split Left'))).toBe(true)
  })
  it.each([false, true])(
    'keeps tab paths accessible without hover hints and retains icon-action hints (preview: %s)',
    preview => {
      vi.useFakeTimers()
      const fixture = setup()
      try {
        const next = group('main')
        next.sections[0]!.tabs[0]!.preview = preview
        fixture.publish({ groups: [next], focusedGroupId: 'main', widths: ['100%'] })
        const tab = screen.getByRole('tab', { name: /one.json/ })
        expect(tab.getAttribute('aria-description')).toBe('BP/one.json')
        expect(tab.hasAttribute('title')).toBe(false)
        expect(tab.querySelector('[title]')).toBeNull()
        for (
          let anchor: HTMLElement | null = tab.querySelector('.salp-tab-label');
          anchor && anchor.getAttribute('role') !== 'tablist';
          anchor = anchor.parentElement
        ) {
          fireEvent.pointerEnter(anchor, { pointerType: 'mouse' })
        }
        vi.advanceTimersByTime(1000)
        flush()
        expect(screen.queryByRole('tooltip')).toBeNull()
        expect(fixture.commands.tabEvent).not.toHaveBeenCalled()
        expect(fixture.commands.select).not.toHaveBeenCalled()
        const close = screen.getByRole('button', { name: 'Close one.json' })
        fireEvent.keyDown(document.body, { key: 'Tab' })
        close.focus()
        flush()
        // The visible hint is short; the accessible name keeps the file.
        expect(screen.getByRole('tooltip').textContent).toBe('Close')
        expect(close.getAttribute('aria-describedby')).toBe(screen.getByRole('tooltip').id)
      } finally {
        fixture.view.unmount()
        vi.useRealTimers()
      }
    }
  )

  it('materializes dynamic host services before selected preview removal invokes effect callbacks', () => {
    const warnings = vi.spyOn(console, 'warn')
    const host = createWorkbenchHost()
    const root = document.createElement('div')
    document.body.append(root)
    const release = vi.fn()
    const select = vi.fn()
    const commands: EditorGroupServices = {
      ...mockCommands().commands,
      bind: vi.fn(() => release),
      select,
      close: id => {
        const previous = host.getSnapshot()
        host.publish({
          ...previous,
          editor: {
            ...previous.editor!,
            groups: previous.editor!.groups.map(group => ({
              ...group,
              activeTabId: 'one',
              sections: group.sections
                .filter(section => !section.tabs.some(tab => tab.id === id))
                .map(section => ({
                  ...section,
                  tabs: section.tabs.map(tab => ({ ...tab, selected: tab.id === 'one' }))
                }))
            }))
          }
        })
      }
    }
    const detach = host.attach({} as WorkbenchCommands, undefined, {
      editor: { group: () => commands, setSplitLayout: () => {}, resetWidths: () => {} }
    })
    const shell = mountSolidShell(root, host)
    const publish = (groups: EditorGroupSnapshot[]) => {
      host.publish({
        ...host.getSnapshot(),
        ready: true,
        hasEditor: true,
        hasProject: true,
        library: { visible: false, loading: false, error: null },
        editor: {
          groups,
          focusedGroupId: groups[0]!.id,
          widths: groups.map(() => `${100 / groups.length}%`)
        }
      })
      flush()
    }
    try {
      const main = {
        ...group('main'),
        activeTabId: 'two',
        sections: [
          { id: 'one', group: null, tabs: [tab('one')] },
          { id: 'two', group: null, tabs: [{ ...tab('two', true), preview: true }] }
        ]
      }
      publish([main])
      publish([
        {
          ...main,
          sections: main.sections.map(section => ({
            ...section,
            tabs: section.tabs.map(tab => ({ ...tab, dirty: tab.id === 'two' }))
          }))
        }
      ])
      publish([main])
      fireEvent.click(root.querySelector<HTMLButtonElement>('[aria-label="Close two.json"]')!)
      flush()
      expect(root.querySelector('[role="tab"][aria-selected="true"]')!.textContent).toContain(
        'one.json'
      )
      expect(host.getSnapshot().editor!.groups[0]!.sections).toHaveLength(1)
      publish([group('main'), { ...main, id: 'beside' }])
      fireEvent.click(
        root.querySelector<HTMLButtonElement>(
          '[data-salp-editor-group="beside"] [aria-label="Close two.json"]'
        )!
      )
      flush()
      expect(
        root.querySelector('[data-salp-editor-group="beside"] [role="tab"][aria-selected="true"]')!
          .textContent
      ).toContain('one.json')
      expect(warnings.mock.calls.flat().join(' ')).not.toMatch(
        /PRIMITIVE_IN_EFFECT_CALLBACK|PRIMITIVE_IN_FORBIDDEN_SCOPE|STRICT_READ_UNTRACKED|NO_OWNER/
      )
    } finally {
      shell.dispose()
      detach()
      root.remove()
      warnings.mockRestore()
    }
  })

  it('retains actual tab and pane DOM through fresh snapshots, reorders and active changes', () => {
    const fixture = setup()
    const one = screen.getByRole('tab', { name: /one.json/ })
    const pane = screen.getByRole('tabpanel')
    const elements = vi.mocked(fixture.commands.bind).mock.calls[0]![0]
    expect(elements.pane).toBe(pane)
    expect(elements.tabs.getAttribute('role')).toBe('tablist')
    fixture.publish({
      groups: [
        {
          ...group('main'),
          activeTabId: 'two',
          sections: [
            { id: 'two', group: null, tabs: [tab('two', true)] },
            { id: 'one', group: null, tabs: [{ ...tab('one'), dirty: true }] }
          ]
        }
      ],
      focusedGroupId: 'main',
      widths: ['100%']
    })
    expect(screen.getByRole('tab', { name: /one.json/ })).toBe(one)
    expect(screen.getByRole('tabpanel')).toBe(pane)
    expect(screen.getByRole('tab', { name: /two.json/ }).getAttribute('aria-selected')).toBe('true')
    expect(fixture.commands.bind).toHaveBeenCalledTimes(1)
    fixture.view.unmount()
    expect(fixture.release).toHaveBeenCalledTimes(1)
  })

  it('keeps close/actions out of tab activation and delegates keyboard, drag and grouped-tab operations to the owner', () => {
    const fixture = setup()
    const first = screen.getByRole('tab', { name: /one.json/ })
    fireEvent.click(screen.getByRole('button', { name: 'Close one.json' }))
    expect(fixture.commands.close).toHaveBeenCalledExactlyOnceWith('one')
    expect(fixture.commands.select).not.toHaveBeenCalled()
    expect(fixture.commands.tabEvent).not.toHaveBeenCalled()
    fireEvent.keyDown(first, { key: 'ArrowRight' })
    expect(fixture.commands.tabEvent).toHaveBeenCalledWith(
      'one',
      'keyDown',
      expect.any(KeyboardEvent)
    )
    fireEvent.pointerDown(first, { button: 0 })
    expect(fixture.commands.tabEvent).toHaveBeenCalledWith('one', 'pointerDown', expect.anything())
    fireEvent.contextMenu(first)
    expect(fixture.commands.select).toHaveBeenCalledWith('one')
    expect(fixture.commands.openMenu).toHaveBeenCalledWith('one')
    fireEvent.click(screen.getByRole('button', { name: 'Split editor right' }))
    expect(fixture.commands.split).toHaveBeenCalledTimes(1)
  })

  it('renders expanded/collapsed canonical groups and a toolbar continuous with the active tab surface', () => {
    const fixture = setup()
    const expanded = group('main')
    expanded.sections = [
      {
        id: 'animals',
        group: { id: 'animals', label: 'Animals', expanded: true, count: 2, dirty: true },
        tabs: [tab('one', true), tab('two')]
      }
    ]
    fixture.publish({ groups: [expanded], focusedGroupId: 'main', widths: ['100%'] })
    fireEvent.click(screen.getByRole('button', { name: /Collapse group Animals/ }))
    expect(fixture.commands.toggleGroup).toHaveBeenCalledWith('one')
    expect(screen.getAllByRole('tab')).toHaveLength(2)
    fixture.publish({
      groups: [
        {
          ...expanded,
          sections: [
            {
              ...expanded.sections[0]!,
              group: { ...expanded.sections[0]!.group!, expanded: false },
              tabs: [{ ...tab('one', true), label: 'Animals', collapsed: true, count: 2 }]
            }
          ]
        }
      ],
      focusedGroupId: 'main',
      widths: ['100%']
    })
    expect(screen.getAllByRole('tab')).toHaveLength(1)
    expect(screen.getByRole('tab', { name: /Animals/ }).getAttribute('aria-selected')).toBe('true')
    // A tab without actions gets no action bar at all.
    expect(fixture.view.container.querySelector('[data-salp-editor-action-bar]')).toBeNull()
    fixture.publish({
      groups: [
        {
          ...expanded,
          toolbar: [
            { id: 'edit', entries: [{ id: 'save', type: 'action', title: 'Save', icon: 'save' }] }
          ]
        } as never
      ],
      focusedGroupId: 'main',
      widths: ['100%']
    })
    const toolbar = fixture.view.container.querySelector('[data-salp-editor-action-bar]')!
    expect(toolbar.className).toContain('!bg-[var(--salp-surface)]')
    expect(toolbar.className).toContain('!border-0')
    expect(fixture.view.container.querySelector('[data-salp-tab-strip]')!.nextElementSibling).toBe(
      toolbar
    )
  })

  it('gives every split its own named floating surface and retains bound content through resize and reorder', () => {
    const fixture = setup()
    const firstSurface = screen.getByRole('region', { name: 'Editor group 1' })
    const firstPane = screen.getByRole('tabpanel')
    const code = document.createElement('div')
    firstPane.append(code)
    fixture.publish({
      groups: [group('main'), { ...group('right'), focused: false }],
      focusedGroupId: 'main',
      widths: ['60%', '40%']
    })
    const surfaces = screen.getAllByRole('region', { name: /Editor group/ })
    expect(surfaces).toHaveLength(2)
    expect(surfaces[0]).toBe(firstSurface)
    // Each surface fills a resizable panel of one group.
    const panels = surfaces.map(surface => surface.parentElement!)
    expect(panels[0]!.parentElement).toBe(panels[1]!.parentElement)
    expect(surfaces.every(surface => surface.getAttribute('data-variant') === 'floating')).toBe(
      true
    )
    expect(
      surfaces.every(surface => surface.querySelectorAll('[data-salp-editor-group]').length === 1)
    ).toBe(true)
    expect(surfaces[0]!.hasAttribute('data-focused')).toBe(true)
    expect(surfaces[1]!.hasAttribute('data-focused')).toBe(false)
    expect(panels[0]!.getAttribute('data-slot')).toBe('resizable-panel')
    fixture.publish({
      groups: [group('right'), { ...group('main'), focused: false }],
      focusedGroupId: 'right',
      widths: ['45%', '55%']
    })
    expect(screen.getByRole('region', { name: 'Editor group 2' })).toBe(firstSurface)
    expect(firstPane.contains(code)).toBe(true)
    expect(fixture.commands.bind).toHaveBeenCalledTimes(2)
  })

  it('retains collapsed group chrome when a cross-pane drop replaces its representative and retires the source pane', () => {
    const warnings = vi.spyOn(console, 'warn')
    const fixture = setup()
    const target = {
      ...group('main'),
      sections: [
        {
          id: 'files',
          group: { id: 'files', label: 'Project files', expanded: false, count: 2, dirty: false },
          tabs: [{ ...tab('one', true), label: 'Project files', collapsed: true, count: 2 }]
        }
      ]
    }
    fixture.publish({
      groups: [
        target,
        {
          ...group('source'),
          sections: [{ id: 'incoming', group: null, tabs: [tab('incoming', true)] }],
          activeTabId: 'incoming'
        }
      ],
      focusedGroupId: 'source',
      widths: ['50%', '50%']
    })
    const representative = fixture.view.container.querySelector(
      '[data-tab-group="files"] [role="tab"]'
    )!
    fixture.publish({
      groups: [
        {
          ...target,
          activeTabId: 'incoming',
          sections: [
            {
              ...target.sections[0]!,
              group: { ...target.sections[0]!.group!, count: 3 },
              tabs: [
                { ...tab('incoming', true), label: 'Project files', collapsed: true, count: 3 }
              ]
            }
          ]
        }
      ],
      focusedGroupId: 'main',
      widths: ['100%']
    })
    expect(screen.getAllByRole('tab')).toHaveLength(1)
    expect(screen.getByRole('tab')).toBe(representative)
    fireEvent.click(screen.getByRole('button', { name: 'Expand tab group Project files' }))
    expect(fixture.commands.toggleGroup).toHaveBeenLastCalledWith('incoming')
    expect(warnings.mock.calls.flat().join(' ')).not.toMatch(
      /PRIMITIVE_IN_EFFECT_CALLBACK|PRIMITIVE_IN_FORBIDDEN_SCOPE|STRICT_READ_UNTRACKED|NO_OWNER/
    )
    warnings.mockRestore()
  })

  it('resizes groups through the shared gutter in percent, committing on release, and resets on double-click', async () => {
    const fixture = setup()
    fixture.publish({
      groups: [group('main'), group('right')],
      focusedGroupId: 'main',
      widths: ['50%', '50%']
    })
    await Promise.resolve()
    flush()
    // The owner publishes each layout back, as the workspace does.
    fixture.workspaceCommands.setSplitLayout.mockImplementation((layout: number[]) =>
      fixture.publish({
        groups: [group('main'), group('right')],
        focusedGroupId: 'main',
        widths: layout.map(value => `${value}%`)
      })
    )
    const handle = screen.getByRole('separator', { name: 'Resize editor groups 1 and 2' })
    expect(handle.getAttribute('data-variant')).toBe('gutter')
    expect(handle.getAttribute('aria-valuenow')).toBe('50')
    const press = async (key: string) => {
      fireEvent.keyDown(handle, { key })
      flush()
      fireEvent.keyUp(handle, { key })
      await Promise.resolve()
      flush()
    }
    await press('ArrowRight')
    expect(fixture.workspaceCommands.setSplitLayout).toHaveBeenCalledWith([51, 49])
    expect(fixture.workspaceCommands.setSplitLayout).toHaveBeenLastCalledWith([51, 49], true)
    await press('Home')
    expect(fixture.workspaceCommands.setSplitLayout).toHaveBeenLastCalledWith([15, 85], true)
    await press('End')
    expect(fixture.workspaceCommands.setSplitLayout).toHaveBeenLastCalledWith([85, 15], true)
    fireEvent.dblClick(handle)
    expect(fixture.workspaceCommands.resetWidths).toHaveBeenCalledOnce()
    await press('Enter')
    expect(fixture.workspaceCommands.resetWidths).toHaveBeenCalledTimes(2)
  })
})
