import { expect, it, vi } from 'vitest'
import { createUiExtensionHost, type ProjectFileHost } from '@salplabs/ide-extension-api'
import { bundledUiExtensions } from '../../app/extensions/bundledUi'
import COW from '../../../../crates/std/tests/build_import/fixtures/cow.bbmodel?raw'

const blockbench = bundledUiExtensions.find(item => item.manifest.id === 'blockbench')!
const MODEL = 'RP/models/entity/cow.bbmodel'

async function setup(existing: Record<string, string> = {}) {
  const stored = new Map<string, Uint8Array>(
    Object.entries({ [MODEL]: COW, ...existing }).map(([path, text]) => [
      path,
      new TextEncoder().encode(text)
    ])
  )
  const files = {
    icon: () => ({ icon: 'i-lucide-file' }),
    editText: vi.fn(async () => false),
    read: vi.fn(async (path: string) => stored.get(path) ?? null),
    write: vi.fn<ProjectFileHost['write']>(async writes => {
      for (const file of writes)
        stored.set(
          file.path,
          typeof file.content === 'string' ? new TextEncoder().encode(file.content) : file.content
        )
    }),
    remove: vi.fn(async (path: string) => {
      stored.delete(path)
    }),
    open: vi.fn(async () => {})
  }
  const host = createUiExtensionHost()
  host.bind({ showSidebar: () => true, files })
  host.install(blockbench.manifest, blockbench.activate)
  await host.enable('blockbench')
  // Answer the next question once it is asked.
  const answer = (confirmed: boolean, beforeAnswer?: () => void) =>
    vi.waitFor(() => {
      const ticket = host.getSnapshot().confirmation
      if (!ticket) throw new Error('No confirmation yet')
      beforeAnswer?.()
      host.resolveConfirmation(ticket.id, confirmed)
      return ticket
    })
  return { host, files, stored, answer }
}

it('unwraps a Blockbench project into pack files after confirmation', async () => {
  const { host, files, stored, answer } = await setup()
  const [action] = host.fileActionsFor(MODEL)
  expect(action?.title).toBe('Unwrap Blockbench Model')
  const running = host.runFileAction(action!.id, MODEL)
  const ticket = await answer(true)
  expect(ticket).toMatchObject({
    title: 'Unwrap cow.bbmodel?',
    confirmLabel: 'Unwrap',
    danger: false
  })
  await running
  expect(files.write.mock.calls[0]![0].map(file => file.path)).toEqual([
    'RP/models/entity/cow.geo.json',
    'RP/textures/entity/cow.png',
    'RP/animations/entity/cow.animation.json'
  ])
  expect(stored.has(MODEL)).toBe(false)
  expect(files.open).toHaveBeenCalledWith('RP/models/entity/cow.geo.json', {}, expect.anything())
})

it('opens a Blockbench project in Model Studio only after it is unwrapped', async () => {
  const { host, files, stored, answer } = await setup({ 'RP/textures/entity/cow.png': 'old' })
  expect(host.defaultFileOpener(MODEL)?.title).toBe('Model Studio')
  expect(host.defaultFileOpener('RP/models/entity/cow.geo.json')).toBeNull()

  const declined = host.openFile(host.defaultFileOpener(MODEL)!.id, MODEL)
  const ticket = await answer(false)
  expect(ticket).toMatchObject({ confirmLabel: 'Unwrap and Open', danger: true })
  expect(ticket.description).toContain('This replaces cow.png.')
  await declined
  expect(files.write).not.toHaveBeenCalled()
  expect(stored.has(MODEL)).toBe(true)

  const accepted = host.openFile(host.defaultFileOpener(MODEL)!.id, MODEL)
  await answer(true)
  await accepted
  expect(files.remove).toHaveBeenCalledWith(MODEL, expect.anything())
  expect(files.open).toHaveBeenCalledWith(
    'RP/models/entity/cow.geo.json',
    { with: 'model-edit' },
    expect.anything()
  )
})

it.each(['confirmation', 'publication'])('keeps a model edited during %s', async phase => {
  const { host, files, stored, answer } = await setup()
  const changed = new TextEncoder().encode(COW + '\n')
  const edit = () => stored.set(MODEL, changed)
  if (phase === 'publication') {
    const write = files.write.getMockImplementation()!
    files.write.mockImplementationOnce(async (...args) => {
      await write(...args)
      edit()
    })
  }
  const action = host.fileActionsFor(MODEL)[0]!
  const running = host.runFileAction(action.id, MODEL)
  const failed = expect(running).rejects.toThrow(/cow.bbmodel.*changed/i)
  await answer(true, phase === 'confirmation' ? edit : undefined)
  await failed
  expect(files.write).toHaveBeenCalledTimes(phase === 'confirmation' ? 0 : 1)
  expect(files.remove).not.toHaveBeenCalled()
  expect(files.open).not.toHaveBeenCalled()
  expect(stored.get(MODEL)).toBe(changed)
})

it('mirrors Molang returns on format 5 position and rotation axes', async () => {
  const keyframes = [
    { channel: 'position', data_points: [{ x: 'RETURN 2;', y: 'RETURN 2;' }] },
    {
      channel: 'rotation',
      data_points: [{ x: 'return(2);', y: 'v.x = 2; Return v.x;', z: 'return(2);' }]
    }
  ]
  const source = JSON.stringify({
    meta: { format_version: '5.0' },
    animations: [
      {
        name: 'walk',
        animators: {
          head: { keyframes },
          leg: {
            keyframes: [
              {
                channel: 'rotation',
                data_points: [{ x: "q.is_name_any('return 2')", y: 'v.return + 1' }]
              }
            ]
          }
        }
      }
    ]
  })
  const { host, stored, answer } = await setup({ [MODEL]: source })
  const running = host.runFileAction(host.fileActionsFor(MODEL)[0]!.id, MODEL)
  await answer(true)
  await running
  const json = new TextDecoder().decode(stored.get('RP/animations/entity/cow.animation.json'))
  const bones = JSON.parse(json).animations.walk.bones
  expect(bones.leg.rotation).toEqual(["-(q.is_name_any('return 2'))", '-(v.return + 1)', 0])
  expect(bones.head).toEqual({
    position: ['return -(2);', 'RETURN 2;', 0],
    rotation: ['return -((2));', 'v.x = 2; return -(v.x);', 'return(2);']
  })
})

it.each([
  ['return(q.is_alive) ? 0 : return 3;', 'return(q.is_alive) ? 0 : return -(3);'],
  ['q.is_alive ? RETURN 2 : RETURN 3;', 'q.is_alive ? RETURN 2 : RETURN 3;'],
  ['q.is_alive ? 2 : RETURN 3', '-(q.is_alive ? 2 : RETURN 3)'],
  ['v. return = 2; return v. return;', 'v. return = 2; return -(v. return);'],
  ["return q.is_name_any('Bob\\'s');", "return -(q.is_name_any('Bob\\'s'));"],
  ['RETURN.5;', 'return -(.5);']
])('exports a mirrored position from %s', async (x, expected) => {
  const { unwrapBBModel } = await import('../../../../extensions/blockbench/bbmodel')
  const head = { keyframes: [{ channel: 'position', data_points: [{ x }] }] }
  const source = JSON.stringify({
    meta: { format_version: '5.0' },
    animations: [{ name: 'walk', animators: { head } }]
  })
  const [output] = unwrapBBModel(MODEL, source)
  const [mirrored] = JSON.parse(String(output!.content)).animations.walk.bones.head.position
  expect(mirrored).toBe(expected)
})
