import { fireEvent, render } from '@solidjs/testing-library'
import { editorGroupServices as services } from '../../test/editorGroupServices'
import { screen, waitFor } from '@testing-library/dom'
import { createSignal, flush, OBSERVE, onSettled, Show } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { IconButton } from '@salpland/ui'
import { EditorFeatureMenu } from './EditorFeatureMenu'
import type { EditorFeatureMenu as Snapshot, EditorGroupServices } from './contracts'

/** The tree hands focus to a row a microtask after it's focused; keys go to that row. */
async function settled() {
  flush()
  await Promise.resolve()
  flush()
  await Promise.resolve()
  flush()
}

const menu = (patch: Partial<Snapshot> = {}): Snapshot => ({
  open: false,
  tabId: 'one',
  group: false,
  title: 'Wolf',
  path: 'BP/wolf.json',
  icon: 'file',
  mode: 'connected',
  groups: [],
  selectedGroupId: null,
  sections: [],
  actions: [
    [
      { id: 'rename', label: 'Rename group' },
      { id: 'disabled', label: 'Unavailable', disabled: true }
    ]
  ],
  loading: false,
  error: null,
  status: null,
  fileItems: [],
  query: '',
  filesLoading: false,
  filesError: null,
  ...patch
})
const captures: ReturnType<NonNullable<typeof OBSERVE>['diagnostics']['capture']>[] = []
afterEach(() => {
  for (const capture of captures.splice(0)) {
    expect(
      capture.events.filter(event =>
        [
          'STRICT_READ_UNTRACKED',
          'NO_OWNER_EFFECT',
          'REACTIVE_WRITE_IN_OWNED_SCOPE',
          'PRIMITIVE_IN_EFFECT_CALLBACK'
        ].includes(event.code)
      )
    ).toEqual([])
    capture.stop()
  }
})
function mount(initial: Snapshot, browse = true) {
  const commands = services()
  let publish!: (next: Snapshot) => unknown
  let replace!: (next: EditorGroupServices) => unknown
  let showEditor!: (open: boolean) => unknown
  let current = initial
  function NextEditor() {
    let input!: HTMLInputElement
    onSettled(() => {
      input.focus({ preventScroll: true })
    })
    return (
      <input
        ref={element => {
          input = element
        }}
        aria-label="Renamed group"
      />
    )
  }
  captures.push(OBSERVE!.diagnostics.capture())
  const view = render(() => {
    const [snapshot, setSnapshot] = createSignal(initial)
    const [owner, setOwner] = createSignal(commands)
    const [editor, setEditor] = createSignal(false)
    publish = next => {
      current = next
      setSnapshot(next)
    }
    replace = setOwner
    showEditor = setEditor
    return (
      <>
        <EditorFeatureMenu
          menu={snapshot()}
          tabId="one"
          services={owner()}
          browse={browse}
          renderTrigger={attributes => <IconButton {...attributes} icon="files" label="Tab menu" />}
        />
        <Show when={editor()}>
          <NextEditor />
        </Show>
      </>
    )
  })
  vi.mocked(commands.openMenu).mockImplementation(() => publish({ ...current, open: true }))
  vi.mocked(commands.setMenuOpen).mockImplementation(open => publish({ ...current, open }))
  flush()
  return { view, commands, publish, replace, showEditor, current: () => current }
}
async function open(test: ReturnType<typeof mount>, plain = false) {
  const trigger = test.view.getByRole('button', { name: 'Tab menu' })
  if (plain) fireEvent.keyDown(trigger, { key: 'ArrowDown' })
  else fireEvent.click(trigger)
  flush()
  await screen.findByRole(plain ? 'menu' : 'dialog')
  if (!plain) {
    const current = test.current()
    if (
      current.loading ||
      (current.mode === 'add-files' && current.filesLoading && !current.fileItems.length)
    )
      await screen.findByRole('status')
    else if (current.error || current.filesError) await screen.findByRole('alert')
    // The header already exists in the pill; wait for the expanded panel's content.
    else
      await waitFor(() =>
        expect(document.querySelector('[data-morph-panel] [data-feature-menu-body]')).not.toBeNull()
      )
  }
}

/** Rows are tree items named by their label, then description and actions. */
const rowName = (label: string) => (name: string) =>
  name.startsWith(label) && !/^\d/.test(name.slice(label.length))
const row = (label: string) => screen.getByRole('treeitem', { name: rowName(label) })

describe('editor feature menus', () => {
  it('shows actions-only menus for ordinary tabs and runs commands after focus release', async () => {
    const test = mount(menu(), false)
    vi.mocked(test.commands.runMenu).mockImplementation(() => test.showEditor(true))
    await open(test, true)
    expect(screen.queryByRole('textbox', { name: 'Find a connected file' })).toBeNull()
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Unavailable' }), { key: 'Enter' })
    expect(test.commands.runMenu).not.toHaveBeenCalled()
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Rename group' }), { key: 'Enter' })
    flush()
    await waitFor(() => expect(test.commands.runMenu).toHaveBeenCalledExactlyOnceWith('rename'))
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Renamed group' }))
    test.view.unmount()
  })
  it('rejects a closing action if its editor service is replaced before focus is released', async () => {
    const test = mount(menu(), false)
    await open(test, true)
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Rename group' }), { key: 'Enter' })
    const replacement = services()
    test.replace(replacement)
    flush()
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    expect(test.commands.runMenu).not.toHaveBeenCalled()
    expect(replacement.runMenu).not.toHaveBeenCalled()
    test.view.unmount()
  })
  it('revalidates removed, disabled and replaced commands including their ancestors after dismissal', async () => {
    for (const actions of [
      [],
      [[{ id: 'rename', label: 'Rename group', disabled: true }]],
      [[{ id: 'rename', label: 'Delete group' }]],
      [
        [
          {
            id: 'parent',
            label: 'Group',
            disabled: true,
            children: [[{ id: 'rename', label: 'Rename group' }]]
          }
        ]
      ]
    ]) {
      const test = mount(menu(), false)
      await open(test, true)
      fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Rename group' }), { key: 'Enter' })
      test.publish({ ...test.current(), actions })
      flush()
      await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
      expect(test.commands.runMenu).not.toHaveBeenCalled()
      test.view.unmount()
    }
  })
  it('offers every tab and group action in one click from the strip below the header', async () => {
    const test = mount(menu())
    vi.mocked(test.commands.runMenu).mockImplementation(() => test.showEditor(true))
    await open(test)
    const strip = screen.getByRole('toolbar', { name: 'Tab actions' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.getByRole('button', { name: 'Unavailable' }).getAttribute('aria-disabled')).toBe(
      'true'
    )
    const rename = screen.getByRole('button', { name: 'Rename group' })
    expect(strip.contains(rename)).toBe(true)
    fireEvent.click(rename)
    flush()
    await waitFor(() => expect(test.commands.runMenu).toHaveBeenCalledExactlyOnceWith('rename'))
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Renamed group' }))
    )
    test.view.unmount()
  })
  it('keeps one header owner while a loading pill becomes the connected-file picker', async () => {
    const test = mount(
      menu({
        loading: true,
        sections: [
          {
            id: 'behavior',
            label: 'Behavior',
            members: [{ path: 'BP/wolf.json', label: 'Wolf behavior' }]
          }
        ]
      })
    )
    await open(test)
    const status = screen.getByRole('status')
    expect(status.textContent).toBe('Finding connected files…')
    expect(screen.queryByRole('textbox', { name: 'Find a connected file' })).toBeNull()
    expect(screen.queryByRole('toolbar', { name: 'Tab actions' })).toBeNull()
    const header = status.closest('header')
    const icon = header?.querySelector('[data-icon]')
    test.publish({ ...test.current(), loading: false })
    flush()
    const search = await screen.findByRole('textbox', { name: 'Find a connected file' })
    expect(header?.querySelector('[data-icon]')).toBe(icon)
    expect(header?.textContent).toContain('Wolf')
    expect(search.closest('[data-morph-surface]')).toBe(header?.closest('[data-morph-surface]'))
    expect(screen.getByRole('toolbar', { name: 'Tab actions' })).toBeDefined()
    test.view.unmount()
  })
  it('retains its outgoing feature header, rows and actions after the bridge retires the live menu', async () => {
    // This asserts the exit transition itself; the shared setup reduces motion.
    const root = document.documentElement
    const motion = root.dataset.salpMotion
    root.dataset.salpMotion = 'full'
    const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'animate')
    Object.defineProperty(Element.prototype, 'animate', {
      configurable: true,
      value: vi.fn((_frames: PropertyIndexedKeyframes, options: KeyframeAnimationOptions) => {
        const duration = Number(options.duration ?? 0)
        const animation = {
          onfinish: undefined as (() => void) | undefined,
          currentTime: 0,
          playState: 'running',
          effect: { getComputedTiming: () => ({ duration }) },
          cancel: () => {
            clearTimeout(timer)
            animation.playState = 'idle'
          },
          commitStyles: () => {}
        }
        const timer = setTimeout(
          () => {
            animation.currentTime = duration
            animation.playState = 'finished'
            animation.onfinish?.()
          },
          duration + Number(options.delay ?? 0)
        )
        return animation
      })
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const test = mount(
      menu({
        sections: [
          {
            id: 'behavior',
            label: 'Behavior',
            members: [{ path: 'BP/wolf.json', label: 'Wolf behavior' }]
          }
        ]
      })
    )
    try {
      fireEvent.click(test.view.getByRole('button', { name: 'Tab menu' }))
      flush()
      // Flush each owned entry/main/companion stage after the positioned
      // surface mounts; starting the clock before preparation is racy.
      for (let stage = 0; stage < 4; stage++) {
        await vi.runOnlyPendingTimersAsync()
        flush()
        await Promise.resolve()
      }
      const row = screen.getByRole('treeitem', { name: /Wolf behavior/ })
      const input = screen.getByRole('textbox', { name: 'Find a connected file' })
      fireEvent.click(screen.getByRole('button', { name: 'Close panel' }))
      flush()
      await vi.advanceTimersByTimeAsync(80)
      expect(test.current().open).toBe(false)
      const trigger = test.view.getByRole('button', { name: 'Tab menu' })
      trigger.focus()
      fireEvent.click(trigger)
      flush()
      await Promise.resolve()
      flush()
      expect(document.activeElement).toBe(input)
      expect(test.current().open).toBe(true)
      expect(screen.getByRole('textbox', { name: 'Find a connected file' })).toBe(input)
      await vi.advanceTimersByTimeAsync(500)
      flush()
      expect(screen.getByRole('treeitem', { name: /Wolf behavior/ })).toBe(row)
      const header = document.querySelector('[data-feature-menu-header]')!
      test.publish(null as unknown as Snapshot)
      flush()
      await Promise.resolve()
      flush()
      expect(document.querySelector('[data-feature-menu-header]')).toBe(header)
      expect(header.textContent).toContain('Wolf')
      expect(header.textContent).not.toContain('Finding files')
      expect(document.querySelector('[data-tree-key]')).toBe(row)
      expect(document.querySelector('[role="toolbar"][aria-label="Tab actions"]')).not.toBeNull()
      expect(document.querySelector('.salp-morph')?.hasAttribute('inert')).toBe(true)
      // The group panel fades out in place, so its rows stay put mid-fade.
      await vi.advanceTimersByTimeAsync(80)
      flush()
      expect(header.textContent).not.toContain('Finding files')
      expect(document.querySelector('[data-tree-key]')).toBe(row)
      await vi.advanceTimersByTimeAsync(460)
      flush()
      await Promise.resolve()
      flush()
      expect(document.querySelector('[data-feature-menu-header]')).toBeNull()
    } finally {
      test.view.unmount()
      vi.useRealTimers()
      if (descriptor) Object.defineProperty(Element.prototype, 'animate', descriptor)
      else delete (Element.prototype as Partial<Element>).animate
      if (motion === undefined) delete root.dataset.salpMotion
      else root.dataset.salpMotion = motion
    }
  })
  it('lists open members above connected files to add, with one search over both', async () => {
    const test = mount(
      menu({
        groups: [{ id: 'wolf', label: 'Wolf' }],
        selectedGroupId: 'wolf',
        sections: [
          {
            id: 'textures',
            label: 'Textures',
            members: [
              { path: 'RP/wolf.png', label: 'Wolf texture', tabId: 'wolf-texture', added: true },
              { path: 'RP/wolf_angry.png', label: 'Angry texture' }
            ]
          },
          {
            id: 'behavior',
            label: 'Behavior',
            members: [
              {
                path: 'BP/wolf.json',
                label: 'Wolf behavior',
                tabId: 'wolf',
                current: true,
                added: true
              }
            ]
          }
        ]
      })
    )
    await open(test)
    expect(row('Wolf texture')).toBeDefined()
    expect(row('Wolf behavior').querySelector('[aria-current="true"]')).toBeTruthy()
    expect(screen.getByRole('heading', { name: '2 files' })).toBeDefined()
    expect(screen.getAllByRole('treeitem')).toHaveLength(3)
    const input = screen.getByRole('textbox', { name: 'Find a connected file' })
    fireEvent.input(input, { target: { value: 'zzz' } })
    flush()
    expect(screen.getByRole('status').textContent).toContain('No matching files')
    expect(screen.queryByRole('treeitem', { name: rowName('Wolf texture') })).toBeNull()
    fireEvent.input(input, { target: { value: 'behavior' } })
    flush()
    expect(row('Wolf behavior')).toBeDefined()
    fireEvent.input(input, { target: { value: 'angry' } })
    flush()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(test.commands.feature).toHaveBeenCalledWith('selectFile', 'RP/wolf_angry.png', undefined)
    fireEvent.input(input, { target: { value: '' } })
    flush()
    fireEvent.click(row('Wolf texture'))
    expect(test.commands.feature).toHaveBeenLastCalledWith(
      'selectFile',
      'RP/wolf.png',
      'wolf-texture'
    )
    fireEvent.click(screen.getByRole('button', { name: 'Remove Wolf texture from group' }))
    expect(test.commands.feature).toHaveBeenLastCalledWith('detachFile', undefined, 'wolf-texture')
    test.view.unmount()
  })
  it('labels unavailable connected files and does not offer to open them', async () => {
    const test = mount(
      menu({
        groups: [{ id: 'wolf', label: 'Wolf' }],
        selectedGroupId: 'wolf',
        sections: [
          {
            id: 'texture',
            label: 'Texture',
            members: [{ path: 'RP/vanilla.png', label: 'Vanilla texture', unavailable: true }]
          }
        ]
      })
    )
    await open(test)
    const row = screen.getByRole('treeitem', { name: /Vanilla texture/ })
    expect(row.textContent).toContain('Not in project')
    expect(screen.queryByRole('button', { name: /Add Vanilla texture/ })).toBeNull()
    fireEvent.click(row)
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Find a connected file' }), {
      key: 'Enter'
    })
    expect(
      vi
        .mocked(test.commands.feature)
        .mock.calls.filter(([command]) => command === 'selectFile' || command === 'addFile')
    ).toEqual([])
    test.view.unmount()
  })
  it('switches to members and adds files to a regular group, focusing files already open elsewhere', async () => {
    const test = mount(
      menu({
        mode: 'add-files',
        fileItems: [
          { path: 'current.json', label: 'Current', current: true, added: true, tabId: 'current' },
          { path: 'retained.json', label: 'Retained', added: true, tabId: 'retained' },
          {
            path: 'other.json',
            label: 'Other',
            openedTabId: 'other-view',
            openedTabLabel: 'Other group'
          },
          { path: 'new.json', label: 'New' }
        ]
      })
    )
    await open(test)
    expect(row('Current')).toBeDefined()
    vi.mocked(test.commands.feature).mockClear()
    fireEvent.click(row('Retained'))
    expect(test.commands.feature).toHaveBeenCalledExactlyOnceWith(
      'selectFile',
      'retained.json',
      'retained'
    )
    vi.mocked(test.commands.feature).mockClear()
    // A row in "Add files" adds that file; it does not navigate away.
    fireEvent.click(screen.getByText('New'))
    expect(test.commands.feature).toHaveBeenCalledExactlyOnceWith('addFile', 'new.json')
    vi.mocked(test.commands.feature).mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Focus tab Other · Other group' }))
    expect(test.commands.feature).toHaveBeenCalledExactlyOnceWith(
      'focusFile',
      'other.json',
      'other-view'
    )
    test.view.unmount()
  })
  it('moves background additions into the group without closing the panel, while switching to a member closes it', async () => {
    const test = mount(
      menu({
        mode: 'add-files',
        fileItems: [
          { path: 'one.json', label: 'One' },
          { path: 'two.json', label: 'Two' }
        ]
      })
    )
    vi.mocked(test.commands.feature).mockImplementation((type, path) => {
      if (type === 'addFile')
        test.publish({
          ...test.current(),
          fileItems: test
            .current()
            .fileItems.map(item =>
              item.path === path ? { ...item, added: true, tabId: path } : { ...item }
            )
        })
      if (type === 'selectFile') test.commands.setMenuOpen(false)
    })
    await open(test)
    const input = screen.getByRole('textbox', { name: 'Find a project file' })
    fireEvent.click(screen.getByRole('button', { name: 'Add One to group' }))
    flush()
    expect(test.commands.feature).toHaveBeenCalledWith('addFile', 'one.json', undefined)
    expect(screen.getByRole('dialog')).toBeDefined()
    expect(screen.getByRole('textbox', { name: 'Find a project file' })).toBe(input)
    expect(row('One')).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: 'Add Two to group' }))
    flush()
    expect(test.commands.feature).toHaveBeenCalledWith('addFile', 'two.json', undefined)
    expect(
      vi.mocked(test.commands.feature).mock.calls.filter(([type]) => type === 'selectFile')
    ).toEqual([])
    fireEvent.click(row('Two'))
    flush()
    expect(test.commands.feature).toHaveBeenCalledWith('selectFile', 'two.json', 'two.json')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    test.view.unmount()
  })
  it('offers editor-specific background additions from a file context menu without closing the picker', async () => {
    const test = mount(
      menu({
        sections: [
          {
            id: 'model',
            label: 'Model',
            members: [
              {
                path: 'RP/fox.geo.json',
                label: 'Fox geometry',
                added: true,
                editors: [
                  { id: 'model-edit', label: 'Model Studio', icon: 'box', added: true },
                  { id: 'animation', label: 'Animation Studio', icon: 'clapperboard' }
                ]
              }
            ]
          }
        ]
      })
    )
    await open(test)
    fireEvent.contextMenu(row('Fox geometry'), { clientX: 120, clientY: 90 })
    flush()
    const added = await screen.findByRole('menuitem', { name: /Add as Model Studio/ })
    expect(added.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(added)
    expect(test.commands.feature).not.toHaveBeenCalledWith(
      'addFile',
      'RP/fox.geo.json',
      'model-edit'
    )
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add as Animation Studio' }))
    flush()
    await waitFor(() =>
      expect(test.commands.feature).toHaveBeenCalledWith('addFile', 'RP/fox.geo.json', 'animation')
    )
    expect(screen.getByRole('dialog')).toBeDefined()
    await waitFor(() =>
      expect(screen.queryByRole('menu', { name: 'Open Fox geometry with' })).toBeNull()
    )
    test.view.unmount()
  })
  it('revalidates editor choices after context-menu dismissal and supports the keyboard context-menu key', async () => {
    const initial = menu({
      mode: 'add-files',
      fileItems: [
        { path: 'fox.json', label: 'Fox', editors: [{ id: 'text', label: 'Text editor' }] }
      ]
    })
    const test = mount(initial)
    await open(test)
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Find a project file' }), {
      key: 'ArrowDown'
    })
    flush()
    const tree = screen.getByRole('tree', { name: 'Files' })
    fireEvent.keyDown(tree, { key: 'F10', shiftKey: true })
    // Browsers follow Shift+F10 with a native contextmenu event.
    fireEvent.contextMenu(tree)
    flush()
    const editor = await screen.findByRole('menuitem', { name: 'Add as Text editor' })
    fireEvent.click(editor)
    test.publish({
      ...test.current(),
      fileItems: [
        { ...initial.fileItems[0]!, editors: [{ id: 'text', label: 'Text editor', added: true }] }
      ]
    })
    flush()
    await waitFor(() =>
      expect(screen.queryByRole('menu', { name: 'Add file with editor' })).toBeNull()
    )
    expect(test.commands.feature).not.toHaveBeenCalledWith('addFile', 'fox.json', 'text')
    expect(screen.getByRole('dialog')).toBeDefined()
    test.view.unmount()
  })
  it('does not send a closing editor choice to a replaced service owner', async () => {
    const test = mount(
      menu({
        mode: 'add-files',
        fileItems: [
          { path: 'fox.json', label: 'Fox', editors: [{ id: 'text', label: 'Text editor' }] }
        ]
      })
    )
    await open(test)
    fireEvent.contextMenu(screen.getByRole('treeitem', { name: /Fox/ }), {
      clientX: 120,
      clientY: 90
    })
    flush()
    const editor = await screen.findByRole('menuitem', { name: 'Add as Text editor' })
    fireEvent.keyDown(editor, { key: 'Enter' })
    const replacement = services()
    test.replace(replacement)
    flush()
    await waitFor(() =>
      expect(screen.queryByRole('menu', { name: 'Add file with editor' })).toBeNull()
    )
    expect(test.commands.feature).not.toHaveBeenCalledWith('addFile', 'fox.json', 'text')
    expect(replacement.feature).not.toHaveBeenCalled()
    test.view.unmount()
  })
  it('keeps represented source paths distinct when one composite editor owns them all', async () => {
    const paths = ['BP/fox.json', 'RP/fox.geo.json', 'RP/fox.animation.json']
    const test = mount(
      menu({
        sections: paths.map((path, index) => ({
          id: path,
          label: path,
          members: [{ path, label: `Source ${index}`, tabId: 'model', added: true }]
        }))
      })
    )
    await open(test)
    const rows = paths.map((_, index) => row(`Source ${index}`))
    expect(rows).toHaveLength(3)
    for (let index = 0; index < paths.length; index++) {
      fireEvent.click(row(`Source ${index}`))
      expect(
        vi
          .mocked(test.commands.feature)
          .mock.calls.filter(([type]) => type === 'selectFile')
          .at(-1)
      ).toEqual(['selectFile', paths[index], 'model'])
    }
    test.publish({
      ...test.current(),
      fileIcons: { [paths[1]!]: { icon: 'box', color: '#123456' } }
    })
    flush()
    expect(paths.map((_, index) => row(`Source ${index}`))).toEqual(rows)
    test.view.unmount()
  })
  it('bounds project-file DOM and icon requests and retains keyboard focus when an icon arrives', async () => {
    const test = mount(
      menu({
        mode: 'add-files',
        fileItems: Array.from({ length: 1000 }, (_, index) => ({
          path: `BP/${index}.json`,
          label: `File ${index}`
        }))
      })
    )
    await open(test)
    expect(screen.getAllByRole('treeitem').length).toBeLessThan(40)
    expect(
      vi.mocked(test.commands.feature).mock.calls.filter(([type]) => type === 'requestFileIcon')
        .length
    ).toBeLessThan(40)
    const input = screen.getByRole('textbox', { name: 'Find a project file' })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    await settled()
    const tree = screen.getByRole('tree', { name: 'Files' })
    expect(tree.contains(document.activeElement)).toBe(true)
    fireEvent.keyDown(document.activeElement!, { key: 'End' })
    await settled()
    const last = screen.getByRole('treeitem', { name: /File 999/ })
    const scroll = tree.scrollTop
    expect(test.commands.feature).toHaveBeenCalledWith('requestFileIcon', 'BP/999.json')
    test.publish({
      ...test.current(),
      fileIcons: { 'BP/999.json': { icon: 'i-lucide-braces', color: '#123456' } }
    })
    flush()
    expect(screen.getByRole('treeitem', { name: /File 999/ })).toBe(last)
    expect(document.activeElement).toBe(last)
    expect(tree.scrollTop).toBe(scroll)
    expect(last.querySelector<HTMLElement>('[data-icon]')?.style.color).toBe('rgb(18, 52, 86)')
    fireEvent.keyDown(last, { key: 'Enter' })
    expect(test.commands.feature).toHaveBeenCalledWith('addFile', 'BP/999.json')
    test.view.unmount()
  })
})

it('virtualizes and scrolls large group member lists while keeping the build hint in the footer', async () => {
  const members = Array.from({ length: 1000 }, (_, index) => ({
    path: `BP/files/${index}.json`,
    label: `File ${index}`,
    tabId: `tab-${index}`,
    added: true
  }))
  const test = mount(
    menu({
      status: 'Build to include more files',
      sections: [{ id: 'files', label: 'Files', members }]
    })
  )
  await open(test)
  const tree = screen.getByRole('tree', { name: 'Files' })
  expect(tree.className).toContain('overflow-y-auto')
  expect(tree.querySelectorAll('[role="treeitem"]').length).toBeLessThan(30)
  const footer = screen.getByRole('status')
  expect(footer.textContent).toContain('Build to include more files')
  expect(footer.closest('footer')).toBeTruthy()
  expect(tree.contains(footer)).toBe(false)
  fireEvent.scroll(tree, { target: { scrollTop: 48 * 990 } })
  flush()
  expect(screen.getByText('File 999')).toBeTruthy()
  expect(tree.querySelectorAll('[role="treeitem"]').length).toBeLessThan(30)
  fireEvent.click(row('File 999'))
  expect(test.commands.feature).toHaveBeenCalledWith('selectFile', 'BP/files/999.json', 'tab-999')
  test.view.unmount()
})
