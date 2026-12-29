import { fireEvent, render } from '@solidjs/testing-library'
import { screen, waitFor } from '@testing-library/dom'
import { createSignal, flush } from 'solid-js'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createStudioFileHistory } from '~/features/model/studioFileHistory'
import { linkedFilesFixture } from '~/workbench/editor/linkedFilesTestFixtures'
import { ModelLogic } from './ModelLogic'
import type { ModelPreviewController } from './useModelRuntime'

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1200)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(800)
  // Only real pointers can be captured.
  vi.spyOn(HTMLElement.prototype, 'setPointerCapture').mockImplementation(() => {})
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
})
afterEach(() => {
  vi.restoreAllMocks()
})

const canvas = () => screen.getByRole('application', { name: 'Controller states' })
const cards = () =>
  [...canvas().querySelectorAll<HTMLElement>('.catena-card')].filter(
    card => card.style.display !== 'none'
  )
/** The card of a state, once it is drawn. */
const findCard = (name: string) =>
  waitFor(() => {
    const card = cards().find(card => card.querySelector('span')?.textContent === name)
    if (!card) throw new Error(`No card for ${name}`)
    return card
  })
/** Where something on a card is in the window. */
function pointOf(card: HTMLElement, x = 30, y = 10) {
  const placeOf = ({ style }: HTMLElement) => {
    // A second zero is left out.
    const [, left, top = 0] = /translate\(([^,)]+?)px(?:, ?([^,)]+?)px)?\)/.exec(style.transform)!
    return { left: Number(left), top: Number(top) }
  }
  const world = card.parentElement!
  const { left, top } = placeOf(card)
  const { left: dx, top: dy } = placeOf(world)
  const scale = Number(/scale\(([^)]+)\)/.exec(world.style.transform)![1])
  return { clientX: dx + (left + x) * scale, clientY: dy + (top + y) * scale }
}
function click(at: { clientX: number; clientY: number }) {
  fireEvent.pointerDown(canvas(), { button: 0, pointerId: 1, ...at })
  fireEvent.pointerUp(canvas(), { button: 0, pointerId: 1, ...at })
  flush()
}
function drag(
  from: { clientX: number; clientY: number },
  to: { clientX: number; clientY: number }
) {
  fireEvent.pointerDown(canvas(), { button: 0, pointerId: 1, ...from })
  fireEvent.pointerMove(canvas(), { pointerId: 1, ...to })
  fireEvent.pointerUp(canvas(), { button: 0, pointerId: 1, ...to })
  flush()
}

type Write = Parameters<ReturnType<typeof createStudioFileHistory>['write']>[1]
const writtenText = (source: string, change: Write) =>
  typeof change === 'string' ? change : change(source)

const controller = `{
  "format_version": "1.10.0",
  "animation_controllers": {
    "controller.animation.pig.move": {
      "states": {
        "default": { "animations": ["idle"], "transitions": [{ "walking": "query.modified_move_speed > 0.1" }] },
        "walking": { "animations": ["walk"], "transitions": [{ "default": "query.modified_move_speed < 0.1" }] }
      }
    }
  }
}`

it('shows a controller as a live state graph and writes edits back to its file', async () => {
  const written: [string, string][] = []
  const reload = vi.fn(async () => undefined)
  const active = vi.fn()
  const exposed = {
    entity: () => ({
      definition: { description: {}, controllers: { 'controller.animation.pig.move': {} } }
    }),
    setPlayActive: active,
    controllerFile: async () => 'RP/animation_controllers/pig.json',
    readProjectText: async (path: string) => {
      if (path === 'RP/animation_controllers/pig.json') return controller
      throw new Error('missing')
    },
    canWriteProject: () => true,
    filesRevision: () => 0,
    writeProjectText: async (path: string, change: Write) => {
      written.push([path, writtenText(controller, change)])
    },
    reloadEntity: reload,
    controllerStates: () => ({ 'controller.animation.pig.move': 'default' }),
    controllerTransitions: () => [
      { target: 'walking', condition: 'query.modified_move_speed > 0.1', value: 0 }
    ]
  }
  const view = render(() => (
    <ModelLogic preview={{ exposed } as unknown as ModelPreviewController} />
  ))
  await findCard('walking')
  // The state the entity is in now is marked.
  const card = await findCard('default')
  await waitFor(() => expect(card.textContent).toContain('now'))
  expect(card.textContent).toContain('q.modified_move_speed > 0.1walking')
  click(pointOf(card))
  const condition = await screen.findByRole('textbox', { name: 'Condition for walking' })
  fireEvent.input(condition, { target: { value: 'query.is_moving' } })
  flush()
  fireEvent.blur(condition)
  await waitFor(() => expect(written).toHaveLength(1))
  expect(written[0]![0]).toBe('RP/animation_controllers/pig.json')
  expect(written[0]![1]).toContain('{ "walking": "query.is_moving" }')
  expect(reload).toHaveBeenCalled()

  view.unmount()
  // Only Play runs the entity. The graph reads it.
  expect(active).not.toHaveBeenCalled()
})

it('edits the file as it is now, and keeps layout moves out of undo', async () => {
  let disk = controller
  const written: [string, string][] = []
  const sidecar: string[] = []
  const exposed = {
    entity: () => ({
      definition: { description: {}, controllers: { 'controller.animation.pig.move': {} } }
    }),
    controllerFile: async () => 'RP/animation_controllers/pig.json',
    readProjectText: async (path: string) => {
      if (path === 'RP/animation_controllers/pig.json') return disk
      throw new Error('missing')
    },
    canWriteProject: () => true,
    filesRevision: () => 0,
    writeProjectText: async (path: string, change: Write) => {
      const text = writtenText(disk, change)
      written.push([path, text])
      disk = text
    },
    updateProjectSidecar: async (path: string) => {
      sidecar.push(path)
    },
    reloadEntity: async () => undefined,
    controllerStates: () => ({}),
    controllerTransitions: () => []
  }
  render(() => <ModelLogic preview={{ exposed } as unknown as ModelPreviewController} />)
  const state = await findCard('default')
  // Undo or another editor changes the file after the graph read it.
  disk = disk.replace('query.modified_move_speed < 0.1', 'query.is_resting')

  // Dragging a state saves the layout outside the undo history.
  const from = pointOf(state)
  drag(from, { clientX: from.clientX + 70, clientY: from.clientY + 50 })
  await waitFor(() => expect(sidecar).toContain('salp/controller-layouts.json'))
  expect(written).toHaveLength(0)

  const condition = await screen.findByRole('textbox', { name: 'Condition for walking' })
  fireEvent.input(condition, { target: { value: 'query.is_moving' } })
  flush()
  fireEvent.blur(condition)
  await waitFor(() => expect(written).toHaveLength(1))
  expect(written[0]![1]).toContain('query.is_moving')
  expect(written[0]![1]).toContain('query.is_resting')
})

async function openStateEditor(access?: {
  entity?: () => unknown
  readProjectText: (path: string) => Promise<string>
  writeProjectText: (path: string, text: Write) => Promise<void>
}) {
  let disk = controller.replace(
    '["idle"]',
    '[{ "idle": 0.5 }], "on_entry": "v.a = 1;", "on_exit": "v.a = 0;"'
  )
  const writeProjectText = vi.fn(async (_file: string, change: Write) => {
    disk = writtenText(disk, change)
  })
  const exposed = {
    entity: () => ({ definition: { controllers: { 'controller.animation.pig.move': {} } } }),
    controllerFile: async () => 'pig.json',
    readProjectText: async (file: string) => (file === 'pig.json' ? disk : '{}'),
    writeProjectText,
    updateProjectSidecar: async () => undefined,
    ...access,
    filesRevision: () => 0,
    canWriteProject: () => true,
    controllerStates: () => ({}),
    reloadEntity: async () => undefined
  }
  const view = render(() => (
    <ModelLogic preview={{ exposed } as unknown as ModelPreviewController} />
  ))
  const select = async (name: string) => {
    click(pointOf(await findCard(name)))
  }
  await select('default')
  return {
    view,
    select,
    writeProjectText,
    states: () => JSON.parse(disk).animation_controllers['controller.animation.pig.move'].states
  }
}

it('adds, redirects and removes transitions with wires', async () => {
  const f = await openStateEditor()
  const targets = (name: string) =>
    f.states()[name].transitions.map((entry: object) => Object.keys(entry)[0])
  const right = 260
  // Pins are at the edge of the card: that of the header, and one per row with a transition.
  drag(pointOf(await findCard('default'), right, 15), pointOf(await findCard('walking')))
  await waitFor(() => expect(targets('default')).toEqual(['walking', 'walking']))
  // Row 1 is its animation, and row 2 its only transition.
  drag(pointOf(await findCard('walking'), right, 63), pointOf(await findCard('walking')))
  await waitFor(() => expect(targets('walking')).toEqual(['walking']))
  expect(f.states().walking.transitions[0].walking).toBe('query.modified_move_speed < 0.1')
  click(pointOf(await findCard('walking'), 100, 63))
  fireEvent.keyDown(canvas(), { key: 'Delete' })
  await waitFor(() => expect(targets('walking')).toEqual([]))
  fireEvent.keyDown(canvas(), { key: 'Escape' })
  // A wire that ends on the canvas leads to a new state.
  drag(pointOf(await findCard('default'), right, 15), { clientX: 700, clientY: 780 })
  await waitFor(() => expect(Object.keys(f.states())).toContain('state_1'))
  expect(targets('default')).toContain('state_1')
  await screen.findByRole('textbox', { name: 'State name' })
  fireEvent.click(screen.getByRole('button', { name: 'Remove state state_1' }))
  await waitFor(() => expect(Object.keys(f.states())).toEqual(['default', 'walking']))
  expect(targets('default')).toEqual(['walking', 'walking'])
  f.view.unmount()
})

it.each(['Animations', 'On entry', 'On exit'])(
  'does not rewrite an untouched %s field',
  async label => {
    const f = await openStateEditor()
    try {
      const field = await screen.findByRole('textbox', { name: label })
      field.focus()
      field.blur()
      await Promise.resolve()
      await Promise.resolve()
      expect(f.writeProjectText).not.toHaveBeenCalled()
    } finally {
      f.view.unmount()
    }
  }
)

it.each([
  ['Animations', 'animations', 'run'],
  ['On entry', 'on_entry', 'v.a = 2;'],
  ['On exit', 'on_exit', 'v.a = 3;']
])('saves %s on its original state when selecting another node', async (label, key, value) => {
  const f = await openStateEditor()
  try {
    const field = await screen.findByRole('textbox', { name: label })
    field.focus()
    fireEvent.input(field, { target: { value } })
    flush()
    await f.select('walking')
    field.blur()
    await waitFor(() => expect(f.states().default[key]).toEqual([value]))
    expect(f.states().walking).toEqual({
      animations: ['walk'],
      transitions: [{ default: 'query.modified_move_speed < 0.1' }]
    })
  } finally {
    f.view.unmount()
  }
})

it('applies two quick state changes against the latest queued controller source', async () => {
  const project = linkedFilesFixture({ 'pig.json': controller, 'other.json': '{}' })
  const wait = Promise.withResolvers<void>()
  const history = createStudioFileHistory(() => ({
    files: project.files,
    exists: async () => true,
    readText: project.live,
    readBytes: async () => new Uint8Array(),
    createText: async () => {},
    settle: () => wait.promise
  }))
  const blocked = history.write('other.json', '{}')
  const writeProjectText = vi.fn(history.write)
  const f = await openStateEditor({
    writeProjectText,
    readProjectText: async path => (path === 'pig.json' ? project.live(path) : '{}')
  })
  try {
    const animations = await screen.findByRole('textbox', { name: 'Animations' })
    animations.focus()
    fireEvent.input(animations, { target: { value: 'run' } })
    flush()
    await f.select('walking')
    const entry = await screen.findByRole('textbox', { name: 'On entry' })
    entry.focus()
    fireEvent.input(entry, { target: { value: 'v.a = 1;' } })
    flush()
    await f.select('default')
    await waitFor(() => expect(writeProjectText).toHaveBeenCalledTimes(2))
    wait.resolve()
    await blocked
    await Promise.all(writeProjectText.mock.results.map(call => call.value))
    const states = JSON.parse(await project.live('pig.json')).animation_controllers[
      'controller.animation.pig.move'
    ].states
    expect(states.walking.on_entry).toEqual(['v.a = 1;'])
    expect(states.default.animations).toEqual(['run'])
  } finally {
    wait.resolve()
    f.view.unmount()
    project.release()
  }
})

async function pendingStateEditor(target = 'default', condition = 'query.is_resting') {
  let disk = controller.replace('> 0.1" }]', `> 0.1" }, { "${target}": "${condition}" }]`)
  const hold = Promise.withResolvers<void>()
  const writeProjectText = vi.fn(async (_file: string, change: Write) => {
    disk = writtenText(disk, change)
    await hold.promise
  })
  const f = await openStateEditor({
    writeProjectText,
    readProjectText: async path => (path === 'pig.json' ? disk : '{}')
  })
  const settle = async () => {
    hold.resolve()
    await Promise.all(writeProjectText.mock.results.map(call => call.value))
    flush()
  }
  return {
    ...f,
    settle,
    started: () => waitFor(() => expect(writeProjectText).toHaveBeenCalledOnce()),
    saved: () =>
      JSON.parse(disk).animation_controllers['controller.animation.pig.move'].states.default
  }
}

it.each(['sprint', 'idle'])(
  'keeps a second animation edit to %s while the first is settling',
  async value => {
    const f = await pendingStateEditor()
    try {
      const field = await screen.findByRole('textbox', { name: 'Animations' })
      field.focus()
      fireEvent.input(field, { target: { value: 'run' } })
      flush()
      field.blur()
      await f.started()
      flush()
      field.focus()
      fireEvent.input(field, { target: { value } })
      flush()
      if (value === 'idle') field.blur()
      await f.settle()
      field.blur()
      await f.settle()
      expect(f.saved().animations).toEqual([value])
    } finally {
      await f.settle()
      f.view.unmount()
    }
  }
)

it.each([
  ['default', 'query.is_resting'],
  ['walking', 'query.is_resting'],
  ['walking', 'query.modified_move_speed > 0.1']
])(
  'does not remove the next transition to %s (%s) when clicking remove twice before settlement',
  async (target, condition) => {
    const f = await pendingStateEditor(target, condition)
    try {
      const button = (
        await screen.findAllByRole('button', { name: 'Remove transition to walking' })
      )[0]!
      fireEvent.click(button)
      await f.started()
      flush()
      if (button.isConnected) fireEvent.click(button)
      await f.settle()
      expect(f.saved().transitions).toEqual([{ [target]: condition }])
    } finally {
      await f.settle()
      f.view.unmount()
    }
  }
)

it('refuses to remove a different transition after a queued reorder', async () => {
  const walking = '{ "walking": "query.modified_move_speed > 0.1" }'
  const other = '{ "default": "query.is_resting" }'
  const shown = controller.replace(walking, walking + ', ' + other)
  const reordered = controller.replace(walking, other + ', ' + walking)
  let disk = reordered
  const writeProjectText = vi.fn(async (_path: string, change: Write) => {
    disk = writtenText(disk, change)
  })
  const f = await openStateEditor({ readProjectText: async () => shown, writeProjectText })
  try {
    fireEvent.click(await screen.findByRole('button', { name: 'Remove transition to walking' }))
    await waitFor(() => expect(writeProjectText).toHaveBeenCalledOnce())
    expect(disk).toBe(reordered)
  } finally {
    f.view.unmount()
  }
})

it('preserves active typing when a previous write fails', async () => {
  const write = Promise.withResolvers<void>()
  const f = await openStateEditor({
    readProjectText: async () => controller,
    writeProjectText: () => write.promise
  })
  try {
    const field = (await screen.findByRole('textbox', {
      name: 'Animations'
    })) as HTMLTextAreaElement
    field.focus()
    fireEvent.input(field, { target: { value: 'run' } })
    flush()
    field.blur()
    flush()
    field.focus()
    fireEvent.input(field, { target: { value: 'sprint' } })
    flush()
    write.reject(new Error('Could not write'))
    await screen.findByText('Could not write')
    expect(field.value).toBe('sprint')
  } finally {
    f.view.unmount()
  }
})

it('does not reapply a normalized animation draft on blur after undo', async () => {
  let disk = controller
  const [revision, setRevision] = createSignal(0)
  const f = await openStateEditor({
    entity: () => ({
      revision: revision(),
      definition: { controllers: { 'controller.animation.pig.move': {} } }
    }),
    readProjectText: async () => disk,
    writeProjectText: async (_path, change) => {
      disk = writtenText(disk, change)
    }
  })
  try {
    const field = (await screen.findByRole('textbox', {
      name: 'Animations'
    })) as HTMLTextAreaElement
    field.focus()
    fireEvent.input(field, { target: { value: 'run\n' } })
    flush()
    field.blur()
    await waitFor(() => expect(disk).toContain('"run"'))
    disk = controller
    setRevision(1)
    flush()
    const card = await findCard('default')
    await waitFor(() => expect(card.textContent).toContain('idle'))
    field.focus()
    field.blur()
    await Promise.resolve()
    expect(disk).toBe(controller)
  } finally {
    f.view.unmount()
  }
})

it('preserves active transition typing during rollback of an animation edit', async () => {
  const write = Promise.withResolvers<void>()
  const f = await openStateEditor({
    readProjectText: async () => controller,
    writeProjectText: () => write.promise
  })
  try {
    const field = await screen.findByRole('textbox', { name: 'Animations' })
    field.focus()
    fireEvent.input(field, { target: { value: 'run' } })
    flush()
    field.blur()
    flush()
    const condition = () =>
      screen.getByRole('textbox', { name: 'Condition for walking' }) as HTMLInputElement
    condition().focus()
    fireEvent.input(condition(), { target: { value: 'query.is_resting' } })
    flush()
    write.reject(new Error('Could not write'))
    await screen.findByText('Could not write')
    expect(condition().value).toBe('query.is_resting')
  } finally {
    f.view.unmount()
  }
})

it('does not apply an active draft to another transition with the same target after undo', async () => {
  const walking = '{ "walking": "query.modified_move_speed > 0.1" }'
  const other = '{ "walking": "query.is_resting" }'
  let disk = controller.replace(walking, walking + ', ' + other)
  const reordered = controller.replace(walking, other + ', ' + walking)
  const [revision, setRevision] = createSignal(0)
  const f = await openStateEditor({
    entity: () => ({
      revision: revision(),
      definition: { controllers: { 'controller.animation.pig.move': {} } }
    }),
    readProjectText: async () => disk,
    writeProjectText: async (_path, change) => {
      disk = writtenText(disk, change)
    }
  })
  try {
    const fields = () =>
      screen.getAllByRole('textbox', { name: 'Condition for walking' }) as HTMLInputElement[]
    const field = fields()[0]!
    field.focus()
    fireEvent.input(field, { target: { value: 'query.is_moving' } })
    flush()
    disk = reordered
    setRevision(1)
    flush()
    await waitFor(() => expect(fields()[1]!.value).toBe('query.modified_move_speed > 0.1'))
    field.blur()
    flush()
    expect(disk).toBe(reordered)
  } finally {
    f.view.unmount()
  }
})

it.each([false, true])(
  'keeps new condition typing when the submitted condition fails (duplicate target %s)',
  async duplicate => {
    const source = duplicate
      ? controller.replace('> 0.1" }]', '> 0.1" }, { "walking": "query.is_resting" }]')
      : controller
    const write = Promise.withResolvers<void>()
    const f = await openStateEditor({
      readProjectText: async () => source,
      writeProjectText: () => write.promise
    })
    try {
      const field = () =>
        screen.getAllByRole('textbox', { name: 'Condition for walking' })[0] as HTMLInputElement
      field().focus()
      fireEvent.input(field(), { target: { value: 'query.is_moving' } })
      flush()
      field().blur()
      flush()
      field().focus()
      fireEvent.input(field(), { target: { value: 'query.is_sprinting' } })
      flush()
      write.reject(new Error('Could not write'))
      await screen.findByText('Could not write')
      expect(field().value).toBe('query.is_sprinting')
    } finally {
      f.view.unmount()
    }
  }
)

it('restores saved values after two queued writes fail', async () => {
  const write = Promise.withResolvers<void>()
  const f = await openStateEditor({
    readProjectText: async () => controller,
    writeProjectText: () => write.promise
  })
  try {
    for (const [name, value] of [
      ['Animations', 'run'],
      ['On entry', 'v.a = 1;']
    ] as const) {
      const field = screen.getByRole('textbox', { name })
      field.focus()
      fireEvent.input(field, { target: { value } })
      flush()
      field.blur()
      flush()
    }
    write.reject(new Error('Could not write'))
    await screen.findByText('Could not write')
    await waitFor(() =>
      expect(
        (screen.getByRole('textbox', { name: 'Animations' }) as HTMLTextAreaElement).value
      ).toBe('idle')
    )
  } finally {
    f.view.unmount()
  }
})

it('keeps the active condition when removing a different row fails', async () => {
  const source = controller.replace('> 0.1" }]', '> 0.1" }, { "default": "query.is_resting" }]')
  const write = Promise.withResolvers<void>()
  const f = await openStateEditor({
    readProjectText: async () => source,
    writeProjectText: () => write.promise
  })
  try {
    fireEvent.click(screen.getByRole('button', { name: 'Remove transition to default' }))
    flush()
    const field = () =>
      screen.getByRole('textbox', { name: 'Condition for walking' }) as HTMLInputElement
    field().focus()
    fireEvent.input(field(), { target: { value: 'query.is_sprinting' } })
    flush()
    write.reject(new Error('Could not write'))
    await screen.findByText('Could not write')
    expect(field().value).toBe('query.is_sprinting')
  } finally {
    f.view.unmount()
  }
})

it('reports a rejected transition even if a later animation edit succeeds', async () => {
  const shown = controller.replace('> 0.1" }]', '> 0.1" }, { "default": "query.is_resting" }]')
  let disk = controller.replace('[{ "walking":', '[{ "default": "query.is_resting" }, { "walking":')
  const wait = Promise.withResolvers<void>()
  const f = await openStateEditor({
    readProjectText: async () => shown,
    writeProjectText: async (_path, change) => {
      await wait.promise
      disk = writtenText(disk, change)
    }
  })
  try {
    for (const [name, value] of [
      ['Condition for walking', 'query.is_sprinting'],
      ['Animations', 'run']
    ] as const) {
      const field = screen.getByRole('textbox', { name })
      field.focus()
      fireEvent.input(field, { target: { value } })
      flush()
      field.blur()
      flush()
    }
    wait.resolve()
    await waitFor(() => expect(disk).toContain('"run"'))
    await screen.findByText('The transition changed before it could be edited.')
  } finally {
    wait.resolve()
    f.view.unmount()
  }
})

it.each(['query.is_resting', 'query.modified_move_speed > 0.1'])(
  'keeps the surviving condition %s on its original row when removal rolls back',
  async condition => {
    const source = controller.replace('> 0.1" }]', `> 0.1" }, { "walking": "${condition}" }]`)
    const hold = Promise.withResolvers<void>()
    let disk = source
    const f = await openStateEditor({
      readProjectText: async () => disk,
      writeProjectText: async (_path, change) => {
        const next = writtenText(disk, change)
        if (!next.includes('query.is_sprinting')) await hold.promise
        disk = next
      }
    })
    try {
      fireEvent.click(screen.getAllByRole('button', { name: 'Remove transition to walking' })[0]!)
      flush()
      const fields = () =>
        screen.getAllByRole('textbox', { name: 'Condition for walking' }) as HTMLInputElement[]
      const field = fields()[0]!
      field.focus()
      fireEvent.input(field, { target: { value: 'query.is_sprinting' } })
      flush()
      hold.reject(new Error('Could not write'))
      await waitFor(() => expect(fields()).toHaveLength(2))
      expect(fields()[1]!.value).toBe('query.is_sprinting')
      fields()[1]!.blur()
      flush()
      await waitFor(() => expect(disk).toContain('"query.is_sprinting"'))
      expect(
        JSON.parse(disk).animation_controllers['controller.animation.pig.move'].states.default
          .transitions
      ).toEqual([{ walking: 'query.modified_move_speed > 0.1' }, { walking: 'query.is_sprinting' }])
    } finally {
      f.view.unmount()
    }
  }
)

it('does not write a draft through an undo that restores an equally displayed transition', async () => {
  let disk = controller.replace('"query.modified_move_speed > 0.1"', '"true"')
  const restored = disk.replace(
    '[{ "walking": "true" }]',
    '[{ "walking": true }, { "walking": "true" }]'
  )
  const [revision, setRevision] = createSignal(0)
  const f = await openStateEditor({
    entity: () => ({
      revision: revision(),
      definition: { controllers: { 'controller.animation.pig.move': {} } }
    }),
    readProjectText: async () => disk,
    writeProjectText: async (_path, change) => {
      disk = writtenText(disk, change)
    }
  })
  try {
    const field = screen.getByRole('textbox', { name: 'Condition for walking' })
    field.focus()
    fireEvent.input(field, { target: { value: 'query.is_sprinting' } })
    flush()
    disk = restored
    setRevision(1)
    flush()
    await waitFor(() =>
      expect(screen.getAllByRole('textbox', { name: 'Condition for walking' })).toHaveLength(2)
    )
    field.blur()
    flush()
    expect(disk).toBe(restored)
  } finally {
    f.view.unmount()
  }
})

it('reports a write rejected after a refresh of the same controller', async () => {
  const hold = Promise.withResolvers<void>()
  const [revision, setRevision] = createSignal(0)
  const f = await openStateEditor({
    entity: () => ({
      revision: revision(),
      definition: { controllers: { 'controller.animation.pig.move': {} } }
    }),
    readProjectText: async () => controller,
    writeProjectText: () => hold.promise
  })
  try {
    const field = screen.getByRole('textbox', { name: 'Animations' })
    field.focus()
    fireEvent.input(field, { target: { value: 'run' } })
    flush()
    field.blur()
    flush()
    setRevision(1)
    flush()
    await waitFor(() => expect((field as HTMLTextAreaElement).value).toBe('idle'))
    hold.reject(new Error('Could not write'))
    await screen.findByText('Could not write')
  } finally {
    f.view.unmount()
  }
})

it('failed move preserves typing on the moved transition', async () => {
  const source = controller.replace('> 0.1" }]', '> 0.1" }, { "default": "query.is_resting" }]')
  const hold = Promise.withResolvers<void>()
  const write = vi.fn(() => hold.promise)
  const f = await openStateEditor({
    readProjectText: async () => source,
    writeProjectText: write
  })
  try {
    fireEvent.click(screen.getByRole('button', { name: 'Try walking later' }))
    await waitFor(() => expect(write).toHaveBeenCalledOnce())
    flush()
    const field = () =>
      screen.getByRole('textbox', { name: 'Condition for walking' }) as HTMLInputElement
    field().focus()
    fireEvent.input(field(), { target: { value: 'query.is_sprinting' } })
    flush()
    hold.reject(new Error('Could not write'))
    await screen.findByText('Could not write')
    await Promise.resolve()
    flush()
    expect(field().value).toBe('query.is_sprinting')
  } finally {
    f.view.unmount()
  }
})

it('blur before rollback of removing the first of two equally displayed rows', async () => {
  let disk = controller.replace(
    '{ "walking": "query.modified_move_speed > 0.1" }',
    '{ "walking": true }, { "walking": "true" }'
  )
  const hold = Promise.withResolvers<void>()
  let call = 0
  const write = vi.fn(async (_path: string, change: Write) => {
    if (++call === 1) return hold.promise
    await hold.promise.catch(() => {})
    disk = writtenText(disk, change)
  })
  const f = await openStateEditor({
    readProjectText: async () => disk,
    writeProjectText: write
  })
  try {
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove transition to walking' })[0]!)
    await waitFor(() =>
      expect(screen.getAllByRole('textbox', { name: 'Condition for walking' })).toHaveLength(1)
    )
    const field = screen.getByRole('textbox', { name: 'Condition for walking' })
    field.focus()
    fireEvent.input(field, { target: { value: 'query.is_sprinting' } })
    flush()
    field.blur()
    flush()
    await waitFor(() => expect(write).toHaveBeenCalledTimes(2))
    hold.reject(new Error('Could not write'))
    await Promise.allSettled(write.mock.results.map(call => call.value))
    flush()
    expect(
      JSON.parse(disk).animation_controllers['controller.animation.pig.move'].states.default
        .transitions[0]
    ).toEqual({ walking: true })
  } finally {
    f.view.unmount()
  }
})

it('real undo swaps two identically displayed conditions', async () => {
  const prior = controller.replace(
    '{ "walking": "query.modified_move_speed > 0.1" }',
    '{ "walking": true }, { "walking": "true" }'
  )
  const after = prior.replace(
    '{ "walking": true }, { "walking": "true" }',
    '{ "walking": "true" }, { "walking": true }'
  )
  const project = linkedFilesFixture({ 'pig.json': prior })
  const history = createStudioFileHistory(() => ({
    files: project.files,
    exists: async () => true,
    readText: project.live,
    readBytes: async () => new Uint8Array(),
    createText: async () => {}
  }))
  await history.write('pig.json', after)
  const [revision, setRevision] = createSignal(0)
  const read = vi.fn(async (path: string) => (path === 'pig.json' ? project.live(path) : '{}'))
  const write = vi.fn(history.write)
  const f = await openStateEditor({
    entity: () => ({
      revision: revision(),
      definition: { controllers: { 'controller.animation.pig.move': {} } }
    }),
    readProjectText: read,
    writeProjectText: write
  })
  try {
    const field = screen.getAllByRole('textbox', { name: 'Condition for walking' })[0]!
    field.focus()
    fireEvent.input(field, { target: { value: 'query.is_sprinting' } })
    flush()
    read.mockClear()
    expect(await history.undo()).toBe('done')
    expect(await project.live('pig.json')).toBe(prior)
    setRevision(1)
    flush()
    await waitFor(() => expect(read).toHaveBeenCalledWith('pig.json'))
    await Promise.all(read.mock.results.map(call => call.value))
    await Promise.resolve()
    flush()
    field.blur()
    flush()
    await Promise.resolve()
    await Promise.all(write.mock.results.map(call => call.value))
    expect(
      JSON.parse(await project.live('pig.json')).animation_controllers[
        'controller.animation.pig.move'
      ].states.default.transitions[0]
    ).toEqual({ walking: true })
  } finally {
    f.view.unmount()
    project.release()
  }
})

it.each([
  ['Try walking later', 'default'],
  ['Remove transition to walking', 'default'],
  ['Try walking later', 'walking'],
  ['Remove transition to walking', 'walking']
] as const)(
  'preserves typing across rollback of %s after reopening %s',
  async (action, reopened) => {
    let disk = controller.replace('> 0.1" }]', '> 0.1" }, { "default": "query.is_resting" }]')
    const hold = Promise.withResolvers<void>()
    const f = await openStateEditor({
      readProjectText: async () => disk,
      writeProjectText: async (_path, change) => {
        const next = writtenText(disk, change)
        if (!next.includes('query.is_sprinting')) await hold.promise
        disk = next
      }
    })
    try {
      fireEvent.click(screen.getByRole('button', { name: action }))
      flush()
      click({ clientX: 2, clientY: 2 })
      expect(screen.queryByRole('textbox', { name: 'Condition for default' })).toBeNull()
      await f.select(reopened)
      const field = screen.getByRole('textbox', { name: 'Condition for default' })
      field.focus()
      fireEvent.input(field, { target: { value: 'query.is_sprinting' } })
      flush()
      hold.reject(new Error('Could not write'))
      await screen.findByText('Could not write')
      await Promise.resolve()
      flush()
      field.blur()
      flush()
      const states = JSON.parse(disk).animation_controllers['controller.animation.pig.move'].states
      expect(states[reopened].transitions).toEqual(
        reopened === 'default'
          ? [{ walking: 'query.modified_move_speed > 0.1' }, { default: 'query.is_sprinting' }]
          : [{ default: 'query.is_sprinting' }]
      )
    } finally {
      hold.resolve()
      f.view.unmount()
    }
  }
)
