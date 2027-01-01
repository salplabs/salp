import {
  createPreviewResource,
  createReadonlyResource,
  type AnyEditorResource
} from '../resources/editorResources'
import type { EditorSessionFactoryContext, EditorSessionSetup } from './editorDefinitions'
import { documentPathSuffix, normalizeDocumentPath } from './documentIdentity'

let previewResourceSequence = 0

/** Shared helpers for feature-owned session factories registered at composition root. */
export function createSessionTools({ resources }: Pick<EditorSessionFactoryContext, 'resources'>) {
  const { services } = resources
  const acquire = <T extends AnyEditorResource>(key: string, factory: () => T) =>
    resources.acquire(key, factory)

  const readExternalText = async (path: string) =>
    services.readExternalText
      ? await services.readExternalText(path)
      : services.readText
        ? await services.readText(path)
        : undefined
  /**
   * Shows a file as text, which is where every editor starts. `readsJson` is for one that shows
   * `parsed`. Most of them read the text themselves.
   */
  const sourceResource = (path: string, { readsJson = false } = {}) => {
    const handle = resources.acquireDocument(path)
    if (!readsJson) return handle
    const stopReading = handle.resource.readJson()
    return {
      ...handle,
      release() {
        stopReading()
        handle.release()
      }
    }
  }
  const previewResource = (kind: string, path: string, variant = 'runtime') => {
    const family = `preview:${kind}:${variant}:`
    const moved = resources
      .forPath(path)
      .find(resource => resource.kind === 'preview' && resource.identity.startsWith(family))
    let identity = moved?.identity ?? `${family}${normalizeDocumentPath(path)}`
    // A retained viewer follows its renamed source. Recreating the old source
    // must not attach to that viewer's generations or dispose its runtime.
    if (!moved && resources.list().some(resource => resource.identity === identity))
      identity = `${identity}:instance:${++previewResourceSequence}`
    return acquire(identity, () => {
      let currentPath = path
      return {
        ...createPreviewResource<unknown>(identity, value =>
          (value as { dispose?: () => void }).dispose?.()
        ),
        get sourcePaths() {
          return [currentPath]
        },
        remapPath(from: string, to: string) {
          const suffix = documentPathSuffix(currentPath, from)
          if (suffix !== null) currentPath = `${to}${suffix}`
        }
      }
    })
  }
  return { acquire, sourceResource, previewResource, readExternalText, services }
}

export function createSession(
  resources: EditorSessionSetup['resources'],
  context: EditorSessionFactoryContext,
  contextKey?: string
): EditorSessionSetup {
  // Preview contexts already read buffer, project, then vanilla, and answer
  // a `__vanilla__/` tab path over that path's own release.
  const { services } = context.resources
  const readContext = () => services.getContext?.(contextKey!)
  return {
    resources,
    ...(contextKey ? { context: readContext } : {})
  }
}

export function createFileSession(context: EditorSessionFactoryContext): EditorSessionSetup {
  if (context.tab.kind !== 'file')
    throw new Error('File session factory received another tab kind.')
  const { sourceResource } = createSessionTools(context)
  return { resources: [sourceResource(context.tab.path)] }
}

export function createAudioSession(context: EditorSessionFactoryContext): EditorSessionSetup {
  if (context.tab.kind !== 'audio')
    throw new Error('Audio session factory received another tab kind.')
  const { acquire, services } = createSessionTools(context)
  return {
    resources: [
      acquire(`readonly:${normalizeDocumentPath(context.tab.path)}`, () =>
        createReadonlyResource({
          identity: `readonly:${normalizeDocumentPath(context.tab.path)}`,
          loader: async () =>
            services.readBytes ? services.readBytes(context.tab.path) : new Uint8Array()
        })
      )
    ]
  }
}

export function createDiffSession(context: EditorSessionFactoryContext): EditorSessionSetup {
  if (context.tab.kind !== 'diff')
    throw new Error('Diff session factory received another tab kind.')
  const { acquire, services } = createSessionTools(context)
  return {
    context: () => services.getContext?.('git'),
    resources: [
      acquire(`readonly:diff:${context.tab.id}`, () =>
        createReadonlyResource({
          identity: `readonly:diff:${context.tab.id}`,
          loader: async () => (context.tab.kind === 'diff' ? context.tab.patch : '')
        })
      )
    ]
  }
}
