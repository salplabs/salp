import { createSignal, flush } from '@solidjs/signals'
import { memoryStorage } from '../../../test/memoryStorage'
import { createTestActionRegistry } from '../../../test/actionRegistry'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  actionMenuEntries,
  flattenActionGroups,
  resolveActionValue,
  resolveAction,
  invokeAction,
  type ActionContext,
  type AppAction
} from './actions'
import {
  actionKeybindFromEvent,
  displayKeybindParts,
  eventMatchesKeybind,
  heldModifierParts,
  keybindParts,
  resolveKeybind,
  resolveKeybinds,
  hasKeybindOverride,
  sameKeybind,
  setKeybindOverride
} from './keybinds'

const ctx: ActionContext = { hasProject: true, dirtyCount: 0 }

describe('createActionRegistry', () => {
  it('registers, matches, and runs actions', async () => {
    const registry = createTestActionRegistry()
    let ran = false
    registry.register({
      id: 'work.build',
      title: 'Build project',
      category: 'Build',
      keywords: ['compile'],
      defaultKeybind: { key: 'b', primary: true },
      when: c => c.hasProject,
      run: () => {
        ran = true
      }
    })

    expect(registry.match('build', ctx).map(m => m.action.id)).toEqual(['work.build'])
    expect(registry.match('compile', ctx)).toHaveLength(1)
    await registry.run('work.build', ctx)
    expect(ran).toBe(true)
  })

  it('honors when() predicates', () => {
    const registry = createTestActionRegistry()
    registry.register({
      id: 'work.build',
      title: 'Build',
      when: c => c.hasProject,
      run: () => {}
    })
    expect(registry.enabled({ hasProject: false, dirtyCount: 0 })).toHaveLength(0)
  })

  it('keeps unavailable menu actions visible but disabled', () => {
    const registry = createTestActionRegistry()
    registry.register({
      id: 'work.build',
      title: 'Build',
      menuGroup: 'Build',
      when: c => c.hasProject,
      run: () => {}
    })

    const entries = registry.menuGroups({ hasProject: false, dirtyCount: 0 })[0]?.entries ?? []
    expect(entries).toMatchObject([{ type: 'action', action: { id: 'work.build' } }])
  })

  it('does not expose disabled actions to command search', () => {
    const registry = createTestActionRegistry()
    registry.register({
      id: 'pack.exportMcpack',
      title: 'Export .mcpack',
      menuGroup: 'Build',
      disabled: true,
      run: () => {}
    })

    expect(registry.match('mcpack', ctx)).toEqual([])
  })

  it('does not create application menus from command categories', () => {
    const registry = createTestActionRegistry()
    registry.register({ id: 'work.build', title: 'Build', category: 'Build', run: () => {} })

    expect(registry.menuGroups(ctx)).toEqual([])
  })

  it('keeps Build actions in one ordered menu group', () => {
    const registry = createTestActionRegistry()
    registry.register({
      id: 'work.build',
      title: 'Build',
      category: 'Build',
      menuGroup: 'Build',
      run: () => {}
    })
    registry.register({
      id: 'pack.exportMcaddon',
      title: 'Export .mcaddon',
      category: 'Build',
      menuGroup: 'Build',
      run: () => {}
    })
    const groups = registry.menuGroups(ctx)
    expect(groups.map(group => group.label)).toEqual(['Build'])
    expect(
      groups[0]!.entries.map(entry => (entry.type === 'action' ? entry.action.id : entry.type))
    ).toEqual(['work.build', 'pack.exportMcaddon'])
  })

  it('separates explicit menu sections without adding empty separators', () => {
    const registry = createTestActionRegistry()
    registry.register({
      id: 'edit.undo',
      title: 'Undo',
      menuGroup: 'Edit',
      menuSection: 'History',
      run: () => {}
    })
    registry.register({
      id: 'edit.redo',
      title: 'Redo',
      menuGroup: 'Edit',
      menuSection: 'History',
      run: () => {}
    })
    registry.register({
      id: 'edit.copy',
      title: 'Copy',
      menuGroup: 'Edit',
      menuSection: 'Clipboard',
      run: () => {}
    })
    registry.register({
      id: 'edit.paste',
      title: 'Paste',
      menuGroup: 'Edit',
      menuSection: 'Clipboard',
      run: () => {}
    })
    registry.register({
      id: 'edit.search',
      title: 'Find in Files',
      menuGroup: 'Edit',
      menuSection: 'Search',
      run: () => {}
    })

    const entries = registry.menuGroups(ctx)[0]?.entries ?? []
    expect(entries.map(entry => (entry.type === 'action' ? entry.action.id : entry.type))).toEqual([
      'edit.undo',
      'edit.redo',
      'separator',
      'edit.copy',
      'edit.paste',
      'separator',
      'edit.search'
    ])
  })

  it('preserves the primary binding on an Edit menu action', () => {
    const registry = createTestActionRegistry()
    const run = () => {}
    registry.register({
      id: 'work.selectAll',
      title: 'Select All',
      menuGroup: 'Edit',
      menuSection: 'Clipboard',
      defaultKeybind: { key: 'a', primary: true },
      run
    })

    const entry = registry.menuGroups(ctx)[0]?.entries[0]
    expect(entry).toMatchObject({ type: 'action', action: { id: 'work.selectAll' } })
    if (entry?.type !== 'action') return

    expect(entry.action.defaultKeybind).toEqual({ key: 'a', primary: true })
    expect(displayKeybindParts(entry.action.defaultKeybind!, true)).toEqual(['⌘', 'A'])
    expect(displayKeybindParts(entry.action.defaultKeybind!, false)).toEqual(['Ctrl', 'A'])
  })

  it('keeps disabled global actions in menu groups without executing them', async () => {
    const registry = createTestActionRegistry()
    let ran = false
    registry.register({
      id: 'work.undo',
      title: 'Undo',
      menuGroup: 'Edit',
      disabled: () => true,
      run: () => {
        ran = true
      }
    })
    expect(registry.menuGroups(ctx)[0]?.label).toBe('Edit')
    expect(await registry.run('work.undo', ctx)).toBe(false)
    expect(ran).toBe(false)
  })

  it('re-evaluates live undo and redo availability in the application menu', () => {
    const registry = createTestActionRegistry()
    let canUndo = false
    let canRedo = false
    registry.register({
      id: 'work.undo',
      title: 'Undo',
      menuGroup: 'Edit',
      disabled: () => !canUndo,
      run: () => {}
    })
    registry.register({
      id: 'work.redo',
      title: 'Redo',
      menuGroup: 'Edit',
      disabled: () => !canRedo,
      run: () => {}
    })

    const menuDisabled = (id: string) => {
      const entry = registry
        .menuGroups(ctx)[0]
        ?.entries.find(candidate => candidate.type === 'action' && candidate.action.id === id)
      return entry?.type === 'action' ? resolveActionValue(entry.action.disabled, false) : undefined
    }

    expect(menuDisabled('work.undo')).toBe(true)
    expect(menuDisabled('work.redo')).toBe(true)

    canUndo = true
    expect(menuDisabled('work.undo')).toBe(false)
    expect(menuDisabled('work.redo')).toBe(true)

    canUndo = false
    canRedo = true
    expect(menuDisabled('work.undo')).toBe(true)
    expect(menuDisabled('work.redo')).toBe(false)

    canUndo = true
    canRedo = false
    expect(menuDisabled('work.undo')).toBe(false)
    expect(menuDisabled('work.redo')).toBe(true)
  })

  it('runs actions that are visible in menus but hidden from commands', async () => {
    const registry = createTestActionRegistry()
    let ran = false
    registry.register({
      id: 'model.addCube',
      title: 'Add cube',
      menuGroup: 'Model Studio',
      surfaces: { menu: true, command: false, tabBar: false },
      run: () => {
        ran = true
      }
    })

    expect(registry.list().some(action => action.id === 'model.addCube')).toBe(false)
    expect(registry.menuGroups(ctx)[0]?.entries[0]).toMatchObject({ type: 'action' })
    expect(await registry.run('model.addCube', ctx)).toBe(true)
    expect(ran).toBe(true)
  })

  it('keeps editor-local groups out of the application menu', () => {
    const registry = createTestActionRegistry()
    registry.registerSource('editor', {
      groups: () => [
        {
          id: 'model-tools',
          label: 'Model Studio',
          actions: [{ id: 'model.addCube', title: 'Add cube', run: () => {} }]
        }
      ]
    })

    expect(registry.menuGroups(ctx)).toEqual([])
    expect(registry.list().map(action => action.id)).toContain('model.addCube')
  })

  it('uses the familiar top-level menu order', () => {
    const registry = createTestActionRegistry()
    registry.register({ id: 'help.about', title: 'About', menuGroup: 'Help', run: () => {} })
    registry.register({ id: 'run.minecraft', title: 'Minecraft', menuGroup: 'Run', run: () => {} })
    registry.register({ id: 'file.open', title: 'Open', menuGroup: 'File', run: () => {} })
    registry.register({ id: 'build.build', title: 'Build', menuGroup: 'Build', run: () => {} })
    registry.register({ id: 'view.panel', title: 'Panel', menuGroup: 'View', run: () => {} })
    registry.register({ id: 'edit.undo', title: 'Undo', menuGroup: 'Edit', run: () => {} })

    expect(registry.menuGroups(ctx).map(group => group.label)).toEqual([
      'File',
      'Edit',
      'View',
      'Run',
      'Build',
      'Help'
    ])
  })

  it('lists and runs nested editor commands', async () => {
    const registry = createTestActionRegistry()
    const run = vi.fn()
    registry.registerSource('editor', {
      groups: () => [
        {
          id: 'model-positioning',
          actions: [
            {
              id: 'model.camera.view',
              title: 'Perspective',
              submenu: [
                {
                  id: 'model.camera.views',
                  actions: [{ id: 'model.camera.front', title: 'Front', run }]
                }
              ]
            }
          ]
        }
      ]
    })
    expect(registry.list().map(action => action.id)).toContain('model.camera.front')
    await registry.run('model.camera.front', ctx)
    expect(run).toHaveBeenCalledOnce()
  })

  it('skips cycles without hiding the same command in sibling menus', () => {
    const leaf = { id: 'leaf', title: 'Leaf', run: () => {} }
    const root: AppAction = { id: 'root', title: 'Root' }
    const nested = {
      id: 'nested',
      title: 'Nested',
      submenu: [{ id: 'children', actions: [root, leaf] }]
    }
    root.submenu = [{ id: 'items', actions: [nested, leaf] }]
    expect(actionMenuEntries([{ id: 'menu', actions: [root] }], ctx)).toMatchObject([
      {
        type: 'submenu',
        entries: [
          { type: 'submenu', entries: [{ type: 'action', action: leaf }] },
          { type: 'action', action: leaf }
        ]
      }
    ])
  })

  it('projects an application submenu without a parent handler', () => {
    const registry = createTestActionRegistry()
    registry.register({
      id: 'model.camera.view',
      title: 'Perspective',
      menuGroup: 'Model Studio',
      submenu: [
        {
          id: 'model.camera.views',
          actions: [{ id: 'model.camera.front', title: 'Front', run: () => {} }]
        }
      ]
    })
    const menuEntries = registry.menuGroups(ctx)[0]?.entries ?? []
    expect(menuEntries[0]).toMatchObject({
      type: 'submenu',
      entries: [{ type: 'action', action: { id: 'model.camera.front' } }]
    })
  })

  it('normalizes nested groups and dividers without empty separators', () => {
    const entries = actionMenuEntries(
      [
        {
          id: 'model-structure',
          label: 'Model Studio',
          actions: [],
          entries: [
            { type: 'divider' },
            { id: 'model.addCube', title: 'Add cube', run: () => {} },
            { type: 'divider' },
            {
              id: 'model.perspective',
              title: 'Perspective',
              submenu: [
                {
                  id: 'perspectives',
                  entries: [
                    { id: 'front', title: 'Front', run: () => {} },
                    { type: 'divider' },
                    { id: 'side', title: 'Side', run: () => {} }
                  ],
                  actions: []
                }
              ]
            },
            { type: 'divider' }
          ]
        }
      ],
      ctx
    )
    expect(entries.map(entry => entry.type)).toEqual(['action', 'separator', 'submenu'])
    const submenu = entries[2]
    expect(submenu?.type).toBe('submenu')
    if (submenu?.type === 'submenu') {
      expect(submenu.entries.map(entry => entry.type)).toEqual(['action', 'separator', 'action'])
    }
  })

  it('exposes submenu parent handlers as the first submenu action', async () => {
    const registry = createTestActionRegistry()
    let ran = false
    registry.register({
      id: 'model.camera.view',
      title: 'Perspective',
      menuGroup: 'Model Studio',
      submenu: [
        {
          id: 'perspectives',
          actions: [{ id: 'front', title: 'Front', run: () => {} }]
        }
      ],
      run: () => {
        ran = true
      }
    })

    const entry = registry.menuGroups(ctx)[0]?.entries[0]
    expect(entry?.type).toBe('submenu')
    if (entry?.type === 'submenu') {
      expect(entry.entries[0]).toMatchObject({
        type: 'action',
        action: { id: 'model.camera.view' }
      })
    }
    expect(registry.list().map(action => action.id)).toContain('model.camera.view')
    expect(await registry.run('model.camera.view', ctx)).toBe(true)
    expect(ran).toBe(true)
  })

  it('keeps only opted-in empty submenus, disabled, whatever made them unavailable', () => {
    const registry = createTestActionRegistry()
    const empty = { id: 'choices', actions: [] }
    registry.register({
      id: 'kept',
      title: 'Kept',
      menuGroup: 'Build',
      description: 'Nothing yet',
      keepWhenEmpty: true,
      submenu: [empty]
    })
    registry.register({
      id: 'keptWhen',
      title: 'Kept when',
      menuGroup: 'Build',
      keepWhenEmpty: true,
      when: () => false,
      submenu: [empty]
    })
    registry.register({
      id: 'disabled',
      title: 'Disabled',
      menuGroup: 'Build',
      disabled: true,
      submenu: [empty]
    })
    registry.register({ id: 'nothing', title: 'Nothing', menuGroup: 'Build', submenu: [empty] })

    expect(registry.menuGroups(ctx)[0]?.entries).toEqual([
      expect.objectContaining({
        type: 'submenu',
        label: 'Kept',
        description: 'Nothing yet',
        disabled: true,
        entries: []
      }),
      expect.objectContaining({ type: 'submenu', label: 'Kept when', disabled: true, entries: [] })
    ])
  })

  it('resolves dynamic submenu labels and active child state', () => {
    const registry = createTestActionRegistry()
    let selected = 'front'
    registry.register({
      id: 'model.camera.view',
      title: () => (selected === 'front' ? 'Front view' : 'Side view'),
      menuGroup: 'Model Studio',
      submenu: () => [
        {
          id: 'perspectives',
          actions: [
            {
              id: 'front',
              title: 'Front',
              active: () => selected === 'front',
              run: () => {
                selected = 'front'
              }
            },
            {
              id: 'side',
              title: 'Side',
              active: () => selected === 'side',
              run: () => {
                selected = 'side'
              }
            }
          ]
        }
      ]
    })

    const first = registry.menuGroups(ctx)[0]?.entries[0]
    expect(first?.type).toBe('submenu')
    if (first?.type === 'submenu') {
      expect(first.label).toBe('Front view')
      expect(
        first.entries.find(entry => entry.type === 'action' && entry.action.id === 'front')
      ).toBeTruthy()
    }
    selected = 'side'
    const second = registry.menuGroups(ctx)[0]?.entries[0]
    expect(second?.type === 'submenu' ? second.label : '').toBe('Side view')
  })
})

describe('keybinds', () => {
  function stubKeybindStorage() {
    const storage = memoryStorage()
    vi.stubGlobal('localStorage', storage)
    vi.stubGlobal('window', { dispatchEvent: () => true })
    /** Puts text in storage that this version would not write itself. */
    const store = (id: string, value: unknown) => {
      setKeybindOverride(id, null)
      storage.setItem(`salp-ide-keybind:${id}`, JSON.stringify(value))
    }
    return { storage, store }
  }
  afterEach(() => vi.unstubAllGlobals())
  it('previews only the held modifiers while waiting for a key', () => {
    expect(
      heldModifierParts({ metaKey: true, shiftKey: true, ctrlKey: false, altKey: false }, true)
    ).toEqual(['⌘', '⇧'])
    expect(
      heldModifierParts({ metaKey: false, shiftKey: false, ctrlKey: true, altKey: true }, false)
    ).toEqual(['Ctrl', 'Alt'])
    expect(
      heldModifierParts({ metaKey: false, shiftKey: false, ctrlKey: false, altKey: false }, true)
    ).toEqual([])
  })

  it('compares shortcuts ignoring letter case and absent modifiers', () => {
    expect(
      sameKeybind({ key: 'K', primary: true, shift: false }, { key: 'k', primary: true })
    ).toBe(true)
    expect(sameKeybind({ key: 'k', primary: true, shift: true }, { key: 'k', primary: true })).toBe(
      false
    )
  })

  it('formats primary and alternate modifiers for each platform', () => {
    const bind = { key: 's', primary: true, alt: true, shift: true }
    expect(displayKeybindParts(bind, false)).toEqual(['Ctrl', 'Alt', 'Shift', 'S'])
    expect(displayKeybindParts(bind, true)).toEqual(['⌘', '⌥', '⇧', 'S'])
    expect(keybindParts(bind, false)).toEqual(['ctrl', 'alt', 'shift', 'S'])
    expect(keybindParts(bind, true)).toEqual(['meta', 'alt', 'shift', 'S'])
    const macEvent = {
      key: 's',
      metaKey: true,
      ctrlKey: false,
      shiftKey: true,
      altKey: true
    } as KeyboardEvent
    const windowsEvent = { ...macEvent, metaKey: false, ctrlKey: true } as KeyboardEvent
    expect(eventMatchesKeybind(macEvent, bind, true)).toBe(true)
    expect(eventMatchesKeybind(windowsEvent, bind, false)).toBe(true)
  })

  it('keeps Command and Control distinct on macOS', () => {
    const bind = { key: 's', primary: true }
    const command = {
      key: 's',
      metaKey: true,
      ctrlKey: false,
      shiftKey: false,
      altKey: false
    } as KeyboardEvent
    const control = { ...command, metaKey: false, ctrlKey: true } as KeyboardEvent

    expect(eventMatchesKeybind(command, bind, true)).toBe(true)
    expect(eventMatchesKeybind(control, bind, true)).toBe(false)
    expect(eventMatchesKeybind(control, { key: 's' }, true)).toBe(false)
  })

  it('uses Control as the primary modifier off macOS', () => {
    const bind = { key: 's', primary: true }
    const control = {
      key: 's',
      metaKey: false,
      ctrlKey: true,
      shiftKey: false,
      altKey: false
    } as KeyboardEvent
    const command = { ...control, metaKey: true, ctrlKey: false } as KeyboardEvent

    expect(eventMatchesKeybind(control, bind, false)).toBe(true)
    expect(eventMatchesKeybind(command, bind, false)).toBe(false)
  })

  it.each([
    'Meta',
    'OS',
    'Control',
    'Shift',
    'Alt',
    'AltGraph',
    'Fn',
    'Dead',
    'Unidentified',
    'Process'
  ])('waits for a non-modifier key instead of recording %s', key => {
    expect(actionKeybindFromEvent({ key, metaKey: true } as KeyboardEvent, true)).toBeUndefined()
  })

  it('ignores composing and repeated keys while recording', () => {
    expect(actionKeybindFromEvent({ key: 'a', isComposing: true } as KeyboardEvent)).toBeUndefined()
    expect(actionKeybindFromEvent({ key: 'a', repeat: true } as KeyboardEvent)).toBeUndefined()
  })

  it('records a Command symbol chord only once its printable key arrives', () => {
    expect(actionKeybindFromEvent({ key: '#', metaKey: true } as KeyboardEvent, true)).toEqual({
      key: '#',
      primary: true,
      shift: undefined,
      alt: undefined
    })
  })

  it('normalizes composed Option characters when recording and matching', () => {
    const event = {
      key: 'Ï',
      code: 'KeyF',
      metaKey: true,
      ctrlKey: false,
      shiftKey: true,
      altKey: true
    } as KeyboardEvent
    const bind = actionKeybindFromEvent(event, true)

    expect(bind).toEqual({ key: 'f', primary: true, shift: true, alt: true })
    expect(eventMatchesKeybind(event, bind!, true)).toBe(true)

    const optionA = {
      ...event,
      metaKey: false,
      key: 'å',
      code: 'KeyA',
      altKey: true,
      shiftKey: false
    } as KeyboardEvent
    const optionBind = actionKeybindFromEvent(optionA, true)
    expect(optionBind).toMatchObject({ key: 'a', alt: true })
    expect(eventMatchesKeybind(optionA, { key: 'a', alt: true }, true)).toBe(true)
  })

  it('keeps French è out of Alt+7 and records German Command+Ö without Option', () => {
    const event = {
      key: 'è',
      code: 'Digit7',
      altKey: false,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false
    } as KeyboardEvent
    expect(eventMatchesKeybind(event, { key: '7', alt: true }, true)).toBe(false)
    expect(
      actionKeybindFromEvent(
        { ...event, key: 'Ö', code: 'Semicolon', metaKey: true } as KeyboardEvent,
        true
      )
    ).toEqual({ key: 'ö', primary: true })
  })

  it.each([
    [true, 'z', 'KeyY'],
    [true, 'y', 'KeyZ'],
    [false, 'z', 'KeyY'],
    [false, 'A', 'KeyQ']
  ] as const)(
    'records and matches the layout letter (mac=%s, key=%s, code=%s)',
    (mac, key, code) => {
      const event = {
        key,
        code,
        altKey: true,
        metaKey: false,
        ctrlKey: false,
        shiftKey: key === 'A'
      } as KeyboardEvent
      const bind = { key: key.toLowerCase(), alt: true, shift: event.shiftKey || undefined }
      expect(actionKeybindFromEvent(event, mac)).toMatchObject(bind)
      expect(eventMatchesKeybind(event, bind, mac)).toBe(true)
      expect(eventMatchesKeybind(event, { ...bind, key: code.slice(3) }, mac)).toBe(false)
    }
  )

  it('reads and writes lists of shortcuts with the primary modifier', () => {
    const { storage, store } = stubKeybindStorage()
    store('work.save', [{ key: 's', primary: true, shift: true }])
    const action = { id: 'work.save', defaultKeybind: { key: 'x' } }
    expect(resolveKeybind(action)).toEqual({ key: 's', primary: true, shift: true })

    store('work.build', [{ key: 'b', primary: true }])
    expect(resolveKeybind({ id: 'work.build' })).toEqual({ key: 'b', primary: true })

    setKeybindOverride('work.save', [
      { key: 'd', primary: true, alt: true },
      { key: 'D', primary: true, alt: true },
      { key: 'F2' }
    ])
    expect(storage.getItem('salp-ide-keybind:work.save')).toBe(
      JSON.stringify([{ key: 'd', primary: true, alt: true }, { key: 'F2' }])
    )
    expect(resolveKeybinds(action)).toEqual([{ key: 'd', primary: true, alt: true }, { key: 'F2' }])
    expect(hasKeybindOverride('work.save')).toBe(true)

    setKeybindOverride('work.save', [])
    expect(resolveKeybinds(action)).toEqual([])
    expect(resolveKeybind(action)).toBeUndefined()

    setKeybindOverride('work.save', null)
    expect(resolveKeybinds(action)).toEqual([{ key: 'x' }])
    expect(hasKeybindOverride('work.save')).toBe(false)

    store('work.save', { key: 's' })
    expect(resolveKeybinds(action)).toEqual([{ key: 'x' }])
    store('work.save', [{ key: 1 }])
    expect(resolveKeybinds(action)).toEqual([{ key: 'x' }])
  })

  it('dispatches an action from any of its shortcuts and none once unbound', async () => {
    const { storage, store } = stubKeybindStorage()
    store('work.build', [{ key: 'b', primary: true }, { key: 'F7' }])
    const registry = createTestActionRegistry()
    let runs = 0
    registry.register({
      id: 'work.build',
      title: 'Build',
      defaultKeybind: { key: 'b', primary: true },
      run: () => {
        runs++
      }
    })
    const press = (key: string) =>
      registry.handleKeydown(
        {
          key,
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
          preventDefault: () => {}
        } as KeyboardEvent,
        ctx
      )
    expect(await press('F7')).toBe(true)
    expect(runs).toBe(1)
    const read = vi.spyOn(storage, 'getItem')
    await press('x')
    expect(read).not.toHaveBeenCalled()
    setKeybindOverride('work.build', [])
    expect(await press('F7')).toBe(false)
    expect(runs).toBe(1)
  })

  it('matches and dispatches a bare F5 keybind', async () => {
    const registry = createTestActionRegistry()
    let ran = false
    registry.register({
      id: 'work.launchMinecraft',
      title: 'Launch Minecraft',
      defaultKeybind: { key: 'F5' },
      run: () => {
        ran = true
      }
    })
    const event = {
      key: 'F5',
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      preventDefault: () => {}
    } as KeyboardEvent

    expect(eventMatchesKeybind(event, { key: 'F5' })).toBe(true)
    expect(await registry.handleKeydown(event, ctx)).toBe(true)
    expect(ran).toBe(true)
  })

  it('blocks focus-required shortcuts outside the focused editor', async () => {
    const registry = createTestActionRegistry()
    let localRan = false
    let globalRan = false
    registry.register({
      id: 'model.tool.select',
      title: 'Select',
      defaultKeybind: { key: 's' },
      requiresEditorFocus: true,
      run: () => {
        localRan = true
      }
    })
    registry.register({
      id: 'work.save',
      title: 'Save',
      defaultKeybind: { key: 'b' },
      run: () => {
        globalRan = true
      }
    })

    const localEvent = {
      key: 's',
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      preventDefault: () => {}
    } as KeyboardEvent
    const globalEvent = { ...localEvent, key: 'b' } as KeyboardEvent

    expect(await registry.handleKeydown(localEvent, { ...ctx, editorFocused: false })).toBe(false)
    expect(localRan).toBe(false)
    expect(await registry.handleKeydown(globalEvent, { ...ctx, editorFocused: false })).toBe(true)
    expect(globalRan).toBe(true)
    expect(await registry.handleKeydown(localEvent, { ...ctx, editorFocused: true })).toBe(true)
    expect(localRan).toBe(true)
  })

  it('keeps direct local action execution available while guarding native execution', async () => {
    const registry = createTestActionRegistry()
    let ran = 0
    registry.register({
      id: 'model.addCube',
      title: 'Add cube',
      requiresEditorFocus: true,
      run: () => {
        ran += 1
      }
    })

    expect(await registry.run('model.addCube', ctx)).toBe(true)
    expect(ran).toBe(1)
    expect(await registry.run('model.addCube', { ...ctx, editorFocused: false })).toBe(false)
    expect(ran).toBe(1)
  })
})

describe('explicit action control state', () => {
  it('keeps visual activity separate and resolves current pressed/badge state', async () => {
    let pressed = false
    let count: number | string = 0
    let severity: 'warning' | 'error' = 'warning'
    let runs = 0
    const action: AppAction = {
      id: 'grid',
      title: 'Pixel grid',
      control: 'toggle',
      pressed: () => pressed,
      badge: () => count,
      badgeColor: () => severity,
      run: () => {
        runs++
        pressed = !pressed
      }
    }
    expect(resolveAction({ id: 'undo', title: 'Undo', active: true }, ctx)).toMatchObject({
      control: 'button',
      active: true,
      pressed: undefined
    })
    expect(resolveAction(action, ctx)).toMatchObject({
      control: 'toggle',
      pressed: false,
      badge: undefined,
      badgeColor: 'warning'
    })
    await invokeAction(action, ctx)
    count = '0'
    severity = 'error'
    expect(runs).toBe(1)
    expect(resolveAction(action, ctx)).toMatchObject({
      pressed: true,
      badge: '0',
      badgeColor: 'error'
    })
  })
})

describe('action tree traversal', () => {
  it('asks a source once, whatever is looked up, pressed or opened, until its actions change', async () => {
    const registry = createTestActionRegistry()
    const [names, setNames] = createSignal(['F1'])
    const run = vi.fn()
    const actions = vi.fn((): AppAction[] =>
      names().map(title => ({
        id: title,
        title,
        menuGroup: 'File',
        defaultKeybind: { key: title },
        run
      }))
    )
    const press = (key: string) =>
      registry.handleKeydown({ key, preventDefault: () => {} } as KeyboardEvent, ctx)
    registry.registerSource('late', { actions })
    expect(actions).toHaveBeenCalledOnce()
    for (let count = 0; count < 5; count++) {
      await press('F1')
      registry.list()
      registry.get('F1')
      registry.menuEntries('File', ctx)
    }
    expect(run).toHaveBeenCalledTimes(5)
    expect(actions).toHaveBeenCalledOnce()
    setNames(['F1', 'F2'])
    flush()
    expect(actions).toHaveBeenCalledTimes(2)
    await press('F2')
    expect(run).toHaveBeenCalledTimes(6)
  })

  it('flattens nested and cyclic submenus without duplicating self-id wrappers', () => {
    const leaf: AppAction = { id: 'leaf', title: 'Leaf', run: () => {} }
    const parent: AppAction = {
      id: 'parent',
      title: 'Parent',
      submenu: () => [
        {
          id: 'sub',
          actions: [{ id: 'parent', title: 'Shadowed', run: () => {} }, leaf, parent]
        }
      ]
    }
    expect(flattenActionGroups([{ id: 'root', actions: [parent] }]).map(a => a.id)).toEqual([
      'parent',
      'leaf'
    ])
  })
})
