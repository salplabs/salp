import type { EditorDocument } from '@salplabs/pegea/document'
import { valueOf } from '@salplabs/json-source/tape'
import {
  createProjectDocumentResource,
  createPreviewResource,
  createReadonlyResource,
  type AnyEditorResource
} from '../resources/editorResources'
import type { EditorSessionFactoryContext, EditorSessionSetup } from './editorDefinitions'
import { documentPathSuffix, normalizeDocumentPath } from './documentIdentity'
import { isJsonDocumentPath } from '../lsp/documentPathKinds'

let previewResourceSequence = 0

export const readJsonDocument = (document: EditorDocument): unknown => valueOf(document, document)
export const readOptionalJsonDocument = (document: EditorDocument): unknown =>
  document.text.length ? valueOf(document, document) : null

// A shared history can keep a document alive after its last tab closes.
export function documentLocation(path: string, kind: 'text' | 'json') {
  return {
    identity: `document:${kind}:${normalizeDocumentPath(path)}`,
    path: () => path,
    isJson: () => kind === 'json',
    remapPath(from: string, to: string) {
      const suffix = documentPathSuffix(path, from)
      if (suffix === null) return
      path = to + suffix
      kind = isJsonDocumentPath(path) ? 'json' : 'text'
    }
  }
}

type SourceResourceOptions = {
  load?: (path: string) => Promise<string | undefined>
  revert?: (path: string) => Promise<string | undefined>
  /** The file may not exist yet; saving it creates it. */
  optional?: boolean
  /** Empty JSON source parses as null instead of an error. */
  allowEmpty?: boolean
  readsTextOnly?: boolean
}

/** Shared helpers for feature-owned session factories registered at composition root. */
export function createSessionTools(
  context: Pick<EditorSessionFactoryContext, 'resources' | 'services'>
) {
  const { resources, services } = context
  const acquire = <T extends AnyEditorResource>(
    key: string,
    factory: () => T,
    readsTextOnly?: boolean
  ) => resources.acquire(key, factory, readsTextOnly)

  const readExternalText = async (path: string) =>
    services.readExternalText
      ? await services.readExternalText(path)
      : services.readText
        ? await services.readText(path)
        : undefined
  const sourceResource = (
    path: string,
    kind: 'json' | 'text' = 'text',
    options: SourceResourceOptions = {}
  ) => {
    const { load, revert, optional = false, allowEmpty = false, readsTextOnly = false } = options
    const location = documentLocation(path, kind)
    return acquire(
      location.identity,
      () => {
        const readJson = optional || allowEmpty ? readOptionalJsonDocument : readJsonDocument
        const resource = createProjectDocumentResource<unknown>({
          identity: location.identity,
          path: location.path,
          parse: async source => source,
          get readValue() {
            return location.isJson() ? readJson : undefined
          },
          load: () => (load ?? readExternalText)(location.path()),
          revert: () => (revert ?? readExternalText)(location.path()),
          optional,
          allowEmpty,
          services: {
            previewEdit: services.previewEdit,
            publishOverlay: (path, source, dirty) => services.publishOverlay?.(path, source, dirty),
            saveText: (path, source) => {
              if (!services.saveText) throw new Error('Text saving is not available.')
              return services.saveText(path, source)
            },
            readExternalText
          }
        })
        resource.remapPath = location.remapPath
        return resource
      },
      readsTextOnly
    )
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
  const readContext = () => context.services.getContext?.(contextKey!)
  return {
    resources,
    ...(contextKey ? { context: readContext } : {})
  }
}

export function createFileSession(context: EditorSessionFactoryContext): EditorSessionSetup {
  if (context.tab.kind !== 'file')
    throw new Error('File session factory received another tab kind.')
  const { sourceResource } = createSessionTools(context)
  const kind = isJsonDocumentPath(context.tab.path) ? 'json' : 'text'
  return { resources: [sourceResource(context.tab.path, kind, { readsTextOnly: true })] }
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
  const { acquire } = createSessionTools(context)
  return {
    context: () => context.services.getContext?.('git'),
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
