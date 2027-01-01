import { Cell } from '~/shared/cell'
import { TapeReader } from '@salplabs/json-source/tape'
import { createEffect, createMemo, getOwner, untrack } from '@solidjs/signals'
import { createLifetime } from '~/shared/owner'
import { resourcePort } from '~/workbench/resources/resourcePort'
import { animationEditorDataPath } from '~/workbench/editor/studioFiles'
import { type DocumentResource } from '~/workbench/resources/editorResources'
import { type EditorResourceHandle } from '~/workbench/resources/editorResourceStore'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'

export type ModelSourceBinding = {
  geometryPath?: string | null
  animationPath?: string | null
}

type ModelPaths = Required<ModelSourceBinding>

/** Also if both have no file. */
export const isSamePath = (left: string | null | undefined, right: string | null | undefined) =>
  normalizeDocumentPath(left ?? '') === normalizeDocumentPath(right ?? '')

export type ModelMembers = {
  geometry: DocumentResource | null
  animation: DocumentResource | null
  curves: DocumentResource | null
}

function documents(members: ModelMembers) {
  return Object.values(members).filter((member): member is DocumentResource => !!member)
}

/** A binding retains the source documents and their parsed JSON for as long as the model uses them. */
export function createModelSources(
  acquireDocument: (path: string) => EditorResourceHandle<DocumentResource>,
  project: () => void
) {
  const owner = getOwner()
  const empty: ModelMembers = { geometry: null, animation: null, curves: null }
  const sources = new Cell(empty)
  let binding: { stop(): void; release(): void } | undefined
  const isBoundTo = ({ geometryPath, animationPath }: ModelPaths) =>
    !!binding &&
    isSamePath(sources.now.geometry?.path, geometryPath) &&
    isSamePath(sources.now.animation?.path, animationPath)

  function bind(next: ModelSourceBinding) {
    const previous = binding
    previous?.stop()
    const geometry = next.geometryPath ? acquireDocument(next.geometryPath) : null
    const animation = next.animationPath ? acquireDocument(next.animationPath) : null
    const curves = next.animationPath
      ? acquireDocument(animationEditorDataPath(next.animationPath))
      : null
    const handles = [geometry, animation, curves].filter(
      (handle): handle is EditorResourceHandle<DocumentResource> => !!handle
    )
    const readers = handles.map(handle => new TapeReader(handle.resource.document, () => {}))
    sources.set({
      geometry: geometry?.resource ?? null,
      animation: animation?.resource ?? null,
      curves: curves?.resource ?? null
    })

    previous?.release()
    const observation = createLifetime(owner)
    binding = {
      stop: observation.dispose,
      release() {
        for (const reader of readers) reader.dispose()
        for (const handle of handles) handle.release()
      }
    }
    const members = sources.now
    observation.run(() => {
      const revisions = createMemo(
        () => Object.values(members).map(resource => resource?.read().revision),
        {
          equals: (before, next) =>
            before?.length === next.length &&
            next.every((value, index) => Object.is(value, before[index]))
        }
      )
      createEffect(revisions, () => untrack(project))
    })
  }
  return {
    get bound() {
      return !!binding
    },
    get current() {
      return sources.now
    },
    sourceDocuments: resourcePort(() => sources.value),
    members: () => documents(sources.now),
    readMembers: () => documents(sources.value),
    bind,
    isBoundTo,
    ensure(paths: ModelPaths) {
      if (!isBoundTo(paths)) bind(paths)
    },
    pathsOf(state: ModelPaths): () => ModelPaths {
      const { geometry, animation } = sources.now
      if (!isBoundTo(state)) return () => state
      return () => ({
        geometryPath: geometry?.path ?? null,
        animationPath: animation?.path ?? null
      })
    },
    dispose() {
      binding?.stop()
      binding?.release()
      binding = undefined
      sources.set(empty)
    }
  }
}
