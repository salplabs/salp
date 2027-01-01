import { WorkspaceController } from '@salplabs/ide-core/workspace'
import { whenSettled } from '~/runtime/settled'
import type { DocumentResource } from '~/workbench/resources/editorResources'
import { createModelEditTab } from '~/features/model/modelContracts'
import { describe, expect, it } from 'vitest'
import {
  animationEditorDataPath,
  graphKeyframes,
  parseAnimationDocument,
  setGraphBezierLinked,
  setGraphInterpolation,
  serializeAnimationDocument,
  parseGeometryDocument
} from '@salplabs/editor-model'
import { readAnimationEditorData } from './animationEditorData'
import { createModelEditSetup } from './modelSessions'
import type { ModelResource } from './modelEditorResource'
import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'

const geometryPath = 'RP/models/test.geo.json'
const animationPath = 'RP/animations/test.animation.json'
const geometrySource =
  '{"format_version":"1.12.0","minecraft:geometry":[{"description":{"identifier":"geometry.test"},"bones":[]}]}'

async function setup(failSidecar = false, throwMissing = false, commitCurve = true) {
  const resources = new EditorResourceRegistry()
  const disk = new Map<string, string>([[geometryPath, geometrySource]])
  const factory = createModelEditSetup({
    tab: createModelEditTab({ path: geometryPath, animationPath }),
    resources,
    services: {
      readExternalText: async path => {
        if (throwMissing && !disk.has(path)) throw new DOMException('Not found', 'NotFoundError')
        return disk.get(path)
      },
      parseJsonc: JSON.parse,
      saveText: async (path, source) => {
        if (failSidecar && path === animationEditorDataPath(animationPath))
          throw new Error('curve write failed')
        disk.set(path, source)
      }
    }
  })
  const model = factory.resources[0]!.resource as ModelResource
  const animation = await parseAnimationDocument(
    '{"format_version":"1.8.0","animations":{"idle":{"bones":{"root":{"position":{"0":[0,0,0],"1":[10,0,0]}}}}}}'
  )
  disk.set(animationPath, serializeAnimationDocument(animation))
  await model.load({
    geometry: parseGeometryDocument(JSON.parse(geometrySource)),
    geometrySourceSnapshot: geometrySource,
    geometryPath,
    animation,
    animationSourceSnapshot: serializeAnimationDocument(animation),
    animationPath,
    animationDirty: false,
    locks: {},
    selection: { geometry: 0, bone: null, cube: null, locator: null, face: 'north' }
  })
  const curved = {
    ...animation,
    editorDataPresent: true,
    animations: {
      idle: setGraphInterpolation(animation.animations.idle!, 'root', 'position', 0, 'bezier').clip
    }
  }
  if (commitCurve)
    await model.commit({
      ...model.snapshot().value!,
      animation: curved,
      animationDirty: true,
      animationSourceSnapshot: serializeAnimationDocument(curved)
    })
  return { model, disk, resources, animation, curved }
}

describe('model Bézier persistence', () => {
  it('saves native animation data and persistent handles, then restores authored keys', async () => {
    const { model, disk, resources } = await setup()
    try {
      await model.save()
      expect(disk.get(animationPath)).not.toContain('editorBezier')
      expect(disk.get(animationEditorDataPath(animationPath))).toContain('rightTime')
      const saved = model.snapshot().value!.animation!
      await model.commit({
        ...model.snapshot().value!,
        animation: { ...saved, animations: {} },
        animationSourceSnapshot: '{"animations":{}}'
      })
      await model.revert()
      const reopened = model.snapshot().value!.animation!
      expect(graphKeyframes(reopened.animations.idle!, 'root', 'position')).toHaveLength(2)
      expect(reopened.animations.idle!.bones.root!.editorBezier).toEqual(
        saved.animations.idle!.bones.root!.editorBezier
      )
      expect(model.dirty.value).toBe(false)
    } finally {
      resources.clear()
    }
  })

  it('records handle metadata edits in undo even when the baked source is unchanged', async () => {
    const { model, resources } = await setup()
    try {
      await model.save()
      const state = model.snapshot().value!
      const animation = state.animation!
      const next = {
        ...animation,
        animations: {
          idle: setGraphBezierLinked(animation.animations.idle!, 'root', 'position', 0, true)
        }
      }
      expect(serializeAnimationDocument(next)).toBe(state.animationSourceSnapshot)
      await model.commit({ ...state, animation: next })
      expect(model.dirty.value).toBe(true)
      expect(await model.undo()).toBe(true)
      expect(
        model.snapshot().value!.animation!.animations.idle!.bones.root!.editorBezier!.position![
          '0'
        ]!.linked
      ).toBe(false)
      expect(model.dirty.value).toBe(false)
    } finally {
      resources.clear()
    }
  })

  it('keeps the model dirty when saving persistent curves fails', async () => {
    const { model, resources } = await setup(true)
    try {
      await expect(model.save()).rejects.toThrow('curve write failed')
      expect(model.dirty.value).toBe(true)
    } finally {
      resources.clear()
    }
  })

  it('creates the curve sidecar when the host reports that it does not exist yet', async () => {
    const { model, disk, resources } = await setup(false, true)
    try {
      await model.save()
      expect(disk.has(animationEditorDataPath(animationPath))).toBe(true)
    } finally {
      resources.clear()
    }
  })
})

function canonicalReader(resources: EditorResourceRegistry, disk: Map<string, string>) {
  const readDisk = async (path: string) => {
    if (!disk.has(path)) throw new DOMException('Not found', 'NotFoundError')
    return disk.get(path)!
  }
  const controller = new WorkspaceController({
    resources: () => resources.list(),
    getDocument: path =>
      resources
        .forPath(path)
        .find((resource): resource is DocumentResource<unknown> => resource.kind === 'document'),
    retainDocument: () => {
      throw new Error('The model owns these source documents')
    },
    readText: readDisk
  })
  return (path: string) => controller.readText(path, readDisk)
}

it('opens a real retained animation when its canonical curve sidecar is the missing-file sentinel', async () => {
  const f = await setup(false, true, false)
  try {
    await f.model.flush()
    const read = canonicalReader(f.resources, f.disk)
    const sidecar = animationEditorDataPath(animationPath)
    expect(f.disk.has(sidecar)).toBe(false)
    expect(f.model.sourceDocument(sidecar)?.snapshot().source).toBe('')
    expect(await read(sidecar)).toBe('')
    expect(await readAnimationEditorData(f.animation, animationPath, read)).toBe(f.animation)
  } finally {
    f.resources.clear()
  }
})

it('opens an animation even if the retained curve file is from another version', async () => {
  const f = await setup(false, true, false)
  try {
    await f.model.flush()
    const sidecar = f.model.sourceDocument(animationEditorDataPath(animationPath))!
    await sidecar.load('{"version":1,"curves":{}}', true)
    await whenSettled()
    const read = canonicalReader(f.resources, f.disk)
    expect(await readAnimationEditorData(f.animation, animationPath, read)).toBe(f.animation)
    expect(sidecar.snapshot().editError).toBeNull()
  } finally {
    f.resources.clear()
  }
})

it.each(['{broken', ' ', '{}', '{"version":2}'])(
  'preserves errors from nonempty malformed retained curve metadata %j',
  async source => {
    const f = await setup(false, true, false)
    try {
      await f.model.flush()
      const sidecar = f.model.sourceDocument(animationEditorDataPath(animationPath))!
      await sidecar.load(source, true)
      await whenSettled()
      expect(
        await canonicalReader(f.resources, f.disk)(animationEditorDataPath(animationPath))
      ).toBe(source)
      await expect(
        readAnimationEditorData(f.animation, animationPath, canonicalReader(f.resources, f.disk))
      ).rejects.toThrow()
    } finally {
      f.resources.clear()
    }
  }
)
