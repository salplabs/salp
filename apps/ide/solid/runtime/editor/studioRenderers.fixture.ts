import { Group, OrthographicCamera, PerspectiveCamera } from '@salplabs/scene'

/** Answers every method that is not there with one that does nothing. */
function quiet<T extends object>(target: T): T {
  return new Proxy(target, {
    get(target, key) {
      if (key in target) return Reflect.get(target, key)
      return key === 'then' || typeof key === 'symbol' ? undefined : () => undefined
    }
  })
}

/** Stands in for the model viewer. It has no model and draws nothing. */
export const fakeModelViewer = {
  ModelEditorViewport: class {
    loadedModel = Promise.resolve()
    viewport: unknown = null
    constructor() {
      return quiet(this)
    }

    getModel() {
      return {
        bones: [],
        getBoneMap: () => new Map(),
        animator: { getEntityRuntime: () => ({ states: {}, current: [] }) }
      }
    }

    updateGeometry() {
      return true
    }

    getAnimationState() {
      return {
        id: null,
        pausedIds: [],
        loop: false,
        length: 0,
        time: 0,
        playing: false,
        playingIds: []
      }
    }

    listAnimationIds() {
      return []
    }

    async setTexture() {}
    async setModel() {}
  }
}

export async function fakeVoxelRenderer() {
  const three = await import('@salplabs/scene')
  const perspective = new PerspectiveCamera()
  return quiet({
    three,
    perspective,
    camera: perspective,
    orthographic: new OrthographicCamera(),
    overlays: new Group(),
    size: { width: 100, height: 100 },
    nearestHandle: () => undefined,
    screenRay: () => ({ origin: { x: 0, y: 5, z: 1 }, direction: { x: 0, y: -1, z: 0 } })
  })
}

export const fakeWorldSession = () => ({
  name: 'test',
  metadata: null,
  close: async () => {},
  cancelLoadsBefore() {},
  listChunks: async () => [],
  listRegionOccupancy: async () => [],
  readBlocks: async () => ({ palette: [{ name: 'minecraft:air', states: {} }], indices: [0] }),
  applyEdits: async () => ({ subChunksTouched: 1, voxelsChanged: 1 }),
  describeDimension: async () => ({
    columnCount: 0,
    minX: null,
    maxX: null,
    minZ: null,
    maxZ: null,
    anchorX: null,
    anchorZ: null
  })
})

const structure = (name: string) => ({
  size: { x: 1, y: 1, z: 1 },
  palette: [{ name, states: {}, version: 1 }],
  primaryBlockIndices: [0],
  secondaryBlockIndices: [-1]
})
export const fakeStructureSession = () => ({
  preview: async () => structure('minecraft:stone'),
  applyEdits: async () => structure('minecraft:gold_block'),
  undo: async () => structure('minecraft:gold_block'),
  redo: async () => structure('minecraft:gold_block'),
  resize: async () => structure('minecraft:gold_block'),
  write: async () => new Uint8Array([1]),
  close: async () => {}
})
