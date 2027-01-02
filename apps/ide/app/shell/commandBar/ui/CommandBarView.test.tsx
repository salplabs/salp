import { render } from '@solidjs/web'
import { createSignal, flush } from 'solid-js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CommandBarView } from './CommandBarView'
import { commandBarScope } from '../commandBarText'
import type { CommandBar } from '../commandBar'
import type { CommandBarPaletteItem } from '../commandBarItems'
import { testModel } from '../../../../test/testState'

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

const initial = {
  open: true,
  mode: 'quickOpen' as 'quickOpen' | 'commands',
  query: '',
  scope: 'files' as ReturnType<CommandBar['scope']>,
  loading: false,
  error: null as string | null,
  hasProject: true,
  items: [] as readonly CommandBarPaletteItem[],
  fileSource: 'project' as ReturnType<CommandBar['fileSource']>,
  featureTypes: [] as ReturnType<CommandBar['featureTypes']>
}
type Fields = typeof initial & Partial<Pick<CommandBar, 'fileIcon'>>

function fixture({ fileIcon = () => ({ icon: 'file' }), ...overrides }: Partial<Fields> = {}) {
  let current = { ...initial, ...overrides }
  let publish!: (next: typeof current) => void
  const actions = {
    fileIcon,
    show: vi.fn(),
    close: vi.fn(() => publish({ ...current, open: false })),
    select: vi.fn(),
    afterClose: vi.fn(),
    setFileSource: vi.fn(),
    setFeatureType: vi.fn(),
    setQuery: vi.fn((query: string) =>
      publish({ ...current, query, scope: commandBarScope(current.mode, query) })
    )
  }
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(() => {
    const [state, setState] = createSignal(current)
    publish = next => {
      current = next
      setState(next)
    }
    return <CommandBarView bar={testModel<CommandBar>(state, actions)} />
  }, root)
  disposers.push(dispose)
  flush()
  const input = () => document.querySelector<HTMLInputElement>('[role="combobox"]')!
  const active = () => document.getElementById(input().getAttribute('aria-activedescendant') ?? '')
  return {
    actions,
    publish,
    get state() {
      return current
    },
    input,
    active
  }
}

describe('native Solid command bar', () => {
  it('asks only for the icons of rows that exist, and keeps the highlight when icons change', async () => {
    const items = Array.from({ length: 1000 }, (_, index) => ({
      id: `file:${index}`,
      label: `File ${index}`,
      filePath: `BP/entities/${index}.json`,
      icon: 'i-lucide-file',
      kbds: [],
      disabled: false
    }))
    const [color, setColor] = createSignal('#00aa00')
    const asked = new Set<string>()
    const test = fixture({
      items,
      fileIcon: path => {
        asked.add(path)
        return { icon: 'i-mdi-code-json', color: color() }
      }
    })
    await settled()
    expect(asked.size).toBeGreaterThan(0)
    expect(asked.size).toBeLessThanOrEqual(14)
    expect(document.querySelectorAll('[role="option"]').length).toBeLessThanOrEqual(14)
    const icon = document.querySelector<HTMLElement>('[data-icon="mdi-code-json"]')!
    expect(icon.style.color).toBe('rgb(0, 170, 0)')
    expect(icon.querySelector('svg path')).not.toBeNull()
    test.input().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
    await settled()
    expect(test.active()?.textContent).toContain('File 999')
    const viewport = document.querySelector<HTMLElement>('[role="listbox"]')!
    const scrollTop = viewport.scrollTop
    expect(scrollTop).toBeGreaterThan(0)
    setColor('#00bb00')
    await settled()
    expect(icon.style.color).toBe('rgb(0, 187, 0)')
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
    expect(test.actions.setQuery).toHaveBeenCalledWith('>fox')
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
    expect(test.actions.select).toHaveBeenCalledWith('ranked-first')
    expect(test.actions.close).toHaveBeenCalled()
    await vi.waitFor(() => expect(test.actions.afterClose).toHaveBeenCalled())
    // The field stays in the title bar as the collapsed pill.
    expect(test.input().getAttribute('aria-expanded')).toBe('false')
    expect(test.actions.afterClose.mock.invocationCallOrder[0]).toBeGreaterThan(
      test.actions.select.mock.invocationCallOrder[0]!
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
  expect(test.actions.setFeatureType).toHaveBeenCalledWith('item', true)
  items[0]!.click()
  flush()
  expect(test.actions.setFeatureType).toHaveBeenCalledWith(null, false)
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
  expect(test.actions.setFileSource).toHaveBeenCalledWith('vanilla')
  expect(
    buttons.find(button => button.textContent?.includes('Project'))!.getAttribute('aria-pressed')
  ).toBe('true')
})

it('keeps the project symbol search visible while folding and replaces it on reopen', async () => {
  const test = fixture({ query: '#', scope: 'workspaceSymbols', loading: true })
  await settled()
  const panel = document.querySelector('[data-morph-panel]')!
  const before = panel.textContent
  expect(before).toContain('Loading results')
  test.publish({ ...initial, open: false })
  flush()
  expect(panel.textContent).toBe(before)
  expect(test.input().value).toBe('#')
  test.publish(initial)
  await settled()
  expect(panel.textContent).toContain('Vanilla')
  expect(test.input().value).toBe('')
})
