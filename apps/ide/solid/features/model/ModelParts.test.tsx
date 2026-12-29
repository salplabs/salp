import { fireEvent, render } from '@solidjs/testing-library'
import { screen, waitFor, within } from '@testing-library/dom'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { ModelParts, ModelPartsTitle, type PartsSelection } from './ModelParts'
import { createClipPicker, type InspectorHeading } from './ModelStudioInspector'
import type { ModelController, ModelPreviewController } from './useModelRuntime'

// The outliner has its own tests; Parts is about what sits around it.
vi.mock('./ModelOutliner', () => ({ ModelOutliner: () => null }))

/** A timeline that plays nothing. */
const IDLE_PLAYBACK = {
  playingAnimationIds: [],
  isClipMarkedPlaying: () => false,
  isClipPaused: () => false
}

const PIG_CONTROLLERS: unknown[] = [
  'controller.render.pig',
  { 'controller.render.saddle': 'q.is_saddled' }
]
const entityFile = (controllers: unknown[]) =>
  JSON.stringify({
    'minecraft:client_entity': { description: { render_controllers: controllers } }
  })

function setup(
  renderControllers: unknown[] = PIG_CONTROLLERS,
  overrides: Record<string, unknown> = {},
  playback: Record<string, unknown> = {},
  activeAnimationPath: string | null = null
) {
  const entityText = entityFile(renderControllers)
  const edited: (string | null)[] = []
  const [focus, setFocus] = createSignal<'model' | 'look' | 'motion' | 'behaviour'>('model')
  const [selected, setSelected] = createSignal<string | null>(null)
  const clips = {
    // The animation file holds a clip the entity never names.
    animationIds: ['animation.pig.walk', 'animation.pig.unused'],
    get selectedAnimation() {
      return selected()
    },
    animationDirty: false,
    animationDocument: {},
    activeAnimationPath,
    shortClipLabel: (id: string) => id.replace(/^animation\./, ''),
    onAnimateClipChange: vi.fn((id: string) => setSelected(id)),
    // Opening the clip's file loads its clips.
    selectAnimationFile: vi.fn(async () => {
      clips.animationIds = [...clips.animationIds, 'animation.pig.look']
    }),
    duplicateAnimationClip: vi.fn(() => 'animation.pig.walk_copy'),
    deleteAnimationClip: vi.fn(),
    createAnimationClip: vi.fn(() => 'animation.model.new'),
    openClipOptions: vi.fn()
  }
  const exposed = {
    entity: () => ({
      definition: {
        description: {
          identifier: 'demo:pig',
          textures: { default: 'textures/pig' },
          animations: {
            walk: 'animation.pig.walk',
            look: 'animation.pig.look',
            move: 'controller.animation.pig.move'
          },
          render_controllers: renderControllers
        }
      }
    }),
    entityOwnerPath: () => 'RP/entity/pig.json',
    controllerStates: () => ({ 'controller.animation.pig.move': 'idle' }),
    activeClips: () => [],
    newPartTarget: () => null,
    playingSound: () => null,
    controllerFile: vi.fn(async () => 'RP/animations/look.json'),
    canWriteProject: () => true,
    blockDocument: () => null,
    blockFile: () => null,
    nameClip: vi.fn(async () => null),
    unnameClip: vi.fn(async () => 'controller.animation.pig.move still plays walk.'),
    applyTemplate: vi.fn(async () => null),
    editEntity: vi.fn(async (change: (text: string) => string | null) => {
      edited.push(change(entityText))
      return null
    }),
    ...overrides
  }
  const layout = { setOpen: vi.fn() }
  const api = {
    studioFocus: [focus, setFocus],
    modelPanelLayout: layout,
    animationClips: clips,
    animationPlayback: {
      animatePlaying: false,
      playingAnimationIds: [],
      isClipMarkedPlaying: () => false,
      isClipPaused: () => false,
      toggleClipPlaying: vi.fn(),
      stopAnimationClip: vi.fn(),
      ...playback
    },
    currentBone: () => null,
    activeGeometry: () => null,
    resolveTextureFilePath: () => null,
    outlinerModel: () => ({ actions: {} }),
    openPath: vi.fn(),
    exposed: { hasPendingEdits: () => false }
  }
  const [notice, setNotice] = createSignal<string | null>(null)
  const selection: PartsSelection = {
    look: () => null,
    setLook: vi.fn(),
    controller: () => null,
    setController: vi.fn(),
    effect: () => null,
    setEffect: vi.fn(),
    notice,
    setNotice: message => setNotice(() => message)
  }
  const heading = {
    textures: () => ({ default: 'textures/pig' }),
    textureFile: () => 'RP/textures/pig.png',
    controllerName: (id: string) =>
      Object.entries(exposed.entity().definition.description.animations).find(
        ([, value]) => value === id
      )?.[0] ?? id,
    openController: vi.fn(async () => {}),
    openClip: vi.fn(async () => {}),
    startRename: vi.fn(),
    pickClip: createClipPicker({
      clips: () => clips,
      findFile: id => exposed.controllerFile(id, 'clientAnimation'),
      showMotion: () => setFocus('motion'),
      notice: message => selection.setNotice(message)
    })
  }
  const openFile = vi.fn()
  render(() => (
    <ModelParts
      api={api as unknown as ModelController}
      preview={{ exposed } as unknown as ModelPreviewController}
      selection={selection}
      heading={heading as unknown as InspectorHeading}
      openFile={openFile}
    />
  ))
  return { api, clips, exposed, heading, focus, openFile, edited, selection, layout }
}

const motion = () => screen.getByRole('group', { name: 'Motion' })

it("lists the entity's clips by their short names and opens one from whichever file declares it", async () => {
  const { clips, exposed, focus, layout } = setup()
  // Named clips only: the file's unnamed clip stays out, a clip in another file is in.
  expect(
    [...motion().querySelectorAll('[data-outline-item]')].map(button => button.textContent)
  ).toEqual([expect.stringMatching(/^walk/), expect.stringMatching(/^look/)])
  fireEvent.click(within(motion()).getByRole('button', { name: /^look/ }))
  await waitFor(() => expect(clips.onAnimateClipChange).toHaveBeenCalledWith('animation.pig.look'))
  expect(exposed.controllerFile).toHaveBeenCalledWith('animation.pig.look', 'clientAnimation')
  expect(clips.selectAnimationFile).toHaveBeenCalledWith('RP/animations/look.json')
  expect(focus()).toBe('motion')
  // Picking a part brings back an inspector the artist closed.
  expect(layout.setOpen).toHaveBeenCalledWith('inspector', true)
})

it('names a duplicated clip in the entity and forgets a deleted one, reporting who still plays it', async () => {
  const { clips, exposed } = setup()
  const walk = within(motion()).getByRole('button', { name: /^walk/ })
  fireEvent.contextMenu(walk)
  flush()
  const menu = await screen.findByRole('menu', { name: 'Motion and behaviour actions' })
  fireEvent.click(within(menu).getByRole('menuitem', { name: 'Duplicate' }))
  await waitFor(() =>
    expect(exposed.nameClip).toHaveBeenCalledWith('animation.pig.walk_copy', 'walk_copy')
  )
  expect(clips.duplicateAnimationClip).toHaveBeenCalled()
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())

  fireEvent.contextMenu(within(motion()).getByRole('button', { name: /^walk/ }))
  flush()
  const again = await screen.findByRole('menu', { name: 'Motion and behaviour actions' })
  fireEvent.click(within(again).getByRole('menuitem', { name: 'Delete clip' }))
  await waitFor(() => expect(exposed.unnameClip).toHaveBeenCalledWith('animation.pig.walk'))
  expect(clips.deleteAnimationClip).toHaveBeenCalled()
  expect(await screen.findByText('controller.animation.pig.move still plays walk.')).toBeTruthy()
})

it('renames and opens a controller from its menu', async () => {
  const { heading } = setup()
  const behaviour = screen.getByRole('group', { name: 'Behaviour' })
  fireEvent.contextMenu(within(behaviour).getByRole('button', { name: /^move/ }))
  flush()
  const menu = await screen.findByRole('menu', { name: 'Motion and behaviour actions' })
  fireEvent.click(within(menu).getByRole('menuitem', { name: 'Rename' }))
  expect(heading.startRename).toHaveBeenCalledWith('move')
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
  fireEvent.contextMenu(within(behaviour).getByRole('button', { name: /^move/ }))
  flush()
  const again = await screen.findByRole('menu', { name: 'Motion and behaviour actions' })
  fireEvent.click(within(again).getByRole('menuitem', { name: 'Open file' }))
  expect(heading.openController).toHaveBeenCalledWith(
    'controller.animation.pig.move',
    'clientAnimationController'
  )
})

it("leaves the selected clip alone when a menu's clip has no file", async () => {
  const { clips, exposed } = setup()
  exposed.controllerFile.mockResolvedValueOnce(null as never)
  fireEvent.contextMenu(within(motion()).getByRole('button', { name: /^look/ }))
  flush()
  const menu = await screen.findByRole('menu', { name: 'Motion and behaviour actions' })
  fireEvent.click(within(menu).getByRole('menuitem', { name: 'Delete clip' }))
  expect(
    await screen.findByText('No animation file in this project declares animation.pig.look.')
  ).toBeTruthy()
  expect(clips.deleteAnimationClip).not.toHaveBeenCalled()
  expect(exposed.unnameClip).not.toHaveBeenCalled()
})

it('reorders render controllers in the entity, the way they draw', async () => {
  const { edited } = setup()
  const order = screen.getByRole('listbox', { name: 'Render controllers in draw order' })
  const saddle = within(order).getByRole('option', { name: /^saddle/ })
  saddle.focus()
  fireEvent.keyDown(saddle, { key: ' ' })
  flush()
  fireEvent.keyDown(saddle, { key: 'ArrowUp' })
  flush()
  fireEvent.keyDown(saddle, { key: ' ' })
  flush()
  await waitFor(() => expect(edited).toHaveLength(1))
  expect(JSON.parse(edited[0]!)['minecraft:client_entity'].description.render_controllers).toEqual([
    { 'controller.render.saddle': 'q.is_saddled' },
    'controller.render.pig'
  ])
})

it("removes one controller from an entry that names several, and keeps such a list's order", async () => {
  const { edited } = setup([
    { 'controller.render.pig': 'q.is_baby', 'controller.render.saddle': 'q.is_saddled' },
    'controller.render.glow'
  ])
  const order = screen.getByRole('listbox', { name: 'Render controllers in draw order' })
  // Rows no longer match the list's entries one to one, so the order is not dragged.
  const glow = within(order).getByRole('option', { name: /^glow/ })
  glow.focus()
  fireEvent.keyDown(glow, { key: ' ' })
  flush()
  fireEvent.keyDown(glow, { key: 'ArrowUp' })
  flush()
  fireEvent.keyDown(glow, { key: ' ' })
  flush()
  expect(edited).toHaveLength(0)

  fireEvent.contextMenu(within(order).getByRole('option', { name: /^saddle/ }))
  flush()
  const menu = await screen.findByRole('menu', { name: 'Render controllers in draw order actions' })
  fireEvent.click(within(menu).getByRole('menuitem', { name: 'Remove from entity' }))
  await waitFor(() => expect(edited).toHaveLength(1))
  expect(JSON.parse(edited[0]!)['minecraft:client_entity'].description.render_controllers).toEqual([
    { 'controller.render.pig': 'q.is_baby' },
    'controller.render.glow'
  ])
})

it("lists a block's looks in the order they apply, draws the one picked and moves permutations", async () => {
  const block = JSON.stringify({
    'minecraft:block': {
      description: { identifier: 'demo:lantern' },
      components: {
        'minecraft:geometry': 'geometry.lantern',
        'minecraft:item_visual': { geometry: 'minecraft:geometry.full_block' }
      },
      permutations: [
        {
          condition: "q.block_state('demo:lit')",
          components: { 'minecraft:geometry': 'geometry.lit' }
        },
        {
          condition: "q.block_state('demo:hanging')",
          components: { 'minecraft:geometry': 'geometry.hanging' }
        }
      ]
    }
  })
  const edited: (string | null)[] = []
  const setBlockVisual = vi.fn(async () => {})
  const { selection } = setup([], {
    entity: () => null,
    blockDocument: () => JSON.parse(block),
    blockFile: () => 'BP/blocks/lantern.json',
    setBlockVisual,
    editBlock: vi.fn(async (change: (text: string) => string | null) => {
      edited.push(change(block))
      return null
    })
  })
  const order = screen.getByRole('listbox', { name: 'Block visuals in the order they apply' })
  expect(
    within(order)
      .getAllByRole('option')
      .map(option => option.textContent)
  ).toEqual([
    expect.stringContaining('Placed'),
    expect.stringContaining("q.block_state('demo:lit')"),
    expect.stringContaining("q.block_state('demo:hanging')")
  ])
  const others = screen.getByRole('navigation', { name: 'Item and embedded looks' })
  expect(within(others).getByRole('button', { name: /^Embedded/ }).textContent).toContain(
    'Same as placed'
  )
  fireEvent.click(within(others).getByRole('button', { name: /^Item/ }))
  flush()
  expect(selection.setLook).toHaveBeenCalledWith({ kind: 'blockVisual', id: 'item' })
  expect(setBlockVisual).toHaveBeenCalledWith('item')

  const lit = within(order).getByRole('option', { name: /demo:lit/ })
  lit.focus()
  for (const key of [' ', 'ArrowUp', ' ']) {
    fireEvent.keyDown(lit, { key })
    flush()
  }
  await Promise.resolve()
  flush()
  expect(selection.notice()).toContain('stays first')
  await new Promise(resolve => setTimeout(resolve, 200))
  expect(document.body.textContent).not.toContain('at position 1 of 3')
  expect(edited).toHaveLength(0)
  expect(document.activeElement).toBe(lit)

  const hanging = within(order).getByRole('option', { name: /demo:hanging/ })
  hanging.focus()
  fireEvent.keyDown(hanging, { key: ' ' })
  flush()
  fireEvent.keyDown(hanging, { key: 'ArrowUp' })
  flush()
  fireEvent.keyDown(hanging, { key: ' ' })
  flush()
  await waitFor(() => expect(edited).toHaveLength(1))
  expect(
    JSON.parse(edited[0]!)['minecraft:block'].permutations.map(
      (permutation: { condition: string }) => permutation.condition
    )
  ).toEqual(["q.block_state('demo:hanging')", "q.block_state('demo:lit')"])
})

it('names a block in the Parts header by its identifier and file', () => {
  const exposed = {
    entity: () => null,
    entityOwnerPath: () => null,
    blockDocument: () => ({
      'minecraft:block': { description: { identifier: 'demo:lantern' } }
    }),
    blockFile: () => 'BP/blocks/lantern.json'
  }
  const api = {
    activeGeometry: () => ({ description: { identifier: 'geometry.lantern' } }),
    studioFocus: [() => 'model', vi.fn()],
    exposed: { hasPendingEdits: () => false }
  }
  render(() => (
    <ModelPartsTitle
      api={api as unknown as ModelController}
      preview={{ exposed } as unknown as ModelPreviewController}
    />
  ))
  expect(screen.getByText('demo:lantern')).toBeTruthy()
  expect(screen.getByText('lantern.json')).toBeTruthy()
  expect(screen.queryByText('Geometry only — nothing shows it')).toBeNull()
})

it('names the block that shows an opened geometry instead of offering a setup', () => {
  const exposed = {
    entity: () => null,
    entityResolved: () => true,
    geometryBlock: () => ({ path: 'BP/blocks/crate.json', identifier: 'demo:crate' }),
    setupSuggestions: async () => [],
    activeClips: () => [],
    entityOwnerPath: () => null,
    projectNamespace: () => 'demo',
    canWriteProject: () => true,
    blockDocument: () => null,
    blockFile: () => null
  }
  const api = {
    studioFocus: [() => 'model', vi.fn()],
    animationClips: { animationIds: [], animationDocument: null },
    animationPlayback: IDLE_PLAYBACK,
    activeGeometry: () => ({ description: { identifier: 'geometry.crate' }, bones: [] }),
    resolveTextureFilePath: () => null,
    texturePaths: [() => [], vi.fn()],
    texturePath: [() => null, vi.fn()],
    exposed: { hasPendingEdits: () => false }
  } as unknown as ModelController
  const preview = { exposed } as unknown as ModelPreviewController
  const selection = {
    look: () => null,
    controller: () => null,
    effect: () => null,
    notice: () => null
  } as unknown as PartsSelection
  render(() => (
    <>
      <ModelPartsTitle api={api} preview={preview} />
      <ModelParts
        api={api}
        preview={preview}
        selection={selection}
        heading={{ pickClip: vi.fn() } as unknown as InspectorHeading}
        openFile={vi.fn()}
      />
    </>
  ))
  expect(screen.getByText('demo:crate')).toBeTruthy()
  expect(screen.getByText('crate.json')).toBeTruthy()
  expect(screen.queryByText('Geometry only — nothing shows it')).toBeNull()
  expect(screen.queryByRole('group', { name: 'Set up entity, attachable or block' })).toBeNull()
})

function renderGeometrySetup(overrides: Record<string, unknown>) {
  const exposed = {
    entity: () => null,
    entityResolved: () => true,
    geometryBlock: () => null,
    activeClips: () => [],
    entityOwnerPath: () => null,
    projectNamespace: () => 'demo',
    canWriteProject: () => true,
    blockDocument: () => null,
    blockFile: () => null,
    setupSuggestions: vi.fn(async () => []),
    ...overrides
  }
  const api = {
    studioFocus: [() => 'model', vi.fn()],
    animationClips: { animationIds: [], animationDocument: null },
    animationPlayback: IDLE_PLAYBACK,
    activeGeometry: () => ({ description: { identifier: 'geometry.crate' }, bones: [] }),
    resolveTextureFilePath: () => null,
    texturePaths: [() => [], vi.fn()],
    texturePath: [() => null, vi.fn()],
    exposed: { hasPendingEdits: () => false }
  }
  const selection = {
    look: () => null,
    setLook: vi.fn(),
    controller: () => null,
    setController: vi.fn(),
    effect: () => null,
    setEffect: vi.fn(),
    notice: () => null,
    setNotice: vi.fn()
  }
  const openFile = vi.fn()
  render(() => (
    <ModelParts
      api={api as unknown as ModelController}
      preview={{ exposed } as unknown as ModelPreviewController}
      selection={selection}
      heading={{ pickClip: vi.fn() } as unknown as InspectorHeading}
      openFile={openFile}
    />
  ))
  const card = screen.getByRole('group', { name: 'Set up entity, attachable or block' })
  return { card, openFile }
}

it('offers a geometry nothing shows its own entity, named after the project and the model', async () => {
  const setupEntity = vi.fn(async () => ({
    entityPath: 'RP/entity/crate.entity.json',
    texturePath: null
  }))
  const { card } = renderGeometrySetup({ setupEntity })
  expect(
    (within(card).getByRole('combobox', { name: 'Identifier' }) as HTMLInputElement).value
  ).toBe('demo:crate')
  // No texture, so the test needs no canvas.
  fireEvent.click(within(card).getByRole('switch', { name: 'UV template texture' }))
  flush()
  fireEvent.click(within(card).getByRole('button', { name: 'Create entity' }))
  await waitFor(() =>
    expect(setupEntity).toHaveBeenCalledWith({
      identifier: 'demo:crate',
      geometryId: 'geometry.crate',
      animation: false,
      textureBytes: null
    })
  )
  await waitFor(() =>
    expect(screen.queryByRole('group', { name: 'Set up entity, attachable or block' })).toBeNull()
  )
})

it('sets a geometry up as a block and opens the block in Model Studio', async () => {
  const setupBlock = vi.fn(async () => ({
    blockPath: 'BP/blocks/crate.block.json',
    texturePath: null
  }))
  const { card, openFile } = renderGeometrySetup({ setupBlock })
  fireEvent.click(within(card).getByRole('radio', { name: 'Block' }))
  flush()
  // Blocks have no animation file to pick.
  expect(within(card).queryByRole('switch', { name: 'Animation file' })).toBeNull()
  fireEvent.click(within(card).getByRole('switch', { name: 'UV template texture' }))
  flush()
  fireEvent.click(within(card).getByRole('button', { name: 'Create block' }))
  await waitFor(() =>
    expect(setupBlock).toHaveBeenCalledWith({
      identifier: 'demo:crate',
      geometryId: 'geometry.crate',
      textureBytes: null
    })
  )
  await waitFor(() =>
    expect(openFile).toHaveBeenCalledWith('BP/blocks/crate.block.json', 'model-edit')
  )
})

it('sets a geometry up as an attachable with its item and opens it in Model Studio', async () => {
  const setupAttachable = vi.fn(async () => ({
    attachablePath: 'RP/attachables/crate.attachable.json',
    texturePath: null,
    itemPath: 'BP/items/crate.item.json'
  }))
  const { card, openFile } = renderGeometrySetup({
    setupAttachable,
    setupSuggestions: vi.fn(async (kind: string) =>
      kind === 'attachable' ? ['minecraft:stick'] : []
    )
  })
  fireEvent.click(within(card).getByRole('radio', { name: 'Attachable' }))
  flush()
  expect(within(card).getByRole('combobox', { name: 'Item identifier' })).toBeTruthy()
  expect(within(card).queryByRole('switch', { name: 'Animation file' })).toBeNull()
  // Items without an attachable are proposed; a vanilla one keeps its own item.
  fireEvent.click(within(card).getByRole('combobox', { name: 'Item identifier' }))
  fireEvent.click(await screen.findByRole('option', { name: 'minecraft:stick' }))
  flush()
  expect(within(card).queryByRole('switch', { name: 'Item in the behavior pack' })).toBeNull()
  fireEvent.click(within(card).getByRole('switch', { name: 'UV template texture' }))
  flush()
  fireEvent.click(within(card).getByRole('button', { name: 'Create attachable' }))
  await waitFor(() =>
    expect(setupAttachable).toHaveBeenCalledWith({
      identifier: 'minecraft:stick',
      geometryId: 'geometry.crate',
      item: false,
      textureBytes: null
    })
  )
  await waitFor(() =>
    expect(openFile).toHaveBeenCalledWith('RP/attachables/crate.attachable.json', 'model-edit')
  )
})

const pigWithSounds = () => ({
  definition: {
    description: {
      identifier: 'demo:pig',
      animations: { walk: 'animation.pig.walk', move: 'controller.animation.pig.move' },
      sound_effects: { step: 'mob.pig.step' }
    }
  }
})

it("adds a part from its group's header and plays a sound from its row", async () => {
  const playSound = vi.fn(async () => null)
  const { edited, exposed } = setup(PIG_CONTROLLERS, { entity: pigWithSounds, playSound })
  const sounds = screen.getByRole('group', { name: 'Sounds' })
  fireEvent.click(within(sounds).getByRole('button', { name: 'Add sound effect' }))
  await waitFor(() => expect(exposed.editEntity).toHaveBeenCalled())
  expect(JSON.parse(edited.at(-1)!)['minecraft:client_entity'].description.sound_effects).toEqual({
    sound: ''
  })
  // The controllers' header offers a new one, the ready-made ones and an existing one.
  fireEvent.click(screen.getByRole('button', { name: 'Add animation controller' }))
  const menu = await screen.findByRole('menu', { name: 'Add animation controller' })
  expect(
    within(menu)
      .getAllByRole('menuitem')
      .map(item => item.textContent)
  ).toEqual([
    expect.stringContaining('New animation controller'),
    expect.stringContaining('Walk/idle controller'),
    expect.stringContaining('Existing')
  ])
  fireEvent.keyDown(menu, { key: 'Escape' })
  // A sound's row plays it.
  fireEvent.contextMenu(within(sounds).getByRole('button', { name: /^step/ }))
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Play sound' }))
  await waitFor(() => expect(playSound).toHaveBeenCalledWith('mob.pig.step', expect.any(Function)))
})

it.each([
  ['its own file is open', 'RP/animations/pig.animation.json', []],
  [
    'another project file is open',
    'RP/animations/herd.animation.json',
    ['Clip in herd.animation.json']
  ],
  ['a vanilla file is open', '__vanilla__/resource/animations/pig.animation.json', []]
])('offers one way to add an animation to each file when %s', async (_, path, extra) => {
  setup(
    PIG_CONTROLLERS,
    {
      newPartTarget: () => ({
        path: 'RP/animations/pig.animation.json',
        base: 'animation.pig.idle'
      })
    },
    {},
    path
  )
  fireEvent.click(within(motion()).getByRole('button', { name: 'Add animation' }))
  const menu = await screen.findByRole('menu', { name: 'Add animation' })
  expect(
    within(menu)
      .getAllByRole('menuitem')
      .map(item => item.textContent)
  ).toEqual(['New animation', 'Existing…', ...extra].map(label => expect.stringContaining(label)))
})

it('marks the clips the timeline plays and Play runs, and stops the timeline’s', async () => {
  const stopAnimationClip = vi.fn()
  setup(
    PIG_CONTROLLERS,
    { activeClips: () => ['animation.pig.look'] },
    {
      playingAnimationIds: ['animation.pig.walk'],
      isClipMarkedPlaying: (id: string) => id === 'animation.pig.walk',
      stopAnimationClip
    }
  )
  const walk = within(motion()).getByRole('button', { name: /^walk/ })
  const look = within(motion()).getByRole('button', { name: /^look/ })
  expect(walk.textContent).toContain('Playing')
  expect(walk.getAttribute('aria-label') ?? walk.textContent).toMatch(/playing in the timeline/)
  expect(look.textContent).toContain('Running')
  fireEvent.click(screen.getByRole('button', { name: 'Stop every clip the timeline plays' }))
  expect(stopAnimationClip).toHaveBeenCalledWith('animation.pig.walk')
})

it('offers the first sound from an empty Sounds header', async () => {
  const silent = () => {
    const pig = pigWithSounds()
    return { definition: { description: { ...pig.definition.description, sound_effects: {} } } }
  }
  const { edited, exposed } = setup(PIG_CONTROLLERS, { entity: silent })
  // No sound yet, and still a header to add the first one.
  const sounds = screen.getByRole('group', { name: 'Sounds' })
  expect(sounds.querySelectorAll('[data-outline-item]')).toHaveLength(0)
  fireEvent.click(within(sounds).getByRole('button', { name: 'Add sound effect' }))
  await waitFor(() => expect(exposed.editEntity).toHaveBeenCalled())
  expect(JSON.parse(edited.at(-1)!)['minecraft:client_entity'].description.sound_effects).toEqual({
    sound: ''
  })
})

it('stops the sound that plays from its row', async () => {
  const stopSound = vi.fn()
  // A sound that plays offers Stop instead of Play.
  setup(PIG_CONTROLLERS, {
    entity: pigWithSounds,
    playingSound: () => 'mob.pig.step',
    stopSound
  })
  const step = within(screen.getByRole('group', { name: 'Sounds' })).getByRole('button', {
    name: /^step/
  })
  fireEvent.contextMenu(step)
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Stop sound' }))
  await waitFor(() => expect(stopSound).toHaveBeenCalled())
})

it('opens an animation controller in Flow from Behaviour', async () => {
  const { heading } = setup()
  const behaviour = screen.getByRole('group', { name: 'Behaviour' })
  fireEvent.contextMenu(within(behaviour).getByRole('button', { name: /^move/ }))
  flush()
  const menu = await screen.findByRole('menu', { name: 'Motion and behaviour actions' })
  fireEvent.click(within(menu).getByRole('menuitem', { name: 'Open in Flow' }))
  expect(heading.openController).toHaveBeenCalledWith(
    'controller.animation.pig.move',
    'clientAnimationController',
    'flow'
  )
})
