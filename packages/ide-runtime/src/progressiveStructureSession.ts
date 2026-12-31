import { SerialQueue, assertPhase } from '@salplabs/task-queue'
import type { McStructureSession } from './mcstructure'
import type {
  McStructureEdit,
  McStructurePreview,
  McStructureSize,
  StructureScenePatch,
  StructureSceneSnapshot
} from './contracts'
import type { StructureRegionKey } from '@salplabs/protocol'
import { HostFailure } from './protocol'
import {
  applyStructureScenePatch,
  structureRegionKey,
  structureSceneFromSnapshot
} from './structureScene'

type StructureSessionHost = {
  readBlocks?: McStructureSession['readBlocks']
  loadRegions: (
    generation: number,
    regions: StructureRegionKey[]
  ) => Promise<StructureScenePatch | null>
  applyEdits: (edits: McStructureEdit[]) => Promise<StructureScenePatch>
  undo: () => Promise<StructureScenePatch | null>
  redo: () => Promise<StructureScenePatch | null>
  resize: (size: McStructureSize) => Promise<StructureSceneSnapshot>
  write: () => Promise<Uint8Array>
  close: () => Promise<void>
}

type ProgressiveStructurePhase = 'pending' | 'hydrating' | 'complete' | 'failed' | 'closing'

const REGION_AXIS = 32
const REGIONS_PER_BATCH = 4
const MAX_REGION_ATTEMPTS = 3
const REGION_RETRY_DELAY_MS = 100

/** Share one ordered queue between editing and bounded background meshing. */
export function createProgressiveStructureSession(
  snapshot: StructureSceneSnapshot,
  host: StructureSessionHost
): McStructureSession {
  let scene = structureSceneFromSnapshot(snapshot)
  const queue = new SerialQueue({ defer: true })
  const listeners = new Map<
    (preview: McStructurePreview, complete?: boolean) => void,
    ((error: unknown) => void) | undefined
  >()
  let phase: ProgressiveStructurePhase = 'pending'
  let pending: StructureRegionKey[] = []
  let cursor = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let attempts = 0
  let retryDelay = 0
  let closing: Promise<void> | undefined

  function resetPending() {
    if (phase === 'closing') return
    pending = []
    cursor = 0
    // A batch already queued behind this edit will use the new scene.
    if (phase !== 'hydrating') phase = 'pending'
    attempts = 0
    retryDelay = 0
    const size = scene.preview.size
    const counts = [size.x, size.y, size.z].map(axis => Math.ceil(axis / REGION_AXIS))
    for (let x = 0; x < counts[0]!; x++) {
      for (let y = 0; y < counts[1]!; y++) {
        for (let z = 0; z < counts[2]!; z++) pending.push({ x, y, z })
      }
    }
    // Show the middle of the framed structure first.
    const distance = (key: StructureRegionKey) =>
      Math.abs(key.x - (counts[0]! - 1) / 2) +
      Math.abs(key.y - (counts[1]! - 1) / 2) +
      Math.abs(key.z - (counts[2]! - 1) / 2)
    pending.sort((a, b) => distance(a) - distance(b))
  }
  resetPending()

  function beginHydration(): void {
    assertPhase(phase, ['pending'] as const, 'beginHydration')
    phase = 'hydrating'
  }

  /** Complete when the cursor has drained every pending region. */
  function finishHydration(): void {
    if (phase === 'closing') return
    assertPhase(phase, ['hydrating'] as const, 'finishHydration')
    phase = cursor >= pending.length ? 'complete' : 'pending'
  }

  function failHydration(): void {
    if (phase === 'closing') return
    assertPhase(phase, ['hydrating', 'pending'] as const, 'failHydration')
    phase = 'failed'
  }

  function beginClose(): void {
    assertPhase(
      phase,
      ['pending', 'hydrating', 'complete', 'failed', 'closing'] as const,
      'beginClose'
    )
    phase = 'closing'
  }

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    if (phase === 'closing')
      return Promise.reject(
        new HostFailure({
          code: 'closed',
          message: 'Mcstructure session is closed',
          paths: [],
          causes: []
        })
      )
    return queue.enqueue(operation)
  }

  function schedule() {
    if (phase !== 'pending' || timer !== undefined || !listeners.size || cursor >= pending.length)
      return
    // Yield to paint and input between backend batches, also in background tabs
    // where requestAnimationFrame can be suspended.
    timer = setTimeout(() => {
      timer = undefined
      beginHydration()
      void enqueue(async () => {
        let nextCursor = cursor
        const regions: StructureRegionKey[] = []
        while (nextCursor < pending.length && regions.length < REGIONS_PER_BATCH) {
          const key = pending[nextCursor++]!
          if (!scene.regions.has(structureRegionKey({ key }))) regions.push(key)
        }
        if (!regions.length) {
          cursor = nextCursor
          // An empty batch still advances hydration; listeners must learn
          // when it ends, not only when geometry arrives.
          finishHydration()
          if (phase === 'complete') {
            for (const listener of listeners.keys()) listener(scene.preview, true)
          }
          return
        }
        try {
          // A retry requests fresh geometry and a fresh transport token. Tokens
          // are one-shot and can expire or be evicted before the client takes them.
          const patch = await host.loadRegions(scene.generation, regions)
          if (phase === 'closing') return
          if (!patch)
            throw new Error('Structure geometry batch is unavailable for the current generation.')
          scene = applyStructureScenePatch(scene, patch)
          if (regions.some(key => !scene.regions.has(structureRegionKey({ key })))) {
            throw new Error('Structure geometry batch is incomplete.')
          }
        } catch (error) {
          if (phase === 'closing') return
          // Keep the cursor unacknowledged until every requested region arrives.
          // Do this inside the ordered queue so a later resize resets retry state.
          attempts++
          if (attempts >= MAX_REGION_ATTEMPTS) {
            failHydration()
            const message = error instanceof Error ? error.message : String(error)
            const failure = new Error(
              `Could not load structure blocks after ${attempts} attempts: ${message} Reload the structure to retry.`,
              { cause: error }
            )
            for (const onError of listeners.values()) onError?.(failure)
          } else {
            finishHydration()
            retryDelay = REGION_RETRY_DELAY_MS * 2 ** (attempts - 1)
          }
          return
        }
        cursor = nextCursor
        attempts = 0
        retryDelay = 0
        finishHydration()
        const complete = phase === 'complete'
        for (const listener of listeners.keys()) listener(scene.preview, complete)
      })
        .catch(error => {
          if (phase === 'closing') return
          failHydration()
          for (const onError of listeners.values()) onError?.(error)
        })
        .finally(() => {
          if (phase === 'hydrating') finishHydration()
          schedule()
        })
    }, retryDelay)
  }

  async function edit(operation: () => Promise<StructureScenePatch | null>) {
    const patch = await operation()
    if (!patch) return null
    scene = applyStructureScenePatch(scene, patch)
    if (patch.reset) resetPending()
    schedule()
    return scene.preview
  }

  return {
    preview: () => enqueue(async () => scene.preview),
    subscribePreview(listener, onError) {
      if (phase === 'closing') return () => undefined
      listeners.set(listener, onError)
      // A late subscriber of an already hydrated scene learns that at once.
      if (cursor >= pending.length && phase === 'complete')
        queueMicrotask(() => {
          if (listeners.has(listener)) listener(scene.preview, true)
        })
      schedule()
      return () => {
        listeners.delete(listener)
        if (!listeners.size && timer !== undefined) {
          clearTimeout(timer)
          timer = undefined
        }
      }
    },
    readBlocks: host.readBlocks
      ? (min, max, layer) => enqueue(() => host.readBlocks!(min, max, layer))
      : undefined,
    applyEdits: edits => enqueue(async () => (await edit(() => host.applyEdits(edits)))!),
    undo: () => enqueue(() => edit(host.undo)),
    redo: () => enqueue(() => edit(host.redo)),
    resize: size =>
      enqueue(async () => {
        scene = structureSceneFromSnapshot(await host.resize(size))
        resetPending()
        schedule()
        return scene.preview
      }),
    write: () => enqueue(host.write),
    close() {
      if (!closing) {
        if (timer !== undefined) clearTimeout(timer)
        timer = undefined
        listeners.clear()
        beginClose()
        closing = queue.enqueue(host.close)
      }
      return closing
    }
  }
}
