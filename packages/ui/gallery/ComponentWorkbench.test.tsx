import { render } from '@solidjs/web'
import { flush } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { settled } from '../test/settled'
import { WorkbenchMenuExample } from './workbench/MenuExample'
import { WorkbenchTreeExample } from './workbench/TreeExample'

const disposers: Array<() => void> = []
afterEach(() => {
  disposers.splice(0).forEach(dispose => dispose())
  document.body.replaceChildren()
})
function fixture() {
  const root = document.createElement('div')
  document.body.append(root)
  disposers.push(render(() => <WorkbenchTreeExample />, root))
  flush()
  const tree = root.querySelector<HTMLElement>('[role="tree"]')!
  const row = (key: string) => tree.querySelector<HTMLElement>(`[data-tree-key="${key}"]`)
  // ui-sdk moves focus between rows; keys go to the focused one.
  const active = () => (tree.contains(document.activeElement) ? document.activeElement : null)
  const key = async (value: string, options: KeyboardEventInit = {}) => {
    ;(document.activeElement ?? tree).dispatchEvent(
      new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true, ...options })
    )
    await settled()
  }
  const status = () => root.querySelector('[data-tree-example-status]')!.textContent
  return { root, tree, row, active, key, status }
}

describe('the reusable tree workbench example', () => {
  it('uses shared section toggles without remounting the tree or changing its selection', () => {
    const view = fixture()
    const files = view.root.querySelector<HTMLDivElement>('[data-tree-example-files]')!
    const details = view.root.querySelector<HTMLDivElement>('[data-tree-example-details]')!
    const filesToggle = view.root.querySelector<HTMLButtonElement>(`[aria-controls="${files.id}"]`)!
    const detailsToggle = view.root.querySelector<HTMLButtonElement>(
      `[aria-controls="${details.id}"]`
    )!
    expect(detailsToggle.getAttribute('aria-expanded')).toBe('false')
    expect(details.hidden).toBe(true)
    filesToggle.click()
    flush()
    expect(files.hidden).toBe(true)
    expect(filesToggle.getAttribute('aria-expanded')).toBe('false')
    expect(view.tree.isConnected).toBe(true)
    filesToggle.click()
    detailsToggle.click()
    flush()
    expect(files.hidden).toBe(false)
    expect(details.hidden).toBe(false)
    expect(details.textContent).toContain('firefly.json')
    expect(view.root.querySelector('[role="tree"]')).toBe(view.tree)
    expect(view.row('firefly')?.getAttribute('aria-selected')).toBe('true')
  })

  it('runs shared section-menu commands by keyboard without toggling the header or replacing the tree', async () => {
    const view = fixture()
    const files = view.root.querySelector<HTMLDivElement>('[data-tree-example-files]')!
    const filesToggle = view.root.querySelector<HTMLButtonElement>(`[aria-controls="${files.id}"]`)!
    const trigger = view.root.querySelector<HTMLButtonElement>(
      '[aria-label="File section actions"]'
    )!
    const menuItem = (label: string) =>
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        item => item.getAttribute('aria-label') === label
      )
    const open = () => {
      trigger.focus()
      trigger.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
      )
      trigger.dispatchEvent(
        new KeyboardEvent('keyup', { key: 'ArrowDown', bubbles: true, cancelable: true })
      )
      flush()
    }
    // A press on the item: ui-sdk's keys act on the highlighted item, not the event target.
    const select = (item: HTMLElement) => {
      item.click()
      flush()
    }
    open()
    await vi.waitFor(() => expect(menuItem('Collapse folders')).toBeDefined())
    const unavailable = menuItem('Unavailable action')!
    expect(unavailable.getAttribute('aria-disabled')).toBe('true')
    select(unavailable)
    expect(view.status()).toBe('Select a file, expand a folder, or inspect a row.')
    select(menuItem('Collapse folders')!)
    await vi.waitFor(() => expect(view.status()).toBe('Collapsed all example folders.'))
    expect(view.row('firefly')).toBeNull()
    expect(view.row('behavior')?.getAttribute('aria-expanded')).toBe('false')
    expect(filesToggle.getAttribute('aria-expanded')).toBe('true')
    expect(files.hidden).toBe(false)
    expect(view.root.querySelector('[role="tree"]')).toBe(view.tree)
    await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).toBeNull())
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger))
    open()
    await vi.waitFor(() => expect(menuItem('Reset tree example')).toBeDefined())
    select(menuItem('Reset tree example')!)
    await vi.waitFor(() => expect(view.status()).toBe('Restored the example tree.'))
    expect(view.row('firefly')?.getAttribute('aria-selected')).toBe('true')
  })

  it('expands and enters nested branches with the keyboard while retaining unaffected rows', async () => {
    const view = fixture()
    const behavior = view.row('behavior')!
    expect(view.row('firefly')?.getAttribute('aria-selected')).toBe('true')
    expect(view.root.querySelector('[data-tree-selection]')?.textContent).toBe('firefly.json')
    view.tree.focus()
    await settled()
    await view.key('Home')
    expect(view.active()).toBe(behavior)
    await view.key('ArrowRight')
    expect(view.active()?.getAttribute('data-tree-key')).toBe('entities')
    await view.key('ArrowRight')
    expect(view.active()?.getAttribute('data-tree-key')).toBe('firefly')
    await view.key('Enter')
    expect(view.status()).toBe('Opened firefly.json.')
    await view.key('ArrowLeft')
    expect(view.active()?.getAttribute('data-tree-key')).toBe('entities')
    await view.key('ArrowLeft')
    expect(view.row('firefly')).toBeNull()
    expect(view.row('entities')?.getAttribute('aria-expanded')).toBe('false')
    await view.key('ArrowRight')
    expect(view.row('firefly')).not.toBeNull()
    expect(view.row('entities')?.getAttribute('aria-expanded')).toBe('true')
    expect(view.row('behavior')).toBe(behavior)
    expect(view.tree.contains(document.activeElement)).toBe(true)
  })

  it('skips disabled examples during navigation and supports ranges without selecting them', async () => {
    const view = fixture()
    view.tree.focus()
    await settled()
    await view.key('Home')
    await view.key('ArrowLeft')
    expect(view.row('behavior')?.getAttribute('aria-expanded')).toBe('false')
    await view.key('ArrowDown')
    expect(view.active()?.getAttribute('data-tree-key')).toBe('resources')
    expect(view.row('generated')?.getAttribute('aria-disabled')).toBe('true')
    await view.key('ArrowDown', { shiftKey: true })
    expect(view.active()?.getAttribute('data-tree-key')).toBe('manifest')
    expect(view.row('resources')?.getAttribute('aria-selected')).toBe('true')
    expect(view.row('manifest')?.getAttribute('aria-selected')).toBe('true')
    expect(view.row('generated')?.getAttribute('aria-selected')).not.toBe('true')
    await view.key('Enter')
    expect(view.status()).toBe('Opened manifest.json.')
    await view.key('ArrowUp')
    expect(view.active()?.getAttribute('data-tree-key')).toBe('resources')
  })

  it('keeps row actions native without changing another row selection or focus identity', async () => {
    const view = fixture()
    const fox = view.row('fox')!
    fox.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true, cancelable: true }))
    flush()
    expect(fox.hasAttribute('data-focused')).toBe(true)
    const inspect = view
      .row('firefly')!
      .querySelector<HTMLButtonElement>('[aria-label="Inspect firefly.json"]')!
    inspect.focus()
    inspect.click()
    flush()
    expect(view.status()).toBe('Inspected firefly.json.')
    expect(view.row('fox')).toBe(fox)
    expect(fox.hasAttribute('data-focused')).toBe(true)
    expect(fox.getAttribute('aria-selected')).toBe('true')
    expect(view.root.querySelector('[data-tree-selection]')?.textContent).toBe('fox.json')
    expect(document.activeElement).toBe(inspect)
    expect(view.root.querySelector('[aria-label="Modified"]')).not.toBeNull()
    expect(view.root.querySelector('[aria-label="2 warnings"]')).not.toBeNull()
  })
})

describe('the connected gallery menus', () => {
  it('switches custom button triggers by hover after opening and keeps closed hover inert', async () => {
    const root = document.createElement('div')
    document.body.append(root)
    const selected = vi.fn()
    disposers.push(
      render(
        () => (
          <WorkbenchMenuExample
            groups={[[{ id: 'open', label: 'Open folder' }]]}
            onSelect={selected}
          />
        ),
        root
      )
    )
    flush()
    const hover = (element: HTMLElement) => {
      for (const type of ['pointerenter', 'pointermove'])
        element.dispatchEvent(
          new PointerEvent(type, { bubbles: type !== 'pointerenter', pointerType: 'mouse' })
        )
    }
    const group = root.querySelector('[role="menubar"]')!
    const file = group.querySelector<HTMLButtonElement>('[role="menuitem"]')!
    const edit = group.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')[1]!
    hover(edit)
    flush()
    expect(document.querySelector('[role="menu"]')).toBeNull()
    file.focus()
    file.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
    )
    flush()
    await vi.waitFor(() =>
      expect(document.querySelector('[role="menuitem"][aria-label="Open folder"]')).not.toBeNull()
    )
    hover(edit)
    flush()
    await vi.waitFor(() =>
      expect(document.querySelector('[role="menuitem"][aria-label="Undo"]')).not.toBeNull()
    )
    await vi.waitFor(() =>
      expect(document.querySelector('[role="menuitem"][aria-label="Open folder"]')).toBeNull()
    )
    expect(group.querySelectorAll('[role="menuitem"]')[0]).toBe(file)
    expect(group.querySelectorAll('[role="menuitem"]')[1]).toBe(edit)
    const undo = document.querySelector<HTMLElement>('[role="menuitem"][aria-label="Undo"]')!
    // A pointer-opened menu highlights nothing; press the item itself.
    undo.click()
    flush()
    await vi.waitFor(() => expect(selected).toHaveBeenCalledWith('undo'))
    await vi.waitFor(() => expect(document.activeElement).toBe(edit))
    hover(file)
    flush()
    expect(document.querySelector('[role="menu"]')).toBeNull()
  })
})
