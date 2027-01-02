import { createEffect, createMemo, createSignal, onCleanup } from '@solidjs/signals'
import {
  assertPhase,
  createGenerationGate,
  phaseAllows,
  type GenerationGate
} from '@salplabs/task-queue'

import { decodeFileText } from '@salplabs/ide-runtime/browser/shell'
import { nullIfMissing } from './notFound'
import type { OpenedFileStore } from './openedFiles'
import type {
  AnyEditorResource,
  BinaryResource,
  DocumentResource
} from '~/workbench/resources/editorResources'
import type { WorkspaceDocuments } from './useWorkspaceDocuments'

/** Private conflict-resolve phase. resolve() owns bump/begin/finish. */

type ConflictResolvePhase = 'idle' | 'busy' | 'inactive'
type ConflictResolveMachine = {
  phase: ConflictResolvePhase
  gate: GenerationGate
  active: boolean
}

function initialConflictResolve(): ConflictResolveMachine {
  return { phase: 'idle', gate: createGenerationGate(), active: true }
}

function beginConflictBusy(state: ConflictResolveMachine): {
  state: ConflictResolveMachine
  token: number
} {
  assertPhase(state.phase, ['idle', 'busy'] as const, 'busy')
  const token = state.gate.bump()
  return { state: { ...state, phase: 'busy' }, token }
}

function finishConflictWork(state: ConflictResolveMachine, token?: number): ConflictResolveMachine {
  if (token !== undefined && !state.gate.isCurrent(token)) return state
  if (!phaseAllows(state.phase, ['busy'] as const)) return state
  return { ...state, phase: 'idle' }
}

function deactivateConflicts(state: ConflictResolveMachine): ConflictResolveMachine {
  state.gate.dispose()
  return { phase: 'inactive', gate: state.gate, active: false }
}

function conflictsAcceptWork(state: ConflictResolveMachine): boolean {
  return state.active && !state.gate.disposed && phaseAllows(state.phase, ['idle', 'busy'] as const)
}

type ConflictedResource = DocumentResource | BinaryResource<unknown>

function isConflictResource(resource: AnyEditorResource): resource is ConflictedResource {
  return (
    ((resource.kind === 'document' &&
      'sourceConflict' in resource &&
      'externalSourceText' in resource) ||
      (resource.kind === 'binary' && 'conflict' in resource && 'externalBytes' in resource)) &&
    'resolveConflict' in resource
  )
}

function hasConflict(resource: ConflictedResource) {
  return resource.kind === 'document'
    ? resource.snapshot().sourceConflict
    : resource.snapshot().conflict
}

/** Conflicts for original files have their own lifetime, independent of project recovery. */
export function useOpenedFileConflicts(files: OpenedFileStore, documents: WorkspaceDocuments) {
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  let machine: ConflictResolveMachine = initialConflictResolve()
  const conflictsNow = () =>
    documents.resources.list().filter(isConflictResource).filter(hasConflict)
  const conflicts = createMemo(() =>
    documents.resources
      .read()
      .filter(isConflictResource)
      .filter(resource =>
        resource.kind === 'document' ? resource.sourceConflict.value : resource.conflict.value
      )
  )
  const choiceRead = createMemo(() => {
    void files.count()
    const paths = new Set(
      conflicts()
        .flatMap(resource => resource.sourcePaths ?? [])
        .filter(path => files.has(path))
    )
    return [...paths].map(path => {
      const displayPath = files.displayPath(path)
      return {
        path,
        displayPath,
        label: displayPath.replaceAll('\\', '/').split('/').at(-1) || displayPath
      }
    })
  })
  const choices = choiceRead
  const stopActivation = documents.subscribeActivation(() => {
    machine.gate.bump()
    machine = finishConflictWork({ ...machine, phase: 'idle' })
    setBusy(() => false)
    setError(() => null)
  })
  onCleanup(stopActivation)
  createEffect(choiceRead, current => {
    if (!current.length) setError(() => null)
  })
  onCleanup(() => {
    machine = deactivateConflicts(machine)
    setBusy(() => false)
    setError(() => null)
  })

  async function resolve(path: string, useDisk: boolean): Promise<boolean> {
    if (!conflictsAcceptWork(machine) || machine.phase === 'busy' || !files.has(path)) return false
    const targets = conflictsNow()
      .filter(resource => resource.sourcePaths?.includes(path))
      .map(resource => ({
        resource,
        revision: resource.snapshot().revision
      }))
    if (!targets.length) return false
    const controller = documents.controller
    const started = beginConflictBusy(machine)
    machine = started.state
    const token = started.token
    const operation = controller.captureOperation(
      () =>
        conflictsAcceptWork(machine) &&
        machine.gate.isCurrent(token) &&
        documents.controller === controller &&
        files.has(path)
    )
    const areRegistered = () =>
      targets.every(({ resource }) => documents.resources.forPath(path).includes(resource))
    setBusy(() => true)
    setError(() => null)
    try {
      // Re-read the original: another program may have changed it again since Save failed.
      const bytes = await operation.run(() => nullIfMissing(() => files.readBytes(path)))
      if (!operation.isCurrent() || !areRegistered()) return false
      if (useDisk && !bytes)
        throw new Error('The file was deleted. Keep your version to create it again.')
      if (targets.some(({ resource, revision }) => resource.snapshot().revision !== revision)) {
        throw new Error('The file changed while resolving the conflict. Try again.')
      }
      for (const { resource, revision } of targets) {
        if (!hasConflict(resource)) continue
        if (!operation.isCurrent() || !documents.resources.forPath(path).includes(resource))
          return false
        if (resource.snapshot().revision !== revision)
          throw new Error('The file changed while resolving the conflict. Try again.')
        if (resource.kind === 'document') {
          const text = bytes && decodeFileText(files.displayPath(path), bytes)
          if (!resource.observeExternalSource(text, revision))
            throw new Error('The file changed while resolving the conflict. Try again.')
        } else resource.observeExternalBytes(bytes, revision)
        if (!(await operation.run(() => resource.resolveConflict(useDisk, revision)))) {
          throw new Error('The file changed while resolving the conflict. Try again.')
        }
      }
      return true
    } catch (cause) {
      if (
        operation.isCurrent() &&
        areRegistered() &&
        conflictsNow().some(resource => resource.sourcePaths?.includes(path))
      ) {
        setError(() => (cause instanceof Error ? cause.message : String(cause)))
      }
      return false
    } finally {
      if (machine.gate.isCurrent(token)) {
        machine = finishConflictWork(machine, token)
        setBusy(false)
      }
    }
  }
  return { choices, busy, error, resolve }
}
