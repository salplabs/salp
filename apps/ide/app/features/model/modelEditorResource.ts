import {
  getOwner,
  createMemo,
  createSignal,
  createEffect,
  runWithOwner,
  untrack
} from '@solidjs/signals'
import { createLifetime } from '~/runtime/owner'
import { whenSettled } from '~/runtime/settled'
import type { ReadonlyPort } from '~/runtime/ports'
import { createResourceLifecycle } from '~/workbench/resources/resourceLifecycle'
import { isReadonlyResourcePath } from '~/workbench/resources/resourceAccess'
import {
  assertPhase,
  createGenerationGate,
  phaseAllows,
  SerialQueue,
  type GenerationGate
} from '@salpland/task-queue'
import {
  type AnimationDocument,
  animationEditorDataPath,
  serializeGeometryDocument,
  parseGeometryDocument,
  parseAnimationDocument,
  restoreAnimationEditorData,
  serializeAnimationEditorData,
  type FaceName,
  type GeometryDocument
} from '@salpland/editor-model'
import type { DocumentResource } from '~/workbench/resources/editorResources'
import {
  createResourceCollection,
  commitDocumentTransaction
} from '~/workbench/resources/resourceCollection'
import type {
  EditorResourceHandle,
  EditorResourceRegistry
} from '~/workbench/resources/editorResourceStore'
import { documentPathSuffix, normalizeDocumentPath } from '~/workbench/editor/documentIdentity'

/** Private apply lifecycle — begin/finish stay inside withApply; no token leak. */
type ModelApplyPhase = 'idle' | 'applying' | 'disposed'
type ModelApplyState = { phase: ModelApplyPhase; gate: GenerationGate }

function initialModelApply(): ModelApplyState {
  return { phase: 'idle', gate: createGenerationGate() }
}

function modelApplyIsApplying(state: ModelApplyState): boolean {
  return state.phase === 'applying'
}

function modelApplyAcceptsWork(state: ModelApplyState): boolean {
  return phaseAllows(state.phase, ['idle', 'applying'] as const) && !state.gate.disposed
}

export type ModelSelectionSnapshot = {
  geometry: number
  bone: string | null
  cube: number | null
  locator: string | null
  face: FaceName
}

export type ModelResourceState = {
  geometry: GeometryDocument | null
  /** Transition snapshot only. The live source is the bound child document. */
  geometrySourceSnapshot: string | null
  geometryPath: string | null
  animation: AnimationDocument | null
  /** Transition snapshot only. The live source is the bound child document. */
  animationSourceSnapshot: string | null
  animationPath: string | null
  animationDirty: boolean
  locks: Record<string, boolean>
  selection: ModelSelectionSnapshot
}

export type ModelResourceStateInput = {
  geometry: GeometryDocument
  geometrySourceSnapshot: string
  geometryPath: string | null
  animation: AnimationDocument | null
  animationSourceSnapshot: string | null
  animationPath: string | null
  animationDirty: boolean
  locks: Record<string, boolean>
  selection: ModelSelectionSnapshot
}

/** Build an immutable model state while retaining the exact authored sources. */
export function createModelResourceState(input: ModelResourceStateInput): ModelResourceState {
  return {
    geometry: immutableDocument(input.geometry),
    geometrySourceSnapshot: input.geometrySourceSnapshot,
    geometryPath: input.geometryPath,
    animation: input.animation ? immutableDocument(input.animation) : null,
    animationSourceSnapshot: input.animationSourceSnapshot,
    animationPath: input.animationPath,
    animationDirty: input.animationDirty,
    locks: { ...input.locks },
    selection: { ...input.selection }
  }
}

/**
 * Resolve the source snapshot for a state capture. Existing state owns the
 * authored source until an explicit visual edit supplies a new serialization.
 */
export function geometrySourceSnapshotForCapture(
  geometry: GeometryDocument,
  current: Pick<ModelResourceState, 'geometrySourceSnapshot'> | null | undefined,
  explicit?: string
): string {
  return explicit ?? current?.geometrySourceSnapshot ?? serializeGeometryDocument(geometry)
}

function cloneUnknown<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  return JSON.parse(JSON.stringify(value)) as T
}

const immutableDocuments = new WeakSet<object>()

/** Only resource snapshots are shared; editor restore still makes mutable copies. */
function immutableDocument<T extends object>(value: T): T {
  if (immutableDocuments.has(value)) return value
  const snapshot = cloneUnknown(value)
  const pending: object[] = [snapshot]
  while (pending.length) {
    const item = pending.pop()!
    for (const child of Object.values(item))
      if (child && typeof child === 'object') pending.push(child)
    Object.freeze(item)
  }
  immutableDocuments.add(snapshot)
  return snapshot
}

export function snapshotModelResourceState(value: ModelResourceState): ModelResourceState {
  return {
    ...value,
    geometry: value.geometry ? immutableDocument(value.geometry) : null,
    animation: value.animation ? immutableDocument(value.animation) : null,
    locks: { ...value.locks },
    selection: { ...value.selection }
  }
}

type ModelSourceBinding = {
  geometryPath?: string | null
  animationPath?: string | null
  parseGeometry: (source: string) => Promise<GeometryDocument | null>
  parseAnimation: (source: string) => Promise<AnimationDocument | null>
}

type ModelMembers = {
  geometry: DocumentResource<unknown> | null
  animation: DocumentResource<unknown> | null
  curves: DocumentResource<unknown> | null
}
export type ModelResource = ReturnType<typeof createResourceCollection<ModelResourceState>> & {
  remapPath(from: string, to: string): void
  acceptsLaunch(seedPath: string, animationPath: string | null): boolean
  bindSources(next: ModelSourceBinding): void
  snapshotSources(): ModelMembers
  readonly sourceDocuments: ReadonlyPort<ModelMembers>
  sourceDocument(path: string | null | undefined): DocumentResource<unknown> | null
  load(state: ModelResourceState, options?: { publish?: boolean }): Promise<boolean>
  commit(
    state: ModelResourceState,
    options?: { addHistory?: boolean; label?: string; before?: ModelResourceState }
  ): Promise<boolean>
  publish(state: ModelResourceState, dirty?: boolean): Promise<void>
}

export function commitModelResourceTransition(
  resource: ModelResource,
  before: ModelResourceState,
  after: ModelResourceState,
  label: string
): Promise<boolean> {
  return resource.commit(after, { before, label })
}

export function acquireModelResource(
  geometryPath: string,
  animationPath: string | null,
  store: EditorResourceRegistry,
  acquireDocument: (path: string) => EditorResourceHandle<DocumentResource<unknown>>,
  publishOverlay?: (path: string, source: string, dirty: boolean) => void | Promise<void>
): EditorResourceHandle<ModelResource> {
  const moved = store
    .forPath(geometryPath)
    .find(
      resource =>
        'acceptsLaunch' in resource &&
        (resource as ModelResource).acceptsLaunch(geometryPath, animationPath)
    )
  let identity =
    moved?.identity ??
    'model:' +
      normalizeDocumentPath(geometryPath) +
      ':' +
      normalizeDocumentPath(animationPath ?? '')
  if (!moved && store.list().some(resource => resource.identity === identity))
    identity += ':' + crypto.randomUUID()
  return store.acquire(identity, () => {
    const owner = getOwner()
    let seed = geometryPath
    let seedAnimation = animationPath
    let binding: ModelSourceBinding | null = null
    let handles: EditorResourceHandle<DocumentResource<unknown>>[] = []
    let stop: (() => void) | undefined
    let apply: ModelApplyState = initialModelApply()
    const queue = new SerialQueue()
    const [readPreview, setPreview] = createSignal({ error: null as string | null, failed: false })
    const previewDraft = { error: null as string | null, failed: false }
    const publishPreview = () => runWithOwner(null, () => setPreview({ ...previewDraft }))
    let projection: Promise<void> = Promise.resolve()
    let memberDraft: ModelMembers = { geometry: null, animation: null, curves: null }
    const [readMembers, setMembers] = createSignal(memberDraft)
    const sourceDocuments = {
      get value() {
        return readMembers()
      }
    }
    const updateMembers = (next: ModelMembers) => {
      memberDraft = next
      runWithOwner(null, () => setMembers(next))
    }
    const members = () =>
      Object.values(memberDraft).filter((member): member is DocumentResource<unknown> => !!member)
    async function withApply<T>(fn: () => Promise<T>): Promise<T> {
      assertPhase(apply.phase, ['idle'] as const, 'apply')
      // Applying is mutually exclusive. Projection bumps may retire the apply
      // generation mid-flight; still clear the phase so the next commit can enter.
      apply = { phase: 'applying', gate: apply.gate }
      try {
        return await fn()
      } finally {
        if (apply.phase === 'applying') {
          apply = { phase: 'idle', gate: apply.gate }
        }
      }
    }
    const collection = createResourceCollection<ModelResourceState>(
      identity,
      members,
      () => {
        apply.gate.dispose()
        apply = { phase: 'disposed', gate: apply.gate }
        previewPublication.dispose()
        stop?.()
        for (const handle of handles) handle.release()
        handles = []
        updateMembers({ geometry: null, animation: null, curves: null })
      },
      () =>
        Object.values(readMembers()).filter(
          (member): member is DocumentResource<unknown> => !!member
        )
    )
    const previewPublication = createResourceLifecycle({
      revision: () => collection.snapshot().revision,
      setError: message => {
        previewDraft.error = message
        publishPreview()
      },
      onStateChange: state => {
        previewDraft.failed = state.failed
        publishPreview()
      },
      dispose() {}
    })
    const update = (state: ModelResourceState) => {
      if (!modelApplyAcceptsWork(apply)) return
      collection.setValue(snapshotModelResourceState(state))
    }
    async function project() {
      const current = collection.snapshot().value
      const captured = apply.gate.bump()
      if (!current || !binding || apply.phase === 'applying' || !modelApplyAcceptsWork(apply))
        return
      const { geometry, animation, curves } = memberDraft
      const geometrySource = geometry?.snapshot().source ?? current.geometrySourceSnapshot
      const animationSource = animation?.snapshot().source ?? current.animationSourceSnapshot
      const isGeometryNew =
        geometrySource !== null && geometrySource !== current.geometrySourceSnapshot
      // Without anything to parse, the change shows at once.
      const [nextGeometry, parsedAnimation] =
        isGeometryNew || animationSource !== null
          ? await Promise.all([
              isGeometryNew ? binding.parseGeometry(geometrySource) : current.geometry,
              animationSource !== null ? binding.parseAnimation(animationSource) : current.animation
            ])
          : [current.geometry, current.animation]
      let nextAnimation = parsedAnimation
      if (nextAnimation && curves?.snapshot().source) {
        try {
          nextAnimation = await restoreAnimationEditorData(nextAnimation, curves.snapshot().source)
        } catch (cause) {
          curves.setEditError(cause instanceof Error ? cause.message : String(cause))
        }
      }
      if (
        !modelApplyAcceptsWork(apply) ||
        modelApplyIsApplying(apply) ||
        !apply.gate.isCurrent(captured)
      )
        return
      update({
        ...current,
        geometry: nextGeometry ?? current.geometry,
        geometrySourceSnapshot: geometrySource,
        animation: nextAnimation ?? current.animation,
        animationSourceSnapshot: animationSource,
        animationDirty: !!animation?.snapshot().dirty,
        geometryPath: binding.geometryPath ?? current.geometryPath,
        animationPath: binding.animationPath ?? null
      })
    }
    function bindSources(next: ModelSourceBinding) {
      if (!modelApplyAcceptsWork(apply)) return
      binding = next
      apply.gate.bump()
      stop?.()
      const previous = handles
      const geometry = next.geometryPath ? acquireDocument(next.geometryPath) : null
      const animation = next.animationPath ? acquireDocument(next.animationPath) : null
      const curves = next.animationPath
        ? acquireDocument(animationEditorDataPath(next.animationPath))
        : null
      handles = [geometry, animation, curves].filter(
        (handle): handle is EditorResourceHandle<DocumentResource<unknown>> => !!handle
      )
      updateMembers({
        geometry: geometry?.resource ?? null,
        animation: animation?.resource ?? null,
        curves: curves?.resource ?? null
      })
      for (const handle of previous) handle.release()
      const observation = createLifetime(owner)
      stop = observation.dispose
      observation.run(() => {
        const sources = createMemo(
          () =>
            Object.values(readMembers()).flatMap(resource => [resource, resource?.read().source]),
          {
            equals: (before, next) =>
              before?.length === next.length &&
              next.every((value, index) => Object.is(value, before[index]))
          }
        )
        createEffect(sources, () => {
          projection = untrack(project)
        })
      })
    }
    function ensureBinding(state: ModelResourceState) {
      if (
        binding?.geometryPath === state.geometryPath &&
        binding?.animationPath === state.animationPath
      )
        return
      bindSources({
        geometryPath: state.geometryPath,
        animationPath: state.animationPath,
        parseGeometry: async source => {
          try {
            return parseGeometryDocument(JSON.parse(source))
          } catch {
            return null
          }
        },
        parseAnimation: async source => {
          try {
            return await parseAnimationDocument(source)
          } catch {
            return null
          }
        }
      })
    }
    const flush = async () => {
      await queue.flush()
      await collection.flush()
      await whenSettled()
      await projection
    }
    async function commit(
      state: ModelResourceState,
      options: { addHistory?: boolean; label?: string; before?: ModelResourceState } = {}
    ) {
      return queue.enqueue(async () => {
        if (isReadonlyResourcePath(seed)) return false
        if (!modelApplyAcceptsWork(apply)) return false
        ensureBinding(state)
        await collection.flush()
        if (!modelApplyAcceptsWork(apply)) return false
        const before = options.before ?? collection.snapshot().value
        if (options.addHistory === false || !before) {
          update(state)
          return true
        }
        const { geometry, animation, curves } = memberDraft
        const curveSource = serializeAnimationEditorData(state.animation) ?? ''
        const changes = [
          geometry && state.geometrySourceSnapshot !== null
            ? {
                resource: geometry,
                source: state.geometrySourceSnapshot,
                before: before.geometrySourceSnapshot ?? undefined
              }
            : null,
          animation && state.animationSourceSnapshot !== null
            ? {
                resource: animation,
                source: state.animationSourceSnapshot,
                before: before.animationSourceSnapshot ?? undefined
              }
            : null,
          curves && (curveSource || curves.snapshot().source)
            ? { resource: curves, source: curveSource }
            : null
        ].filter(
          (change): change is NonNullable<typeof change> =>
            !!change && change.source !== change.resource.snapshot().source
        )
        if (!changes.length) {
          update(state)
          return true
        }
        const transaction = store.transactions.create()
        transaction.label = options.label
        for (const { resource } of changes) transaction.rewrites.add(resource)
        // Only view restoration metadata is retained; documents are parsed from canonical sources.
        const views = {
          undo: { locks: { ...before.locks }, selection: { ...before.selection } },
          redo: { locks: { ...state.locks }, selection: { ...state.selection } }
        }
        transaction.restore.add(async direction => {
          if (!modelApplyAcceptsWork(apply)) return
          await collection.flush()
          await project()
          const projected = collection.snapshot().value
          if (projected) update({ ...projected, ...views[direction] })
        })
        return withApply(async () => {
          const committed = await commitDocumentTransaction(changes, transaction, () =>
            modelApplyAcceptsWork(apply)
          )
          if (committed && modelApplyAcceptsWork(apply)) {
            update(state)
            previewDraft.error = null
            publishPreview()
            previewPublication.failed = false
          }
          return committed && modelApplyAcceptsWork(apply)
        })
      })
    }
    const resourceError = createMemo(() => readPreview().error ?? collection.error.value)
    const resourceDirty = createMemo(() => readPreview().failed || collection.dirty.value)
    const resource: ModelResource = {
      ...collection,
      sourceDocuments,
      snapshotSources: () => ({ ...memberDraft }),
      bindSources,
      commit,
      flush,
      error: {
        get value() {
          return resourceError()
        }
      },
      dirty: {
        get value() {
          return resourceDirty()
        }
      },
      hasUnsavedChanges: () => previewDraft.failed || collection.hasUnsavedChanges(),
      get sourcePaths() {
        return [...new Set([seed, ...members().flatMap(resource => resource.sourcePaths ?? [])])]
      },
      acceptsLaunch: (path, animation) =>
        normalizeDocumentPath(seed) === normalizeDocumentPath(path) &&
        normalizeDocumentPath(seedAnimation ?? '') === normalizeDocumentPath(animation ?? ''),
      sourceDocument: path =>
        members().find(resource =>
          resource.sourcePaths?.some(
            source => normalizeDocumentPath(source) === normalizeDocumentPath(path ?? '')
          )
        ) ?? null,
      remapPath(from, to) {
        if (
          ![seed, seedAnimation, ...members().flatMap(resource => resource.sourcePaths ?? [])].some(
            path => path && documentPathSuffix(path, from) !== null
          )
        )
          return
        const remap = (path: string | null) => {
          const suffix = path ? documentPathSuffix(path, from) : null
          return suffix === null ? path : to + suffix
        }
        seed = remap(seed)!
        seedAnimation = remap(seedAnimation)
        if (binding?.animationPath) {
          const movedAnimation = remap(binding.animationPath)
          if (movedAnimation !== binding.animationPath)
            memberDraft.curves?.remapPath?.(
              animationEditorDataPath(binding.animationPath),
              animationEditorDataPath(movedAnimation!)
            )
        }
        if (binding)
          binding = {
            ...binding,
            geometryPath: remap(binding.geometryPath ?? null),
            animationPath: remap(binding.animationPath ?? null)
          }
        const current = collection.snapshot().value
        if (current)
          update({
            ...current,
            geometryPath: remap(current.geometryPath),
            animationPath: remap(current.animationPath)
          })
      },
      async load(state) {
        if (!modelApplyAcceptsWork(apply)) return false
        ensureBinding(state)
        await collection.flush()
        if (!modelApplyAcceptsWork(apply)) return false
        for (const [document, source] of [
          [memberDraft.geometry, state.geometrySourceSnapshot],
          [memberDraft.animation, state.animationSourceSnapshot]
        ] as const) {
          if (
            document &&
            source !== null &&
            !document.snapshot().source &&
            !document.snapshot().dirty
          )
            await document.load(source, true)
          if (!modelApplyAcceptsWork(apply)) return false
        }
        update(state)
        return true
      },
      publish(state, dirty = true) {
        return queue.enqueue(async () => {
          if (!modelApplyAcceptsWork(apply)) return
          await previewPublication.publish(
            async isCurrent => {
              for (const [path, source] of [
                [state.geometryPath, state.geometrySourceSnapshot],
                [state.animationPath, state.animationSourceSnapshot]
              ]) {
                if (!isCurrent()) return
                if (path && source !== null && source !== undefined)
                  await publishOverlay?.(path, source, dirty)
              }
            },
            () => modelApplyAcceptsWork(apply)
          )
        })
      },
      async undo() {
        await flush()
        const moved = await collection.undo()
        await flush()
        return moved
      },
      async redo() {
        await flush()
        const moved = await collection.redo()
        await flush()
        return moved
      },
      async save() {
        await flush()
        return collection.save()
      },
      async revert() {
        await flush()
        const reverted = await collection.revert()
        await project()
        return reverted
      }
    }
    return resource
  })
}
