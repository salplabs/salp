import { editorServices } from '../../../test/editorServices'
import { expect, it, vi } from 'vitest'
import {
  AnimationEditingSession,
  animationEvents,
  parseAnimationDocument,
  parseGeometryDocument,
  setBoneKeyframeTransformChannel,
  serializeAnimationDocument
} from '@salplabs/editor-model'
import { createKeyCommands } from './runtime/animation/keyCommands'
import { createModelEditTab } from './modelContracts'
import { createModelEditSetup } from './modelSessions'
import type { ModelResource } from './modelEditorResource'
import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'

it('uses the existing combined resource history for animation and geometry commands', async () => {
  const geometryPath = 'RP/models/test.geo.json'
  const animationPath = 'RP/animations/test.animation.json'
  const geometrySource =
    '{"format_version":"1.12.0","minecraft:geometry":[{"description":{"identifier":"geometry.test"},"bones":[]}]}'
  const animationSource = '{"format_version":"1.8.0","animations":{"idle":{"bones":{}}}}'
  const disk = new Map([
    [geometryPath, geometrySource],
    [animationPath, animationSource]
  ])
  const resources = new EditorResourceRegistry(
    editorServices({
      readExternalText: async path => disk.get(path)!,
      parseJsonc: JSON.parse
    })
  )
  const setup = createModelEditSetup({
    tab: createModelEditTab({ path: geometryPath, animationPath }),
    resources
  })
  const model = setup.resources[0]!.resource as ModelResource
  let live = await parseAnimationDocument(animationSource)
  await model.load({
    geometry: parseGeometryDocument(JSON.parse(geometrySource)),
    geometrySourceSnapshot: geometrySource,
    geometryPath,
    animation: live,
    animationSourceSnapshot: animationSource,
    animationPath,
    animationDirty: false,
    locks: {},
    selection: { geometry: 0, bone: null, cube: null, locator: null, face: 'north' }
  })
  let publication: Promise<boolean> | undefined
  const session = new AnimationEditingSession({
    capture: () => {
      const document = live
      return { document, animationId: 'idle', isCurrent: () => live === document }
    },
    apply: next => {
      live = next
      publication = model.commit({
        ...model.snapshot().value!,
        animation: next,
        animationDirty: true,
        animationSourceSnapshot: serializeAnimationDocument(next)
      })
    },
    undo: async () => {
      await model.undo()
      live = model.snapshot().value!.animation!
    },
    redo: async () => {
      await model.redo()
      live = model.snapshot().value!.animation!
    }
  })
  try {
    expect(session.editEvent({ track: 'timeline', time: 1, value: 'event' }, null).status).toBe(
      'changed'
    )
    await publication
    const editedSource = geometrySource.replace('geometry.test', 'geometry.changed')
    await model.commit({
      ...model.snapshot().value!,
      geometry: parseGeometryDocument(JSON.parse(editedSource)),
      geometrySourceSnapshot: editedSource
    })
    await session.undo()
    expect(model.snapshot().value!.geometrySourceSnapshot).toBe(geometrySource)
    expect(animationEvents(live.animations.idle!)).toHaveLength(1)
    await session.undo()
    expect(animationEvents(live.animations.idle!)).toEqual([])
    await session.redo()
    expect(animationEvents(live.animations.idle!)).toEqual([
      { track: 'timeline', time: 1, value: 'event' }
    ])
  } finally {
    resources.clear()
  }
})

it('keeps the selection on a rounded drag destination for the next transform', async () => {
  const doc = await parseAnimationDocument(
    JSON.stringify({
      animations: {
        idle: { animation_length: 0.132, bones: { root: { position: { '0': [1, 0, 0] } } } }
      }
    })
  )
  const replace = vi.fn()
  const select = vi.fn()
  const seek = vi.fn()
  const marker = vi.fn()
  const commands = createKeyCommands(
    { isElementLocked: () => false, emitState: vi.fn() } as never,
    {
      clock: { setAnimateTime: seek },
      keys: {
        setTime: select,
        marker: () => ({ time: 0, channel: 'position', bones: ['root'] }),
        setMarker: marker
      },
      animation: {
        selected: () => ({ id: 'idle', clip: doc.animations.idle! }),
        replaceClip: replace
      }
    } as never
  )
  commands.moveKeys({ from: 0, to: 0.132 })
  const clip = replace.mock.calls[0]![1]
  const result = setBoneKeyframeTransformChannel(
    clip,
    'root',
    select.mock.calls[0]![0],
    'position',
    [2, 0, 0]
  )
  expect(result.clip.bones.root?.position).toEqual({ '0.13': [2, 0, 0] })
  expect(seek).toHaveBeenCalledWith(0.13)
  expect(marker).toHaveBeenCalledWith(expect.objectContaining({ time: 0.13 }))
})
