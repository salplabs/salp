import {
  AuthoredPlanConflict,
  sameAuthoredBytes,
  type AuthoredFilePrecondition
} from '@salplabs/ide-core/workspace'
import { decodeFileText } from '@salplabs/ide-runtime/browser/shell'
import type { DocumentResource } from '~/workbench/resources/editorResources'
import type { IdeDocuments } from '~/composables/useIdeDocuments'
import type { ProjectOperation } from './projectOperation'

/** Captures disk and live inputs without replacing them with clean source-cache entries. */
export function createAuthoredPlanCapture(
  operation: ProjectOperation,
  documents: Pick<IdeDocuments, 'getResource' | 'resources'>
) {
  const inputs = new Map<string, AuthoredFilePrecondition>()
  const owners = new Map<string, ReturnType<typeof documents.getResource>>()
  const documentInputs = new Set<string>()
  let checkedOverlayRevision = -1
  const pending = new Map<string, Promise<AuthoredFilePrecondition>>()
  const key = (path: string) => path.replaceAll('\\', '/').replace(/^\.\//, '')
  function assertNoConflict(path: string) {
    for (const resource of documents.resources.forPath(path)) {
      const conflict =
        resource.kind === 'document'
          ? (resource as DocumentResource<unknown>).snapshot().sourceConflict
          : 'conflict' in resource &&
            (resource.conflict as { readonly value: boolean }).value === true
      if (conflict)
        throw new Error(
          `Resolve the external file conflict for ${path} before creating the feature.`
        )
    }
  }
  async function current(path: string): Promise<AuthoredFilePrecondition> {
    const disk = (await operation.fs.exists(path))
      ? new Uint8Array(await operation.fs.readBytes(path))
      : null
    operation.assertCurrent()
    assertNoConflict(path)
    const resource = documents.getResource(path)
    return {
      path,
      disk,
      document: resource
        ? { source: resource.snapshot().source, revision: resource.snapshot().revision }
        : null,
      overlay: operation.sources.getBytes(path)
    }
  }
  async function capture(path: string): Promise<AuthoredFilePrecondition> {
    path = key(path)
    const existing = inputs.get(path)
    if (existing) return existing
    const reading = pending.get(path)
    if (reading) return reading
    const promise = (async () => {
      await operation.run(() => documents.getResource(path)?.flush())
      const state = await current(path)
      inputs.set(path, state)
      owners.set(path, documents.getResource(path))
      if (state.document) documentInputs.add(path)
      checkedOverlayRevision = -1
      return state
    })()
    pending.set(path, promise)
    try {
      return await promise
    } finally {
      pending.delete(path)
    }
  }
  async function validate(paths: readonly string[] = [...inputs.keys()]) {
    const uniquePaths = [...new Set(paths.map(key))]
    for (const path of uniquePaths) {
      if (!inputs.has(path)) throw new Error(`No captured authored input for ${path}.`)
    }
    const actuals = await Promise.all(uniquePaths.map(path => current(path)))
    for (let index = 0; index < uniquePaths.length; index++) {
      const path = uniquePaths[index]!
      const expected = inputs.get(path)!
      const actual = actuals[index]!
      if (
        owners.get(path) !== documents.getResource(path) ||
        !sameAuthoredBytes(expected.disk, actual.disk) ||
        !sameAuthoredBytes(expected.overlay, actual.overlay) ||
        expected.document?.source !== actual.document?.source ||
        expected.document?.revision !== actual.document?.revision
      ) {
        throw new AuthoredPlanConflict(path)
      }
    }
    operation.assertCurrent()
  }
  return {
    capture,
    validate,
    assertLive() {
      operation.assertCurrent()
      // Physical writes do not change live sources. Check only open resources
      // per write; scan captured overlays again only after their owner changes.
      const livePaths = new Set(documentInputs)
      for (const resource of documents.resources.list()) {
        for (const path of resource.sourcePaths ?? [])
          if (inputs.has(key(path))) livePaths.add(key(path))
      }
      for (const path of livePaths) {
        const expected = inputs.get(path)!
        assertNoConflict(path)
        const resource = documents.getResource(path)
        if (
          resource !== owners.get(path) ||
          expected.document?.source !== resource?.snapshot().source ||
          expected.document?.revision !== resource?.snapshot().revision
        )
          throw new AuthoredPlanConflict(path)
      }
      if (checkedOverlayRevision !== operation.sources.revision) {
        for (const [path, expected] of inputs) {
          if (!sameAuthoredBytes(expected.overlay, operation.sources.getBytes(path)))
            throw new AuthoredPlanConflict(path)
        }
        checkedOverlayRevision = operation.sources.revision
      }
    },
    paths: () => [...inputs.keys()],
    async readText(path: string): Promise<string | null> {
      const state = await capture(path)
      return (
        state.document?.source ?? (state.disk === null ? null : decodeFileText(path, state.disk))
      )
    },
    async readBytes(path: string): Promise<Uint8Array | null> {
      const state = await capture(path)
      return (state.overlay ?? state.disk)?.slice() ?? null
    }
  }
}

/**
 * Paths a create would replace: on disk, captured with an editor document,
 * or open in an editor now. Captures each path (the capture keeps it as a
 * precondition), so a later write sees the same inputs.
 */
export async function authoredCreateConflicts(
  capture: Pick<ReturnType<typeof createAuthoredPlanCapture>, 'capture'>,
  documents: Pick<IdeDocuments, 'getByPath'>,
  paths: Iterable<string>
): Promise<string[]> {
  const pathList = [...paths]
  const states = await Promise.all(pathList.map(path => capture.capture(path)))
  const existing: string[] = []
  for (let index = 0; index < pathList.length; index++) {
    const path = pathList[index]!
    const state = states[index]!
    if (state.disk !== null || state.document !== null || documents.getByPath(path))
      existing.push(path)
  }
  return existing
}

/** Paths open in an editor with unsaved changes. */
export function unsavedDocumentPaths(
  documents: Pick<IdeDocuments, 'resources'>,
  paths: Iterable<string>
): string[] {
  return [...new Set(paths)].filter(path =>
    documents.resources.forPath(path).some(resource => resource.dirty.value)
  )
}
