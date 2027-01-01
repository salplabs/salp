import { testModel, testState } from '../../../../test/testState'
import { fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { entityBase as base } from '../../../../test/featureFixtures'
import { flush } from 'solid-js'
import { createFeaturePinStore, PIN_LIMIT } from '../featurePins'
import { whenSettled } from '~/shared/settled'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  FeatureBase,
  FeatureBaseRef,
  FeatureCreateRequest,
  FeatureInspection,
  FeaturePlan,
  FeaturePlanResult
} from '~/project/featurePlanning'
import type { EditorPaneHandle } from '~/workbench/editor/editorRegistry'
import type { FeatureStudioModel } from '../featureStudio'
import { FeatureStudioEditor } from './FeatureStudioEditor'

const kinds = [
  { id: 'entity', label: 'Entity', icon: 'i-mdi-minecraft', packType: 'behaviorPack' },
  { id: 'item', label: 'Item', icon: 'i-lucide-sword', packType: 'behaviorPack' }
]
const pig = base('Pig')
const cow = base('Cow')
const villager = base('Villager', {
  path: 'behavior_pack/entities/villager_v2.json',
  identifier: 'minecraft:villager_v2',
  variants: [
    { path: 'behavior_pack/entities/villager_v2.json', identifier: 'minecraft:villager_v2' },
    { path: 'behavior_pack/entities/villager.json', identifier: 'minecraft:villager' }
  ]
})
const setting = (
  id: string,
  label: string,
  group: string,
  occurrences: Array<[scope: string, scopeLabel: string, value: number]>,
  extra: Record<string, unknown> = {}
) => ({
  key: id,
  definition: {
    id,
    label,
    group,
    type: 'number' as const,
    component: `minecraft:${id}`,
    paths: ['/value'],
    ...extra
  },
  occurrences: occurrences.map(([scope, scopeLabel, value]) => ({
    key: `${id}@${scope}`,
    scope,
    scopeLabel,
    member: pig.path,
    pointer: '/x',
    value
  })),
  addable: occurrences.length ? [] : [{ key: id, scope: 'components', scopeLabel: 'Components' }]
})
const texture = 'resource_pack/textures/entity/pig/pig.png'
const inspection: FeatureInspection = {
  base: pig,
  named: true,
  files: [
    {
      path: pig.path,
      openPath: '__vanilla__/stable/1.21.50/r/behavior_pack/entities/pig.json',
      kind: 'entity',
      role: 'copied',
      owned: true,
      choosable: false
    },
    {
      path: texture,
      openPath: `__vanilla__/stable/1.21.50/r/${texture}`,
      kind: 'texture',
      role: 'linked',
      owned: false,
      choosable: true
    }
  ],
  settings: [
    setting('health', 'Health', 'Combat', [['components', 'Components', 10]]),
    setting('movement', 'Movement speed', 'Movement', [
      ['components', 'Components', 0.25],
      ['minecraft:pig_baby', 'minecraft:pig_baby', 0.35]
    ]),
    setting('jumpPower', 'Jump power', 'Movement', [], {
      component: 'minecraft:jump.static',
      paths: ['/jump_power'],
      template: { jump_power: 0.42 }
    })
  ],
  suggested: { identifier: 'demo:pig', name: 'Pig Copy' }
}
const planOf = (
  request: FeatureCreateRequest,
  operations: FeaturePlan['operations'] = [],
  conflicts: string[] = []
): FeaturePlanResult => ({
  ok: true,
  plan: {
    request,
    inspection,
    identifier: request.identifier,
    displayName: request.name ?? '',
    primaryPath: 'BP/entities/pig.json',
    operations,
    conflicts,
    unsaved: [],
    isCurrent: () => true,
    commit: vi.fn()
  }
})
const lastRequest = (commands: Pick<FeatureStudioModel, 'plan'>) =>
  vi.mocked(commands.plan).mock.calls.at(-1)![0]

/** Pins as each project's `salp/feature-pins.json` would hold them. */
type PinFiles = Map<string, FeatureBaseRef[]>
const refOf = ({ kind, source, path }: FeatureBase): FeatureBaseRef => ({ kind, source, path })

const values = {
  ownerKey: 'project' as string | null,
  activation: undefined as number | undefined,
  kinds,
  busy: false,
  namespace: 'demo',
  revision: 1 as number,
  thumbnails: 1 as number | string,
  vanilla: {
    status: {
      kind: 'installed',
      version: { edition: 'stable', version: '1.21.60', revision: 'r' }
    },
    install: { kind: 'idle' }
  } as object
}

function harness(snapshot: Partial<typeof values> = {}, pinFiles: PinFiles = new Map()) {
  const live = testState({
    ...values,
    ...snapshot
  })
  const openListeners = new Set<(request: { kind: string | null }) => void>()
  let handle: EditorPaneHandle | null = null
  const commands = {
    onOpen: vi.fn(listener => {
      openListeners.add(listener)
      return () => openListeners.delete(listener)
    }),
    openFile: vi.fn(),
    listBases: vi.fn(async (kind: string, source) =>
      source === 'vanilla' && kind === 'entity' ? [pig, cow, villager] : []
    ),
    inspect: vi.fn<FeatureStudioModel['inspect']>(async ref => ({
      ...inspection,
      base: [pig, cow, villager].find(entry => entry.variants.some(v => v.path === ref.path)) ?? pig
    })),
    plan: vi.fn(async (request: FeatureCreateRequest) => planOf(request)),
    create: vi.fn<FeatureStudioModel['create']>(async () => ({
      identifier: 'demo:pig',
      displayName: 'Pig Copy',
      primaryPath: 'BP/entities/pig.json',
      files: ['BP/entities/pig.json', 'RP/texts/en_US.lang'],
      nextSteps: [
        { label: 'Summon it', command: '/summon demo:pig' },
        { label: 'Open pig.json', path: 'BP/entities/pig.json' }
      ]
    })),
    copyText: vi.fn(async () => {}),
    readPins: vi.fn(async (owner: string) => [...(pinFiles.get(owner) ?? [])]),
    updatePins: vi.fn(
      async (owner: string, change: (pins: FeatureBaseRef[]) => FeatureBaseRef[] | null) => {
        const current = [...(pinFiles.get(owner) ?? [])]
        const next = change(current)
        if (next) pinFiles.set(owner, next)
        return next ?? current
      }
    ),
    thumbnail: async () => null,
    resources: async () => [],
    preview: () => null,
    vanillaPacks: {
      state: () => live.state.vanilla,
      canDownload: () => true,
      request: vi.fn(),
      refresh: vi.fn()
    }
  }
  const model = {
    studio: testModel<FeatureStudioModel>(() => live.state, commands),
    connect(next: EditorPaneHandle) {
      handle = next
      return () => {
        handle = null
      }
    }
  }
  return {
    model,
    commands,
    handle: () => handle,
    setState(patch: Partial<typeof values>) {
      live.update(patch)
    },
    open(kind: string | null) {
      for (const listener of openListeners) listener({ kind })
    }
  }
}

let unmount: (() => void) | null = null
afterEach(() => {
  unmount?.()
  unmount = null
  try {
    localStorage.clear()
  } catch {
    // jsdom storage only.
  }
})

async function mount(test: ReturnType<typeof harness>) {
  const view = render(() => <FeatureStudioEditor model={test.model} />)
  unmount = view.unmount
  const root = await screen
    .findByRole('navigation', { name: 'Feature kinds' })
    .then(nav => nav.closest<HTMLElement>('[data-feature-studio]')!)
  return root
}

async function configure(root: HTMLElement, name = /Pig/) {
  const all = await within(root).findByRole('listbox', { name: 'All entities' })
  fireEvent.click(within(all).getByRole('option', { name }))
  flush()
  await within(root).findByRole('textbox', { name: 'Identifier' })
  // The first plan settles at once.
  await waitFor(() => expect(within(root).queryByText('Preparing files…')).toBeNull())
}

describe('Browse', () => {
  it('lists every base by display name and identifier', async () => {
    const root = await mount(harness())
    const all = await within(root).findByRole('listbox', { name: 'All entities' })
    const options = within(all).getAllByRole('option')
    expect(options.map(option => option.textContent)).toEqual([
      expect.stringContaining('Pig'),
      expect.stringContaining('Cow'),
      expect.stringContaining('Villager')
    ])
    expect(options[0]!.textContent).toContain('minecraft:pig')
    // Variants are one card with a count.
    expect(options[2]!.textContent).toContain('2 versions')
    expect(within(root).queryByRole('region', { name: 'Pinned' })).toBeNull()
    // Typing starts in search.
    expect(document.activeElement).toBe(
      within(root).getByRole('textbox', { name: 'Search features' })
    )
  })

  it('moves focus with arrow keys and selects the focused card on click', async () => {
    const test = harness()
    const root = await mount(test)
    const all = await within(root).findByRole('listbox', { name: 'All entities' })
    const [first, second] = within(all).getAllByRole('option')
    expect(first!.getAttribute('tabindex')).toBe('0')
    expect(second!.getAttribute('tabindex')).toBe('-1')
    first!.focus()
    fireEvent.keyDown(first!, { key: 'ArrowRight' })
    flush()
    expect(document.activeElement).toBe(second)
    expect(second!.getAttribute('tabindex')).toBe('0')
    fireEvent.keyDown(second!, { key: 'End' })
    flush()
    expect(document.activeElement?.textContent).toContain('Villager')
    fireEvent.keyDown(document.activeElement!, { key: 'Home' })
    flush()
    expect(document.activeElement).toBe(first)
    fireEvent.click(document.activeElement!)
    flush()
    const name = await within(root).findByRole('textbox', { name: 'Name' })
    await waitFor(() => expect(document.activeElement).toBe(name))
    // Back returns focus to the card it came from.
    fireEvent.click(within(root).getByRole('button', { name: 'Back to browsing' }))
    flush()
    const again = await within(root).findByRole('listbox', { name: 'All entities' })
    await waitFor(() =>
      expect(document.activeElement).toBe(within(again).getAllByRole('option')[0])
    )
  })

  it('searches every kind once per kind, then narrows to one', async () => {
    const test = harness()
    const blazeRod: FeatureBase = {
      ...base('Blaze Rod'),
      kind: 'item',
      path: 'behavior_pack/items/blaze_rod.json',
      identifier: 'minecraft:blaze_rod',
      variants: [{ path: 'behavior_pack/items/blaze_rod.json', identifier: 'minecraft:blaze_rod' }]
    }
    vi.mocked(test.commands.listBases).mockImplementation(async (kind, source) =>
      source !== 'vanilla' ? [] : kind === 'entity' ? [pig, cow, base('Blaze')] : [blazeRod]
    )
    const root = await mount(test)
    await within(root).findByRole('listbox', { name: 'All entities' })
    const search = within(root).getByRole('textbox', { name: 'Search features' })
    for (const text of ['b', 'bl', 'bla', 'blaze']) {
      fireEvent.input(search, { target: { value: text } })
      flush()
    }
    expect(await within(root).findByRole('region', { name: 'Entities' })).toBeTruthy()
    expect(within(root).getByRole('region', { name: 'Items' })).toBeTruthy()
    expect(within(root).getAllByRole('option', { name: /Blaze/ })).toHaveLength(2)
    // Each kind and source was listed once, not per keystroke.
    expect(
      vi.mocked(test.commands.listBases).mock.calls.filter(([kind]) => kind === 'item')
    ).toHaveLength(2)
    fireEvent.click(within(root).getByRole('button', { name: 'Entities' }))
    flush()
    const narrowed = await within(root).findByRole('listbox', { name: 'All entities' })
    expect(
      within(narrowed)
        .getAllByRole('option')
        .map(option => option.textContent)
    ).toEqual([expect.stringContaining('Blaze')])
  })

  it('lists project features and offers the vanilla packs when they are missing', async () => {
    const test = harness({
      vanilla: { status: { kind: 'missing' }, install: { kind: 'idle' } }
    })
    const root = await mount(test)
    expect(await within(root).findByText('No vanilla packs downloaded yet')).toBeTruthy()
    expect(test.commands.listBases).toHaveBeenCalledWith('entity', 'project', expect.anything())
    expect(test.commands.listBases).not.toHaveBeenCalledWith(
      expect.anything(),
      'vanilla',
      expect.anything()
    )
    fireEvent.click(within(root).getByRole('button', { name: 'Download…' }))
    expect(test.commands.vanillaPacks.request).toHaveBeenCalled()
    fireEvent.click(within(root).getByRole('radio', { name: /Project/ }))
    flush()
    expect(await within(root).findByText('This project has no entities yet')).toBeTruthy()
  })

  it('opens on the kind a request names', async () => {
    const test = harness()
    const root = await mount(test)
    await within(root).findByRole('listbox', { name: 'All entities' })
    test.open('item')
    flush()
    expect(await within(root).findByText('No items to start from')).toBeTruthy()
  })
})

describe('Pins', () => {
  const pinToggle = (root: HTMLElement, list: string, name: string) =>
    within(root)
      .getByRole('listbox', { name: list })
      .querySelector<HTMLElement>(`[data-slot="card-action"] button[aria-label="${name}"]`)!

  function storedPins(initial: FeatureBaseRef[]) {
    let disk = initial
    const store = createFeaturePinStore({
      read: async () => JSON.stringify({ version: 1, pins: disk }),
      write: async body => {
        disk = JSON.parse(body).pins
      }
    })
    const test = harness()
    vi.mocked(test.commands.readPins!).mockImplementation(() => store.read())
    vi.mocked(test.commands.updatePins!).mockImplementation((_, change) => store.update(change))
    return { test, store }
  }

  it('unpins a configured project base after it disappears', async () => {
    const dog = base('Dog', { source: 'project' })
    const cat = base('Cat', { source: 'project' })
    const { test, store } = storedPins([refOf(dog)])
    let project = [dog, cat]
    vi.mocked(test.commands.listBases).mockImplementation(async (_kind, source) =>
      source === 'project' ? project : [cow, pig]
    )
    const root = await mount(test)
    await within(root).findByRole('listbox', { name: 'Pinned' })
    await configure(root, /Dog/)
    project = [cat]
    test.setState({ revision: 2 })
    flush()
    await waitFor(() => expect(test.commands.readPins).toHaveBeenCalledTimes(2))
    await store.read()
    await whenSettled()
    fireEvent.click(within(root).getByRole('button', { name: 'Unpin Dog' }))
    flush()
    expect(await store.read()).toEqual([])
  })

  it('makes room at the pin limit during a reread in Configure', async () => {
    const full = Array.from({ length: PIN_LIMIT }, (_, i) => refOf(base(`Missing ${i}`)))
    const { test, store } = storedPins(full)
    const root = await mount(test)
    await configure(root)
    const read = Promise.withResolvers<FeatureBaseRef[]>()
    vi.mocked(test.commands.readPins!).mockReturnValueOnce(read.promise)
    test.setState({ revision: 2 })
    flush()
    await waitFor(() => expect(test.commands.readPins).toHaveBeenCalledTimes(2))
    await whenSettled()
    fireEvent.click(within(root).getByRole('button', { name: 'Pin Pig' }))
    flush()
    read.resolve(full)
    expect((await store.read()).map(pin => pin.path)).toEqual([pig.path])
  })

  it('applies queued edits only to the clicked pins below the limit', async () => {
    const gone = refOf(base('Missing'))
    const { test, store } = storedPins([gone])
    const root = await mount(test)
    await waitFor(() => expect(pinToggle(root, 'All entities', 'Pin Cow')).toBeTruthy())
    fireEvent.click(pinToggle(root, 'All entities', 'Pin Cow'))
    fireEvent.click(pinToggle(root, 'All entities', 'Pin Pig'))
    flush()
    expect(await store.read()).toEqual([gone, refOf(cow), refOf(pig)])
  })

  it('makes room at the pin limit using the full kind of a search result', async () => {
    const apple = base('Apple', { kind: 'item' })
    const pear = base('Pear', { kind: 'item' })
    const full = Array.from({ length: PIN_LIMIT - 1 }, (_, i) =>
      refOf(base(`Missing ${i}`, { kind: 'item' }))
    )
    const { test, store } = storedPins([refOf(pear), ...full])
    vi.mocked(test.commands.listBases).mockImplementation(async (kind, source) =>
      source !== 'vanilla' ? [] : kind === 'item' ? [apple, pear] : [cow]
    )
    const root = await mount(test)
    await within(root).findByRole('listbox', { name: 'All entities' })
    fireEvent.input(within(root).getByRole('textbox', { name: 'Search features' }), {
      target: { value: 'apple' }
    })
    flush()
    await within(root).findByRole('listbox', { name: 'Items' })
    expect(test.commands.updatePins).not.toHaveBeenCalled()
    fireEvent.click(pinToggle(root, 'Items', 'Pin Apple'))
    flush()
    expect((await store.read()).map(pin => pin.path)).toEqual([pear.path, apple.path])
  })

  it('recovers a failed pin across navigation without rewriting other kinds', async () => {
    const files: PinFiles = new Map([
      ['project', [{ kind: 'item', source: 'vanilla', path: 'gone.json' }]]
    ])
    const test = harness({}, files)
    const apple = base('Apple', { kind: 'item' })
    vi.mocked(test.commands.listBases).mockImplementation(async (kind, source) =>
      source !== 'vanilla' ? [] : kind === 'item' ? [apple] : [cow]
    )
    const root = await mount(test)
    await waitFor(() => expect(pinToggle(root, 'All entities', 'Pin Cow')).toBeTruthy())
    let rejectWrite!: (cause: Error) => void
    vi.mocked(test.commands.updatePins!)
      .mockReturnValueOnce(
        new Promise((_, reject) => {
          rejectWrite = reject
        })
      )
      .mockRejectedValue(new Error('Write failed'))
    fireEvent.click(pinToggle(root, 'All entities', 'Pin Cow'))
    flush()
    const nav = within(root).getByRole('navigation', { name: 'Feature kinds' })
    fireEvent.click(within(nav).getByRole('button', { name: 'Items' }))
    flush()
    await within(root).findByRole('listbox', { name: 'All items' })
    expect(test.commands.updatePins).toHaveBeenCalledOnce()
    rejectWrite(new Error('Write failed'))
    fireEvent.click(within(nav).getByRole('button', { name: 'Entities' }))
    flush()
    await waitFor(() => expect(pinToggle(root, 'All entities', 'Pin Cow')).toBeTruthy())
  })

  it('removes an unsaved pin even if the next revision cannot read pins', async () => {
    const test = harness()
    const root = await mount(test)
    await waitFor(() => expect(pinToggle(root, 'All entities', 'Pin Cow')).toBeTruthy())
    let rejectWrite!: (cause: Error) => void
    vi.mocked(test.commands.updatePins!).mockReturnValueOnce(
      new Promise((_, reject) => {
        rejectWrite = reject
      })
    )
    vi.mocked(test.commands.readPins!).mockRejectedValue(new Error('Read failed'))
    fireEvent.click(pinToggle(root, 'All entities', 'Pin Cow'))
    flush()
    test.setState({ revision: 2 })
    flush()
    await waitFor(() => expect(test.commands.readPins).toHaveBeenCalledTimes(2))
    expect(test.commands.updatePins).toHaveBeenCalledOnce()
    rejectWrite(new Error('Write failed'))
    await waitFor(() => expect(within(root).queryByRole('region', { name: 'Pinned' })).toBeNull())
    expect(pinToggle(root, 'All entities', 'Unpin Cow')).toBeFalsy()
  })

  it('restores the saved pins when a write fails', async () => {
    const test = harness()
    vi.mocked(test.commands.updatePins!).mockRejectedValueOnce(new Error('Read-only project'))
    const root = await mount(test)
    await waitFor(() => expect(pinToggle(root, 'All entities', 'Pin Cow')).toBeTruthy())
    fireEvent.click(pinToggle(root, 'All entities', 'Pin Cow'))
    flush()
    await waitFor(() => expect(test.commands.updatePins).toHaveBeenCalledOnce())
    await waitFor(() => expect(pinToggle(root, 'All entities', 'Pin Cow')).toBeTruthy())
    expect(within(root).queryByRole('region', { name: 'Pinned' })).toBeNull()
  })

  it.each([true, false])(
    'keeps the requested pin state when a pull already set it to %s',
    async pin => {
      const files: PinFiles = new Map([['project', pin ? [] : [refOf(cow)]]])
      const test = harness({}, files)
      const root = await mount(test)
      const label = pin ? 'Pin Cow' : 'Unpin Cow'
      await waitFor(() => expect(pinToggle(root, 'All entities', label)).toBeTruthy())
      const pulled = pin ? [refOf(cow), refOf(pig)] : [refOf(pig)]
      files.set('project', pulled)
      fireEvent.click(pinToggle(root, 'All entities', label))
      flush()
      await waitFor(() => expect(test.commands.updatePins).toHaveBeenCalledOnce())
      expect(files.get('project')).toEqual(pulled)
      await waitFor(() => expect(pinToggle(root, 'All entities', 'Unpin Pig')).toBeTruthy())
    }
  )

  it('pins from a card and from Configure, per project', async () => {
    const files: PinFiles = new Map()
    const test = harness({}, files)
    const root = await mount(test)
    await within(root).findByRole('listbox', { name: 'All entities' })
    await waitFor(() => expect(test.commands.readPins).toHaveBeenCalledWith('project'))
    await waitFor(() => expect(pinToggle(root, 'All entities', 'Pin Cow')).toBeTruthy())
    fireEvent.click(pinToggle(root, 'All entities', 'Pin Cow'))
    flush()
    const pinned = await within(root).findByRole('listbox', { name: 'Pinned' })
    expect(
      within(pinned)
        .getAllByRole('option')
        .map(option => option.textContent)
    ).toEqual([expect.stringContaining('Cow')])
    await waitFor(() => expect(files.get('project')).toEqual([refOf(cow)]))
    // From the keyboard: the card's menu.
    const villagerCard = within(
      within(root).getByRole('listbox', { name: 'All entities' })
    ).getByRole('option', { name: /Villager/ })
    fireEvent.keyDown(villagerCard, { key: 'ContextMenu' })
    flush()
    const menu = await screen.findByRole('menu', { name: 'All entities actions' })
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Pin' }))
    await waitFor(() => expect(files.get('project')).toEqual([refOf(cow), refOf(villager)]))
    // From Configure's header.
    await configure(root)
    fireEvent.click(within(root).getByRole('button', { name: 'Pin Pig' }))
    flush()
    expect(
      (await within(root).findByRole('button', { name: 'Unpin Pig' })).getAttribute('aria-pressed')
    ).toBe('true')
    await waitFor(() =>
      expect(files.get('project')).toEqual([refOf(cow), refOf(villager), refOf(pig)])
    )
    fireEvent.click(within(root).getByRole('button', { name: 'Back to browsing' }))
    flush()
    await within(root).findByRole('listbox', { name: 'Pinned' })
    // Another project has its own pins.
    test.setState({ ownerKey: 'other' })
    flush()
    await waitFor(() => expect(test.commands.readPins).toHaveBeenCalledWith('other'))
    await within(root).findByRole('listbox', { name: 'All entities' })
    expect(within(root).queryByRole('region', { name: 'Pinned' })).toBeNull()
    expect(files.has('other')).toBe(false)
    test.setState({ ownerKey: 'project' })
    flush()
    const again = await within(root).findByRole('listbox', { name: 'Pinned' })
    expect(within(again).getAllByRole('option')).toHaveLength(3)
  })

  it('keeps the other cards when one is pinned', async () => {
    const root = await mount(harness({}, new Map([['project', [refOf(cow)]]])))
    // Two recent ones.
    for (const name of [/Villager/, /Pig/]) {
      await configure(root, name)
      fireEvent.click(within(root).getByRole('button', { name: 'Back to browsing' }))
      flush()
      await within(root).findByRole('listbox', { name: 'All entities' })
    }
    const card = (list: string, name: RegExp) =>
      within(within(root).getByRole('listbox', { name: list })).getByRole('option', { name })
    const shown = () =>
      [
        card('Pinned', /Cow/),
        card('Recent', /Villager/),
        card('All entities', /Cow/),
        card('All entities', /Pig/)
      ].flatMap(option => [option, option.firstElementChild])
    const before = shown()
    fireEvent.click(pinToggle(root, 'All entities', 'Pin Pig'))
    await waitFor(() => expect(card('Pinned', /Pig/)).toBeTruthy())
    shown().forEach((element, index) => expect(element).toBe(before[index]))
  })

  it('hides missing pins without rewriting them when unpinning another base', async () => {
    const gone = {
      kind: 'entity',
      source: 'vanilla' as const,
      path: 'behavior_pack/entities/gone.json'
    }
    const item = {
      kind: 'item',
      source: 'vanilla' as const,
      path: 'behavior_pack/items/apple.json'
    }
    const files: PinFiles = new Map([['project', [gone, refOf(villager), item]]])
    const test = harness({}, files)
    const root = await mount(test)
    const pinned = await within(root).findByRole('listbox', { name: 'Pinned' })
    expect(
      within(pinned)
        .getAllByRole('option')
        .map(option => option.textContent)
    ).toEqual([expect.stringContaining('Villager')])
    await whenSettled()
    expect(test.commands.updatePins).not.toHaveBeenCalled()
    expect(files.get('project')).toEqual([gone, refOf(villager), item])
    // Unpinned from its card in the row, it leaves the row.
    fireEvent.click(pinToggle(root, 'Pinned', 'Unpin Villager'))
    flush()
    await waitFor(() => expect(within(root).queryByRole('region', { name: 'Pinned' })).toBeNull())
    await waitFor(() => expect(files.get('project')).toEqual([gone, item]))
  })

  it('never prunes the next project’s pins with the last project’s list', async () => {
    const mudPig = base('Mud Pig', {
      source: 'project',
      path: 'BP/entities/mud_pig.json',
      identifier: 'demo:mud_pig',
      variants: [{ path: 'BP/entities/mud_pig.json', identifier: 'demo:mud_pig' }]
    })
    const files: PinFiles = new Map([['other', [refOf(mudPig)]]])
    const test = harness({}, files)
    let owner = 'project'
    vi.mocked(test.commands.listBases).mockImplementation(async (kind, source) =>
      kind !== 'entity' ? [] : source === 'vanilla' ? [pig, cow] : owner === 'other' ? [mudPig] : []
    )
    const root = await mount(test)
    await within(root).findByRole('listbox', { name: 'All entities' })
    await waitFor(() => expect(test.commands.readPins).toHaveBeenCalledWith('project'))
    owner = 'other'
    test.setState({ ownerKey: 'other' })
    flush()
    const pinned = await within(root).findByRole('listbox', { name: 'Pinned' })
    expect(within(pinned).getByRole('option', { name: /Mud Pig/ })).toBeTruthy()
    await Promise.resolve()
    flush()
    expect(test.commands.updatePins).not.toHaveBeenCalled()
    expect(files.get('other')).toEqual([refOf(mudPig)])
  })

  it('reads pins again on the project’s next activation when they could not be read', async () => {
    const files: PinFiles = new Map([['project', [refOf(cow)]]])
    const test = harness({}, files)
    vi.mocked(test.commands.readPins!).mockRejectedValueOnce(
      new Error('The project is not ready for pinned features yet.')
    )
    const root = await mount(test)
    await within(root).findByRole('listbox', { name: 'All entities' })
    await waitFor(() => expect(test.commands.readPins).toHaveBeenCalledOnce())
    expect(within(root).queryByRole('region', { name: 'Pinned' })).toBeNull()
    test.setState({ activation: 1 })
    flush()
    const pinned = await within(root).findByRole('listbox', { name: 'Pinned' })
    expect(within(pinned).getByRole('option', { name: /Cow/ })).toBeTruthy()
    // Pins already read are kept on later activations.
    test.setState({ activation: 2 })
    flush()
    expect(test.commands.readPins).toHaveBeenCalledTimes(2)
  })

  it('keeps pins changed outside the IDE and shows them once its files change', async () => {
    const files: PinFiles = new Map([['project', [refOf(cow)]]])
    const test = harness({}, files)
    const root = await mount(test)
    await within(root).findByRole('listbox', { name: 'Pinned' })
    // A pull pins Villager after the pins were read.
    files.set('project', [refOf(cow), refOf(villager)])
    fireEvent.click(pinToggle(root, 'All entities', 'Pin Pig'))
    flush()
    await waitFor(() =>
      expect(files.get('project')).toEqual([refOf(cow), refOf(villager), refOf(pig)])
    )
    const names = () =>
      within(within(root).getByRole('listbox', { name: 'Pinned' }))
        .getAllByRole('option')
        .map(option => option.textContent)
    await waitFor(() =>
      expect(names()).toEqual([
        expect.stringContaining('Cow'),
        expect.stringContaining('Villager'),
        expect.stringContaining('Pig')
      ])
    )
    // Another pull unpins Cow; the next index revision shows it.
    files.set('project', [refOf(villager), refOf(pig)])
    test.setState({ revision: 2 })
    flush()
    await waitFor(() =>
      expect(names()).toEqual([expect.stringContaining('Villager'), expect.stringContaining('Pig')])
    )
  })

  it('keeps an unreadable pins file as it is', async () => {
    const test = harness()
    vi.mocked(test.commands.readPins!).mockRejectedValue(new Error('not valid JSON'))
    const root = await mount(test)
    await within(root).findByRole('listbox', { name: 'All entities' })
    await Promise.resolve()
    flush()
    expect(root.querySelector('[data-slot="card-action"]')).toBeNull()
    expect(test.commands.updatePins).not.toHaveBeenCalled()
  })
})

describe('Scroll memory', () => {
  const many = (kind: string, folder: string, count: number) =>
    Array.from({ length: count }, (_, index) => {
      const path = `behavior_pack/${folder}/${kind}_${index}.json`
      return {
        kind,
        source: 'vanilla' as const,
        path,
        identifier: `minecraft:${kind}_${index}`,
        displayName: `${kind} ${index}`,
        folder,
        variants: [{ path, identifier: `minecraft:${kind}_${index}` }]
      }
    })
  const entities = many('entity', 'entities', 200)
  const items = many('item', 'items', 200)
  let style: HTMLStyleElement
  beforeEach(() => {
    // jsdom has no Tailwind and no layout: the pane scrolls, 400px tall, and the grid moves with it.
    style = document.createElement('style')
    style.textContent = '.overflow-y-auto { overflow-y: auto; }'
    document.head.append(style)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      const pane = this.getAttribute('role') === 'listbox' ? scroller(this) : null
      const top = pane ? -pane.scrollTop : 0
      return { top, bottom: top, left: 0, right: 0, width: 0, height: 0, x: 0, y: top } as DOMRect
    })
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (
      this: HTMLElement
    ) {
      return this.classList.contains('overflow-y-auto') ? 400 : 0
    })
  })
  afterEach(() => {
    style.remove()
    vi.restoreAllMocks()
  })
  const scroller = (element: HTMLElement) => element.closest<HTMLElement>('main .overflow-y-auto')!
  const scrollTo = (pane: HTMLElement, top: number) => {
    pane.scrollTop = top
    fireEvent.scroll(pane)
    flush()
  }

  function test() {
    const test = harness()
    vi.mocked(test.commands.listBases).mockImplementation(async (kind, source) =>
      source !== 'vanilla' ? [] : kind === 'entity' ? entities : items
    )
    return test
  }

  it('comes back to the same place and card after Configure', async () => {
    const root = await mount(test())
    const all = await within(root).findByRole('listbox', { name: 'All entities' })
    // Row 10 of four columns is 2440px down.
    scrollTo(scroller(all), 2400)
    const card = within(all).getByRole('option', { name: /^entity 41minecraft/ })
    card.focus()
    fireEvent.click(card)
    flush()
    await within(root).findByRole('textbox', { name: 'Identifier' })
    fireEvent.click(within(root).getByRole('button', { name: 'Back to browsing' }))
    flush()
    const again = await within(root).findByRole('listbox', { name: 'All entities' })
    await waitFor(() =>
      expect(document.activeElement?.textContent).toContain('minecraft:entity_41')
    )
    expect(scroller(again).scrollTop).toBe(2400)
    // Escape goes back too while nothing was typed.
    fireEvent.click(document.activeElement!)
    flush()
    const identifier = await within(root).findByRole('textbox', { name: 'Identifier' })
    fireEvent.keyDown(identifier, { key: 'Escape' })
    flush()
    const third = await within(root).findByRole('listbox', { name: 'All entities' })
    await waitFor(() =>
      expect(document.activeElement?.textContent).toContain('minecraft:entity_41')
    )
    expect(scroller(third).scrollTop).toBe(2400)
  })

  it('never brings one project’s scroll to another', async () => {
    const studio = test()
    const root = await mount(studio)
    const nav = within(root).getByRole('navigation', { name: 'Feature kinds' })
    const pane = scroller(await within(root).findByRole('listbox', { name: 'All entities' }))
    scrollTo(pane, 1200)
    fireEvent.click(within(nav).getByRole('button', { name: 'Items' }))
    flush()
    await within(root).findByRole('listbox', { name: 'All items' })
    studio.setState({ ownerKey: 'other' })
    flush()
    fireEvent.click(within(nav).getByRole('button', { name: 'Entities' }))
    flush()
    await within(root).findByRole('listbox', { name: 'All entities' })
    await waitFor(() => expect(pane.scrollTop).toBe(0))
  })

  it('remembers each kind’s scroll', async () => {
    const root = await mount(test())
    const nav = within(root).getByRole('navigation', { name: 'Feature kinds' })
    const entityList = await within(root).findByRole('listbox', { name: 'All entities' })
    const pane = scroller(entityList)
    scrollTo(pane, 1200)
    fireEvent.click(within(nav).getByRole('button', { name: 'Items' }))
    flush()
    await within(root).findByRole('listbox', { name: 'All items' })
    await waitFor(() => expect(pane.scrollTop).toBe(0))
    scrollTo(pane, 300)
    fireEvent.click(within(nav).getByRole('button', { name: 'Entities' }))
    flush()
    await within(root).findByRole('listbox', { name: 'All entities' })
    await waitFor(() => expect(pane.scrollTop).toBe(1200))
    fireEvent.click(within(nav).getByRole('button', { name: 'Items' }))
    flush()
    await within(root).findByRole('listbox', { name: 'All items' })
    await waitFor(() => expect(pane.scrollTop).toBe(300))
  })
})

describe('Configure', () => {
  it('blocks Create with the reason and shows it beside the field', async () => {
    const test = harness()
    vi.mocked(test.commands.plan).mockImplementation(async request =>
      request.identifier === 'demo:pig'
        ? {
            ok: false,
            issues: [
              {
                field: 'identifier',
                message: 'demo:pig is already used in this project by BP/entities/pig.json.'
              }
            ]
          }
        : planOf(request)
    )
    const root = await mount(test)
    await configure(root)
    const create = within(root).getByRole('button', { name: 'Create entity' })
    const disabled = () =>
      create.getAttribute('aria-disabled') === 'true' || (create as HTMLButtonElement).disabled
    await waitFor(() => expect(disabled()).toBe(true))
    expect(within(root).getAllByText(/already used in this project/).length).toBe(2)
    fireEvent.input(within(root).getByRole('textbox', { name: 'Identifier' }), {
      target: { value: 'demo:mud_pig' }
    })
    flush()
    await waitFor(() => expect(within(root).queryByText(/already used in this project/)).toBeNull())
    expect(disabled()).toBe(false)
    expect(within(root).getByText('Nothing is written until you create it.')).toBeTruthy()
  })

  it('fills the name from the inspected suggestion', async () => {
    const root = await mount(harness())
    await configure(root)
    expect((within(root).getByRole('textbox', { name: 'Name' }) as HTMLInputElement).value).toBe(
      'Pig Copy'
    )
  })

  it('groups values, applies one everywhere and overrides one scope', async () => {
    const test = harness()
    const root = await mount(test)
    await configure(root)
    expect(within(root).getByRole('heading', { name: 'Combat' })).toBeTruthy()
    expect(within(root).getByRole('heading', { name: 'Movement' })).toBeTruthy()
    const everywhere = within(root).getByLabelText('Movement speed everywhere')
    fireEvent.input(everywhere, { target: { value: '0.5' } })
    fireEvent.blur(everywhere)
    flush()
    await waitFor(() => expect(lastRequest(test.commands).settings).toEqual({ movement: 0.5 }))
    expect(within(root).getByText('1 changed')).toBeTruthy()
    fireEvent.click(within(root).getByRole('button', { name: /Per scope/ }))
    flush()
    const baby = within(root).getByLabelText('Movement speed in minecraft:pig_baby')
    expect((baby as HTMLInputElement).value).toBe('0.5')
    fireEvent.input(baby, { target: { value: '0.7' } })
    fireEvent.blur(baby)
    flush()
    await waitFor(() =>
      expect(lastRequest(test.commands).settings).toEqual({
        movement: 0.5,
        'movement@minecraft:pig_baby': 0.7
      })
    )
    expect(within(root).getByText(/1 of 2 set on their own/)).toBeTruthy()
    fireEvent.click(within(root).getByRole('button', { name: /Reset Movement speed/ }))
    flush()
    await waitFor(() => expect(lastRequest(test.commands).settings).toEqual({}))
  })

  it('adds a value the original lacks', async () => {
    const test = harness()
    const root = await mount(test)
    await configure(root)
    expect(within(root).queryByLabelText('Jump power')).toBeNull()
    fireEvent.click(within(root).getByRole('combobox', { name: /Add a value/ }))
    flush()
    fireEvent.click(await screen.findByRole('option', { name: /Jump power/ }))
    flush()
    expect(within(root).getByLabelText('Jump power')).toBeTruthy()
    expect(within(root).getByText('Added to the copy')).toBeTruthy()
    await waitFor(() => expect(lastRequest(test.commands).settings).toEqual({ jumpPower: 0.42 }))
  })

  it('copies or shares each linked file, and its label follows', async () => {
    const test = harness()
    const root = await mount(test)
    await configure(root)
    const row = root.querySelector<HTMLElement>(`[data-file="${texture}"]`)!
    expect(within(row).getByText('The copy uses the original’s file.')).toBeTruthy()
    fireEvent.click(within(row).getByRole('radio', { name: 'Copy' }))
    flush()
    expect(within(row).getByText('Part of the copy, under its new name.')).toBeTruthy()
    await waitFor(() => expect(lastRequest(test.commands).files).toEqual({ [texture]: 'copy' }))
    fireEvent.click(within(row).getByRole('button', { name: `Open ${texture}` }))
    expect(test.commands.openFile).toHaveBeenCalledWith(inspection.files[1]!.openPath)
  })

  it('starts from another version of a feature', async () => {
    const test = harness()
    const root = await mount(test)
    await configure(root, /Villager/)
    fireEvent.click(within(root).getByRole('combobox', { name: 'Version to start from' }))
    flush()
    fireEvent.click(await screen.findByRole('option', { name: /^villager/ }))
    flush()
    await waitFor(() =>
      expect(lastRequest(test.commands).path).toBe('behavior_pack/entities/villager.json')
    )
  })

  it('asks before replacing files that already exist', async () => {
    const test = harness()
    vi.mocked(test.commands.plan).mockImplementation(async request =>
      planOf(
        request,
        [
          {
            path: 'BP/entities/pig.json',
            kind: 'text',
            policy: 'create',
            label: 'Feature definition'
          }
        ],
        ['BP/entities/pig.json']
      )
    )
    const root = await mount(test)
    await configure(root)
    expect(await within(root).findByText('Replaces')).toBeTruthy()
    fireEvent.click(within(root).getByRole('button', { name: 'Create entity' }))
    const confirm = await screen.findByRole('alertdialog', { name: 'Replace existing files?' })
    expect(test.commands.create).not.toHaveBeenCalled()
    fireEvent.click(within(confirm).getByRole('button', { name: 'Replace' }))
    await waitFor(() => expect(test.commands.create).toHaveBeenCalledWith(expect.anything(), true))
  })

  it('reports a draft as unsaved once anything is typed', async () => {
    const test = harness()
    const root = await mount(test)
    await configure(root)
    expect(test.handle()?.hasPendingEdits?.()).toBe(false)
    fireEvent.input(within(root).getByRole('textbox', { name: 'Name' }), {
      target: { value: 'Mud Pig' }
    })
    flush()
    expect(test.handle()?.hasPendingEdits?.()).toBe(true)
    expect(test.handle()?.inputNow?.()).toBe('{"name":"Mud Pig"}')
    fireEvent.input(within(root).getByRole('textbox', { name: 'Name' }), {
      target: { value: 'Pig Copy' }
    })
    flush()
    expect(test.handle()?.hasPendingEdits?.()).toBe(false)
    const row = root.querySelector<HTMLElement>(`[data-file="${texture}"]`)!
    fireEvent.click(within(row).getByRole('radio', { name: 'Copy' }))
    flush()
    expect(test.handle()?.hasPendingEdits?.()).toBe(true)
  })

  it('asks before dropping a draft with anything typed', async () => {
    const test = harness()
    const root = await mount(test)
    await configure(root)
    const name = () => within(root).getByRole('textbox', { name: 'Name' })
    fireEvent.input(name(), { target: { value: 'Mud Pig' } })
    flush()
    fireEvent.click(within(root).getByRole('button', { name: 'Back to browsing' }))
    flush()
    let confirm = await screen.findByRole('alertdialog', { name: 'Discard this draft?' })
    fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect((name() as HTMLInputElement).value).toBe('Mud Pig')
    // Choosing another kind asks too, then shows that kind.
    const rail = within(root).getByRole('navigation', { name: 'Feature kinds' })
    fireEvent.click(within(rail).getByRole('button', { name: 'Items' }))
    flush()
    confirm = await screen.findByRole('alertdialog', { name: 'Discard this draft?' })
    fireEvent.click(within(confirm).getByRole('button', { name: 'Discard' }))
    await waitFor(() =>
      expect(within(root).queryByRole('textbox', { name: 'Identifier' })).toBeNull()
    )
    expect(test.commands.listBases).toHaveBeenCalledWith('item', 'vanilla', expect.anything())
  })

  it('asks before a request for a kind drops a draft with anything typed', async () => {
    const test = harness()
    const root = await mount(test)
    await configure(root)
    fireEvent.input(within(root).getByRole('textbox', { name: 'Name' }), {
      target: { value: 'Mud Pig' }
    })
    flush()
    test.open('item')
    flush()
    let confirm = await screen.findByRole('alertdialog', { name: 'Discard this draft?' })
    fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect((within(root).getByRole('textbox', { name: 'Name' }) as HTMLInputElement).value).toBe(
      'Mud Pig'
    )
    test.open('item')
    flush()
    confirm = await screen.findByRole('alertdialog', { name: 'Discard this draft?' })
    fireEvent.click(within(confirm).getByRole('button', { name: 'Discard' }))
    await waitFor(() =>
      expect(within(root).queryByRole('textbox', { name: 'Identifier' })).toBeNull()
    )
    expect(test.commands.listBases).toHaveBeenCalledWith('item', 'vanilla', expect.anything())
  })

  it('names its sections with ids of its own', async () => {
    const root = await mount(harness())
    await configure(root)
    const writes = within(root).getByRole('region', { name: 'What gets written' })
    const identity = within(root).getByRole('region', { name: 'Name and identifier' })
    const ids = [writes, identity].map(section => section.getAttribute('aria-labelledby'))
    expect(ids).not.toContain('feature-writes')
    expect(ids).not.toContain('feature-identity')
    expect(new Set(ids).size).toBe(2)
  })

  it('focuses the tab’s own field, never the kind rail', async () => {
    const test = harness()
    const root = await mount(test)
    await within(root).findByRole('listbox', { name: 'All entities' })
    within(root).getByRole('navigation', { name: 'Feature kinds' }).querySelector('button')!.focus()
    test.handle()!.focusEditor!()
    expect(document.activeElement).toBe(
      within(root).getByRole('textbox', { name: 'Search features' })
    )
    await configure(root)
    document.body.focus()
    test.handle()!.focusEditor!()
    expect(document.activeElement).toBe(within(root).getByRole('textbox', { name: 'Name' }))
    fireEvent.click(within(root).getByRole('button', { name: 'Back to browsing' }))
    flush()
    await waitFor(() => expect(document.activeElement?.textContent).toContain('minecraft:pig'))
    document.body.focus()
    test.handle()!.focusEditor!()
    // The card Configure was opened from, not its copy under Recent.
    expect(document.activeElement?.closest('[role="listbox"]')?.getAttribute('aria-label')).toBe(
      'All entities'
    )
    expect(document.activeElement?.textContent).toContain('minecraft:pig')
  })

  it('goes back at once while nothing was typed', async () => {
    const root = await mount(harness())
    await configure(root)
    fireEvent.click(within(root).getByRole('button', { name: 'Back to browsing' }))
    flush()
    expect(await within(root).findByRole('listbox', { name: 'All entities' })).toBeTruthy()
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('never creates from a plan of an earlier draft', async () => {
    const test = harness()
    const held: Array<() => void> = []
    vi.mocked(test.commands.plan).mockImplementation(request =>
      request.identifier === 'demo:mud_pig'
        ? new Promise(resolve => held.push(() => resolve(planOf(request))))
        : Promise.resolve(planOf(request))
    )
    const root = await mount(test)
    await configure(root)
    fireEvent.input(within(root).getByRole('textbox', { name: 'Identifier' }), {
      target: { value: 'demo:mud_pig' }
    })
    flush()
    const mudPlans = () =>
      vi.mocked(test.commands.plan).mock.calls.filter(([r]) => r.identifier === 'demo:mud_pig')
        .length
    // The edit settled and its plan is still on its way; the last plan was demo:pig's.
    await waitFor(() => expect(mudPlans()).toBe(1))
    fireEvent.click(within(root).getByRole('button', { name: 'Create entity' }))
    flush()
    // Create waits for the plan already on its way instead of planning again.
    await Promise.resolve()
    flush()
    expect(mudPlans()).toBe(1)
    expect(test.commands.create).not.toHaveBeenCalled()
    for (const release of held.splice(0)) release()
    await waitFor(() => expect(test.commands.create).toHaveBeenCalledOnce())
    expect(vi.mocked(test.commands.create).mock.calls[0]![0].identifier).toBe('demo:mud_pig')
    expect(mudPlans()).toBe(1)
  })

  it('starts over for a project opened while creating, once the create is done', async () => {
    const test = harness()
    let finish!: () => void
    vi.mocked(test.commands.create).mockImplementation(
      () =>
        new Promise(resolve => {
          finish = () =>
            resolve({
              identifier: 'demo:pig',
              displayName: 'Pig Copy',
              primaryPath: 'BP/entities/pig.json',
              files: [],
              nextSteps: []
            })
        })
    )
    const root = await mount(test)
    await configure(root)
    fireEvent.click(within(root).getByRole('button', { name: 'Create entity' }))
    await waitFor(() => expect(test.commands.create).toHaveBeenCalledOnce())
    test.setState({ ownerKey: 'other' })
    flush()
    // The draft stays while its create runs.
    expect(within(root).getByRole('textbox', { name: 'Identifier' })).toBeTruthy()
    finish()
    expect(await within(root).findByRole('listbox', { name: 'All entities' })).toBeTruthy()
    expect(within(root).queryByRole('textbox', { name: 'Identifier' })).toBeNull()
    expect(within(root).queryByRole('heading', { name: 'Created Pig Copy' })).toBeNull()
  })

  it('cancels reading the original when going back', async () => {
    const test = harness()
    let signal: AbortSignal | undefined
    vi.mocked(test.commands.inspect).mockImplementation(
      (_ref, given) =>
        new Promise((_resolve, reject) => {
          signal = given
          given.addEventListener('abort', () => reject(given.reason))
        })
    )
    const root = await mount(test)
    const all = await within(root).findByRole('listbox', { name: 'All entities' })
    fireEvent.click(within(all).getByRole('option', { name: /Pig/ }))
    flush()
    await waitFor(() => expect(signal).toBeDefined())
    fireEvent.click(within(root).getByRole('button', { name: 'Back to browsing' }))
    flush()
    expect(signal!.aborted).toBe(true)
  })
})

describe('Success', () => {
  it('shows what was created, copies its command and starts another', async () => {
    const test = harness()
    const root = await mount(test)
    await configure(root)
    fireEvent.click(within(root).getByRole('button', { name: 'Create entity' }))
    const heading = await within(root).findByRole('heading', { name: 'Created Pig Copy' })
    await waitFor(() => expect(document.activeElement).toBe(heading))
    expect(within(root).getByText('demo:pig')).toBeTruthy()
    fireEvent.click(within(root).getByRole('button', { name: 'Copy /summon demo:pig' }))
    await waitFor(() => expect(test.commands.copyText).toHaveBeenCalledWith('/summon demo:pig'))
    fireEvent.click(within(root).getByRole('button', { name: 'Open RP/texts/en_US.lang' }))
    expect(test.commands.openFile).toHaveBeenCalledWith('RP/texts/en_US.lang')
    fireEvent.click(within(root).getByRole('button', { name: 'Create another from Pig' }))
    flush()
    expect(await within(root).findByRole('textbox', { name: 'Identifier' })).toBeTruthy()
    fireEvent.click(within(root).getByRole('button', { name: 'Back to browsing' }))
    flush()
    expect(await within(root).findByRole('listbox', { name: 'All entities' })).toBeTruthy()
    // The base is a recent one now.
    expect(within(root).getByRole('region', { name: 'Recent' })).toBeTruthy()
  })

  it('stays in Configure with the reason when nothing was written', async () => {
    const test = harness()
    vi.mocked(test.commands.create).mockRejectedValue(new Error('Disk is full.'))
    const root = await mount(test)
    await configure(root)
    fireEvent.click(within(root).getByRole('button', { name: 'Create entity' }))
    expect(await within(root).findByText('Disk is full.')).toBeTruthy()
    expect(within(root).getByRole('textbox', { name: 'Identifier' })).toBeTruthy()
  })
})
