import { render } from '@solidjs/web'
import { createSignal, flush } from 'solid-js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SolidCommandBar } from './SolidCommandBar'
import { commandBarScope } from '../app/components/commandBarText'
import {
  initialWorkbenchSnapshot,
  type WorkbenchCommandBarSnapshot,
  type WorkbenchCommands,
  type WorkbenchHost
} from './runtime/host'

const disposers: Array<() => void> = []
/** ui-sdk links the command list a microtask after it mounts or changes. */
async function settled() {
  flush()
  await Promise.resolve()
  flush()
}
beforeEach(() => {
  // The first observation reports the size, as browsers do before painting.
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private report: () => void) {}
      observe() {
        this.report()
      }
      unobserve() {}
      disconnect() {}
    }
  )
  // jsdom has no layout; the title bar pill renders once its anchor has a measured width.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 100,
    y: 5,
    top: 5,
    left: 100,
    right: 516,
    bottom: 35,
    width: 416,
    height: 30,
    toJSON() {}
  })
})
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.replaceChildren()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function fixture(overrides: Partial<WorkbenchCommandBarSnapshot> = {}) {
  let current: WorkbenchCommandBarSnapshot = {
    open: true,
    mode: 'quickOpen',
    query: '',
    scope: 'files',
    loading: false,
    hasProject: true,
    items: [],
    fileIcons: {},
    ...overrides
  }
  let publish!: (next: WorkbenchCommandBarSnapshot) => void
  const calls: Array<[string, ...unknown[]]> = []
  const host: WorkbenchHost = {
    getSnapshot: () => ({ ...initialWorkbenchSnapshot(), commandBar: current }),
    subscribe: () => () => {},
    commands: new Proxy({} as WorkbenchCommands, {
      get:
        (_, name: string) =>
        (...args: unknown[]) => {
          calls.push([name, ...args])
          if (name === 'setCommandQuery')
            publish({
              ...current,
              query: args[0] as string,
              scope: commandBarScope(current.mode, args[0] as string)
            })
          if (name === 'setCommandOpen') publish({ ...current, open: args[0] as boolean })
        }
    })
  }
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(() => {
    const [state, setState] = createSignal(current)
    publish = next => {
      current = next
      setState(next)
    }
    return <SolidCommandBar host={host} state={state()} />
  }, root)
  disposers.push(dispose)
  flush()
  const input = () => document.querySelector<HTMLInputElement>('[role="combobox"]')!
  const active = () => document.getElementById(input().getAttribute('aria-activedescendant') ?? '')
  return {
    calls,
    publish,
    get state() {
      return current
    },
    input,
    active
  }
}

describe('native Solid command bar', () => {
  it('requests file appearances only for virtual rows and preserves selection through icon updates', async () => {
    const items = Array.from({ length: 1000 }, (_, index) => ({
      id: `file:${index}`,
      label: `File ${index}`,
      filePath: `BP/entities/${index}.json`,
      icon: 'i-lucide-file',
      kbds: [],
      disabled: false
    }))
    const test = fixture({ items })
    await settled()
    const requested = new Set(
      test.calls.filter(([name]) => name === 'requestCommandFileIcon').map(([, path]) => path)
    )
    expect(requested.size).toBeGreaterThan(0)
    expect(requested.size).toBeLessThanOrEqual(14)
    expect(document.querySelectorAll('[role="option"]').length).toBeLessThanOrEqual(14)
    test.input().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    await settled()
    expect(test.active()?.textContent).toContain('File 1')
    test.publish({
      ...test.state,
      fileIcons: { 'BP/entities/0.json': { icon: 'i-mdi-code-json', color: '#00aa00' } }
    })
    await settled()
    expect(test.active()?.textContent).toContain('File 1')
    const icon = document.querySelector<HTMLElement>('[data-icon="mdi-code-json"]')!
    expect(icon.style.color).toBe('rgb(0, 170, 0)')
    expect(icon.querySelector('svg path')).not.toBeNull()
    test.input().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
    await settled()
    test.input().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
    await settled()
    expect(test.active()?.textContent).toContain('File 999')
    const viewport = document.querySelector<HTMLElement>('[role="listbox"]')!
    const scrollTop = viewport.scrollTop
    expect(scrollTop).toBeGreaterThan(0)
    test.publish({
      ...test.state,
      fileIcons: { 'BP/entities/999.json': { icon: 'i-mdi-code-json', color: '#00bb00' } }
    })
    await settled()
    expect(test.active()?.textContent).toContain('File 999')
    expect(viewport.scrollTop).toBe(scrollTop)
  })

  it('replaces scope prefixes and returns focus to the actual input', async () => {
    const test = fixture({ query: '  @ fox', scope: 'symbols' })
    await vi.waitFor(() => expect(document.activeElement).toBe(test.input()))
    const button = [...document.querySelectorAll<HTMLButtonElement>('button')].find(button =>
      button.textContent?.includes('Commands')
    )!
    button.focus()
    button.click()
    flush()
    expect(test.calls).toContainEqual(['setCommandQuery', '>fox'])
    expect(test.input().value).toBe('>fox')
    await vi.waitFor(() => expect(document.activeElement).toBe(test.input()))
    expect(test.input().getAttribute('placeholder')).toBe('Type a command…')
  })

  it('delegates the selected ranked command and releases focus before after-close dispatch', async () => {
    const test = fixture({
      mode: 'commands',
      scope: 'commands',
      items: [
        { id: 'disabled', label: 'Unavailable', icon: 'settings', kbds: [], disabled: true },
        {
          id: 'ranked-first',
          label: 'Save project',
          prefix: 'File:',
          icon: 'save',
          kbds: ['⌘', 'S'],
          disabled: false
        }
      ]
    })
    await settled()
    expect(test.active()?.textContent).toContain('Save project')
    test.input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await settled()
    expect(test.calls).toContainEqual(['selectCommandItem', 'ranked-first'])
    expect(test.calls).toContainEqual(['setCommandOpen', false])
    await vi.waitFor(() => expect(test.calls).toContainEqual(['commandBarAfterClose']))
    // The field stays in the title bar as the collapsed pill.
    expect(test.input().getAttribute('aria-expanded')).toBe('false')
    expect(test.calls.findIndex(([name]) => name === 'commandBarAfterClose')).toBeGreaterThan(
      test.calls.findIndex(([name]) => name === 'selectCommandItem')
    )
  })
})

it('shows feature discovery progress until loading finishes', () => {
  const test = fixture({ query: '.', scope: 'features', loading: true })
  expect(document.querySelector('.salp-command-loading[role="status"]')?.textContent).toContain(
    'Discovering features'
  )
  expect(document.body.textContent).not.toContain('No features match')
  test.publish({ ...test.state, loading: false })
  flush()
  expect(document.querySelector('.salp-command-loading[role="status"]')).toBeNull()
  expect(document.body.textContent).toContain('No features match')
})

it('places feature type toggles below the input and sends filter changes without closing', () => {
  const test = fixture({
    scope: 'features',
    query: '.',
    featureTypes: [
      { kind: 'entity', label: 'Entities', icon: 'i-mdi-minecraft', selected: true },
      { kind: 'item', label: 'Items', icon: 'i-mdi-sword', selected: false }
    ]
  })
  const filters = document.querySelector('.salp-command-filters')!
  expect(filters).toBeTruthy()
  expect(
    filters.compareDocumentPosition(test.input()) & Node.DOCUMENT_POSITION_PRECEDING
  ).toBeTruthy()
  const items = Array.from(filters.querySelectorAll('button'))
  expect(items.map(item => item.getAttribute('aria-pressed'))).toEqual(['false', 'true', 'false'])
  items[2]!.click()
  flush()
  expect(test.calls).toContainEqual(['setCommandFeatureType', 'item', true])
  items[0]!.click()
  flush()
  expect(test.calls).toContainEqual(['setCommandFeatureType', null, false])
  expect(test.state.open).toBe(true)
  test.publish({ ...test.state, scope: 'files', query: '' })
  flush()
  expect(document.querySelector('.salp-command-filters')?.textContent).toContain('Vanilla')
})

it('offers project and vanilla file categories in Quick Open', () => {
  const test = fixture({ scope: 'files', fileSource: 'project' })
  const buttons = [...document.querySelectorAll<HTMLButtonElement>('.salp-command-filters button')]
  buttons.find(button => button.textContent?.includes('Vanilla'))!.click()
  flush()
  expect(test.calls).toContainEqual(['setCommandFileSource', 'vanilla'])
  expect(
    buttons.find(button => button.textContent?.includes('Project'))!.getAttribute('aria-pressed')
  ).toBe('true')
})
