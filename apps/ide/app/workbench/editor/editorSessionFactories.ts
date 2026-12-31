import type { EditorDocument } from '@salpland/pegea/document'
import { valueOf } from '@salpland/json-source/tape'
import {
  createProjectDocumentResource,
  createPreviewResource,
  createReadonlyResource,
  type AnyEditorResource
} from '../resources/editorResources'
import type { EditorSessionFactoryContext, EditorSessionSetup } from './editorDefinitions'
import { documentPathSuffix, normalizeDocumentPath } from './documentIdentity'
import { isJsonDocumentPath } from '../lsp/documentPathKinds'
import { materializeJson } from '@salpland/protocol'

let previewResourceSequence = 0

export const readJsonDocument = (document: EditorDocument): unknown => valueOf(document, document)
export const readOptionalJsonDocument = (document: EditorDocument): unknown =>
  document.text.length ? valueOf(document, document) : null

/** Shared helpers for feature-owned session factories registered at composition root. */
export function createSessionTools(context: EditorSessionFactoryContext) {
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
  // Editor documents are held, edited, cloned and frozen, so they are plain
  // values: decode the parser's lazy view once.
  const parseJson = async (source: string) =>
    services.parseJsonc ? materializeJson(await services.parseJsonc(source)) : JSON.parse(source)
  const sourceResource = (
    path: string,
    parser = 'text',
    parse: (source: string) => Promise<unknown> | unknown = source => source,
    load?: (path: string) => Promise<string | undefined>,
    revert?: (path: string) => Promise<string | undefined>,
    /** The file may not exist yet; saving it creates it. */
    optional = false,
    readsTextOnly = false
  ) => {
    const identity = `document:${parser}:${normalizeDocumentPath(path)}`
    const useSharedTape = parser === 'json' && parse === parseJson
    const handle = acquire(
      identity,
      () => {
        let currentPath = path
        const resource = createProjectDocumentResource<unknown>({
          identity,
          path: () => currentPath,
          ...(useSharedTape
            ? { readValue: optional ? readOptionalJsonDocument : readJsonDocument }
            : { parse: async source => await parse(source) }),
          load: () => (load ?? readExternalText)(currentPath),
          revert: () => (revert ?? readExternalText)(currentPath),
          optional,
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
        resource.remapPath = (from, to) => {
          const suffix = documentPathSuffix(currentPath, from)
          if (suffix !== null) currentPath = `${to}${suffix}`
        }
        return resource
      },
      readsTextOnly
    )
    return handle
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
  return { acquire, sourceResource, previewResource, readExternalText, parseJson, services }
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
  const { sourceResource, parseJson } = createSessionTools(context)
  const parser = isJsonDocumentPath(context.tab.path) ? 'json' : 'text'
  const handle = sourceResource(
    context.tab.path,
    parser,
    parser === 'json' ? parseJson : source => source,
    undefined,
    undefined,
    false,
    true
  )
  return { resources: [handle] }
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
