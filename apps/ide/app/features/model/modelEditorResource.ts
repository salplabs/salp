import type { DraftSource } from '@salplabs/ide-runtime/protocol'
import { cloneJson } from '@salplabs/json-source'
import { SharedTape, TapeReader, valueOf } from '@salplabs/json-source/tape'
import type { Changes } from '@salplabs/pegea/document'
import { replay, type FieldChange } from './runtime/geometryDraft'
import { geometryEdits, animationEdits, curveEdits } from './modelSourceEdits'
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
} from '@salplabs/task-queue'
import {
  type AnimationDocument,
  animationEditorDataPath,
  serializeGeometryDocument,
  parseGeometryDocument,
  parseAnimationValue,
  restoreAnimationEditorValue,
  type FaceName,
  type GeometryDocument
} from '@salplabs/editor-model'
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

/** A state without the text of its files. */
type ModelProjection = Omit<
  ModelResourceState,
  'geometrySourceSnapshot' | 'animationSourceSnapshot'
>

/**
 * Resolve the source snapshot for a state capture. Existing state owns the
 * authored source. Only an unbound, newly created model needs a text fallback.
 */
export function geometrySourceSnapshotForCapture(
  geometry: GeometryDocument,
  current: Pick<ModelResourceState, 'geometrySourceSnapshot'> | null | undefined,
  explicit?: string
): string {
  return explicit ?? current?.geometrySourceSnapshot ?? serializeGeometryDocument(geometry)
}

const immutableDocuments = new WeakSet<object>()

/** Detached copies are only required for mutable imports. */
function immutableDocument<T extends object>(value: T): T {
  if (immutableDocuments.has(value)) return value
  const snapshot = cloneJson(value)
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
  /** The text of the file holds no model right now, so the one on screen is an older one. */
  isGeometryMissing(): boolean
  readonly sourceDocuments: ReadonlyPort<ModelMembers>
  sourceDocument(path: string | null | undefined): DocumentResource<unknown> | null
  load(state: ModelResourceState, options?: { publish?: boolean }): Promise<boolean>
  commit(
    state: ModelResourceState,
    options?: {
      addHistory?: boolean
      label?: string
      before?: ModelResourceState
      fields?: FieldChange[]
    }
  ): Promise<boolean>
  publish(
    state: ModelResourceState,
    dirty?: boolean,
    /** The model as it is during a gesture, before its text changes. */
    geometry?: GeometryDocument
  ): Promise<void>
}

export function commitModelResourceTransition(
  resource: ModelResource,
  before: ModelResourceState,
  after: ModelResourceState,
  label: string,
  fields?: FieldChange[]
): Promise<boolean> {
  return resource.commit(after, { before, label, fields })
}

export function acquireModelResource(
  geometryPath: string,
  animationPath: string | null,
  store: EditorResourceRegistry,
  acquireDocument: (path: string) => EditorResourceHandle<DocumentResource<unknown>>,
  publishOverlay?: (path: string, source: DraftSource, dirty: boolean) => void | Promise<void>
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
    let readers: TapeReader[] = []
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
          if (members().some(changed)) projection = project()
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
        for (const reader of readers) reader.dispose()
        readers = []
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
    // A projection acknowledges exactly the revisions it was built from.
    const versions = new WeakMap<DocumentResource<unknown>, number>()
    let isGeometryMissing = false
    const changed = (doc: DocumentResource<unknown> | null) =>
      !!doc && versions.get(doc) !== doc.snapshot().revision
    /** `changes` come separately: a copy of `state` would read its files, which can be large. */
    const update = (state: ModelResourceState, changes: Partial<ModelProjection> = {}) => {
      if (!modelApplyAcceptsWork(apply)) return
      const { geometry, animation } = memberDraft
      // Text without a model is not in this state, whatever else changes.
      for (const doc of members())
        if (doc !== geometry || !isGeometryMissing) versions.set(doc, doc.snapshot().revision)
      const geo = geometry?.snapshot(),
        anim = animation?.snapshot()
      const next: ModelProjection = {
        geometry: state.geometry,
        animation: state.animation,
        geometryPath: state.geometryPath,
        animationPath: state.animationPath,
        animationDirty: state.animationDirty,
        locks: state.locks,
        selection: state.selection,
        ...changes
      }
      collection.setValue({
        ...next,
        locks: { ...next.locks },
        selection: { ...next.selection },
        get geometrySourceSnapshot() {
          return geo?.source ?? null
        },
        get animationSourceSnapshot() {
          return anim?.source ?? null
        }
      })
    }
    async function project() {
      const current = collection.snapshot().value
      const captured = apply.gate.bump()
      if (!current || !binding || apply.phase === 'applying' || !modelApplyAcceptsWork(apply))
        return
      const { geometry, animation, curves } = memberDraft
      const isGeometryNew = changed(geometry) || current.geometryPath !== binding.geometryPath
      const isAnimationNew =
        changed(animation) ||
        changed(curves) ||
        current.animationPath !== (binding.animationPath ?? null) ||
        (!current.animation && !!animation?.snapshot().source)
      if (!isGeometryNew && !isAnimationNew) return
      const revisions = members().map(doc => doc.snapshot().revision)
      const readGeometry = (doc: DocumentResource<unknown>): GeometryDocument | null => {
        try {
          return parseGeometryDocument(valueOf(doc.document, doc.document))
        } catch {
          return null
        }
      }
      const readAnimation = (doc: DocumentResource<unknown>): AnimationDocument | null => {
        try {
          return parseAnimationValue(valueOf(doc.document, doc.document))
        } catch {
          return null
        }
      }
      const nextGeometry = isGeometryNew && geometry ? readGeometry(geometry) : current.geometry
      let nextAnimation = isAnimationNew && animation ? readAnimation(animation) : current.animation
      if (isAnimationNew && nextAnimation && curves && curves.document.text.length) {
        try {
          nextAnimation = await restoreAnimationEditorValue(
            nextAnimation,
            valueOf(curves.document, curves.document)
          )
        } catch (cause) {
          curves.setEditError(cause instanceof Error ? cause.message : String(cause))
        }
      }
      if (
        !modelApplyAcceptsWork(apply) ||
        modelApplyIsApplying(apply) ||
        !apply.gate.isCurrent(captured) ||
        members().some((doc, i) => doc.snapshot().revision !== revisions[i])
      )
        return
      // Without a model in the text, the old one stays on screen. An edit of it would write it back.
      if (isGeometryNew) isGeometryMissing = !!geometry && !nextGeometry
      update(current, {
        geometry: nextGeometry ?? current.geometry,
        animation: nextAnimation ?? current.animation,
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
      const previousReaders = readers
      const geometry = next.geometryPath ? acquireDocument(next.geometryPath) : null
      const animation = next.animationPath ? acquireDocument(next.animationPath) : null
      const curves = next.animationPath
        ? acquireDocument(animationEditorDataPath(next.animationPath))
        : null
      handles = [geometry, animation, curves].filter(
        (handle): handle is EditorResourceHandle<DocumentResource<unknown>> => !!handle
      )
      readers = handles.map(handle => new TapeReader(handle.resource.document, () => {}))
      updateMembers({
        geometry: geometry?.resource ?? null,
        animation: animation?.resource ?? null,
        curves: curves?.resource ?? null
      })
      for (const reader of previousReaders) reader.dispose()
      for (const handle of previous) handle.release()
      const observation = createLifetime(owner)
      stop = observation.dispose
      observation.run(() => {
        const sources = createMemo(
          () =>
            Object.values(readMembers()).flatMap(resource => [resource, resource?.read().revision]),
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
        animationPath: state.animationPath
      })
    }
    const flush = async () => {
      await queue.flush()
      await collection.flush()
      await whenSettled()
      await projection
    }
    // Create replay closures outside the command. No source, pending
    // changes or previous model root may be retained by an undo entry.
    function remember(
      transaction: ReturnType<typeof store.transactions.create>,
      before: ModelResourceState,
      state: ModelResourceState,
      fields: FieldChange[] | undefined,
      geometry: ModelMembers['geometry']
    ) {
      const views = {
        undo: { locks: { ...before.locks }, selection: { ...before.selection } },
        redo: { locks: { ...state.locks }, selection: { ...state.selection } }
      }
      transaction.restore.add(async direction => {
        if (!modelApplyAcceptsWork(apply)) return
        await collection.flush()
        await project()
        const projected = collection.snapshot().value
        if (projected) update(projected, views[direction])
      })
      if (fields?.length && geometry) {
        const delta = fields
        transaction.onStage = direction => {
          if (
            !modelApplyAcceptsWork(apply) ||
            memberDraft.geometry !== geometry ||
            versions.get(geometry) !== geometry.snapshot().revision - 1 ||
            changed(memberDraft.animation) ||
            changed(memberDraft.curves)
          )
            return
          const value = collection.snapshot().value
          if (!value?.geometry) return
          update(value, {
            geometry: replay(value.geometry, delta, direction),
            ...views[direction]
          })
        }
      }
    }
    async function commit(
      state: ModelResourceState,
      options: {
        addHistory?: boolean
        label?: string
        before?: ModelResourceState
        fields?: FieldChange[]
      } = {}
    ) {
      return queue.enqueue(async () => {
        if (isReadonlyResourcePath(seed)) return false
        if (!modelApplyAcceptsWork(apply)) return false
        if (
          options.fields &&
          (binding?.geometryPath !== state.geometryPath ||
            binding?.animationPath !== state.animationPath)
        )
          return false
        ensureBinding(state)
        await collection.flush()
        if (!modelApplyAcceptsWork(apply)) return false
        const before = options.before ?? collection.snapshot().value
        if (options.addHistory === false || !before) {
          update(state)
          return true
        }
        const { geometry, animation, curves } = memberDraft
        const current = collection.snapshot().value
        const fields = options.fields
        const changes: {
          resource: DocumentResource<unknown>
          source: Changes | string
          revision: number
        }[] = []
        function stage(resource: DocumentResource<unknown>, source: Changes | string) {
          const snapshot = resource.snapshot()
          if (typeof source === 'string' ? source !== snapshot.source : source.length > 0)
            changes.push({ resource, source, revision: snapshot.revision })
        }
        if (fields) {
          if (
            current?.geometry !== before.geometry ||
            current.animation !== before.animation ||
            members().some(changed)
          )
            return false
          if (fields.length && geometry && before.geometry && state.geometry)
            stage(
              geometry,
              geometryEdits(SharedTape.tapeOf(geometry.document), before.geometry, state.geometry)
            )
          if (
            animation &&
            before.animation &&
            state.animation &&
            before.animation !== state.animation
          )
            stage(
              animation,
              animationEdits(
                SharedTape.tapeOf(animation.document),
                before.animation,
                state.animation
              )
            )
        } else {
          // Explicit source imports can also replace opaque files with no editable projection.
          for (const [doc, source, previous] of [
            [geometry, state.geometrySourceSnapshot, before.geometrySourceSnapshot],
            [animation, state.animationSourceSnapshot, before.animationSourceSnapshot]
          ] as const) {
            if (!doc || source === null || source === doc.snapshot().source) continue
            if (previous !== null && previous !== doc.snapshot().source) return false
            stage(doc, source)
          }
        }
        if (
          curves &&
          before.animation !== state.animation &&
          (state.animation?.editorDataPresent ||
            before.animation?.editorDataPresent ||
            curves.document.text.length ||
            !fields)
        )
          stage(
            curves,
            curveEdits(SharedTape.tapeOf(curves.document), before.animation, state.animation)
          )
        if (!changes.length) {
          update(state)
          return true
        }
        const transaction = store.transactions.create()
        transaction.label = options.label

        remember(
          transaction,
          before,
          state,
          changes.length === 1 && changes[0]!.resource === geometry ? fields : undefined,
          geometry
        )
        return withApply(async () => {
          const committed = await commitDocumentTransaction(
            changes,
            transaction,
            () =>
              modelApplyAcceptsWork(apply) &&
              memberDraft.geometry === geometry &&
              memberDraft.animation === animation &&
              memberDraft.curves === curves &&
              (!fields || !members().some(changed)),
            () => {
              update(state)
            }
          )
          if (committed && modelApplyAcceptsWork(apply)) {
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
      isGeometryMissing: () => isGeometryMissing,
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
        isGeometryMissing = false
        update(state)
        return true
      },
      publish(state, dirty = true, geometry) {
        const child = memberDraft.geometry
        if (
          geometry &&
          (!child ||
            changed(child) ||
            isReadonlyResourcePath(seed) ||
            state.geometry !== collection.snapshot().value?.geometry)
        )
          return Promise.resolve()
        let preview = state.geometrySourceSnapshot
        if (geometry && child && state.geometry) {
          const tape = SharedTape.tapeOf(child.document)
          const changes = geometryEdits(tape, state.geometry, geometry)
          preview = tape.text.edit(changes).toString()
          if (state.geometrySourceSnapshot?.includes('\r\n'))
            preview = preview.replaceAll('\n', '\r\n')
        }

        return queue.enqueue(async () => {
          if (!modelApplyAcceptsWork(apply)) return
          await previewPublication.publish(
            async isCurrent => {
              for (const [path, source] of [
                [state.geometryPath, preview],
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
