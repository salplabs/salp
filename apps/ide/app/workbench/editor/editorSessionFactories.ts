import type { IdeFileTab, IdeMediaTab, IdeDiffTab } from '~/workbench/tabs/ideTabs'
import {
  createPreviewResource,
  createReadonlyResource,
  type AnyEditorResource
} from '~/workbench/resources/editorResources'
import type { EditorSessionFactoryContext, EditorSessionSetup } from './editorDefinitions'
import { normalizeDocumentPath } from './documentIdentity'
import { extensionOf, mimeForPath } from './mediaKinds'

/** Shared helpers for feature-owned session factories registered at composition root. */
export function createSessionTools({ resources }: Pick<EditorSessionFactoryContext, 'resources'>) {
  const { services } = resources
  const acquire = <T extends AnyEditorResource>(key: string, factory: () => T) =>
    resources.acquire(key, factory)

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
  const previewResource = (kind: string, path: string, variant = 'runtime') =>
    resources.acquireAt(`preview:${kind}:${variant}`, path, (identity, file) => ({
      ...createPreviewResource<unknown>(identity, value =>
        (value as { dispose?: () => void }).dispose?.()
      ),
      get sourcePaths() {
        return [file.path]
      }
    }))
  return { acquire, sourceResource, previewResource, services }
}

export function createFileSession(
  context: EditorSessionFactoryContext<IdeFileTab>
): EditorSessionSetup {
  const { sourceResource } = createSessionTools(context)
  return { resources: [sourceResource(context.tab.path)] }
}

/** A sound that the browser can play, or a bank whose sounds have to be decoded first. */
export type Sound = { url: string } | { bank: Uint8Array }

export function createAudioSession(
  context: EditorSessionFactoryContext<IdeMediaTab>
): EditorSessionSetup {
  const { acquire, services } = createSessionTools(context)
  const { path } = context.tab
  const identity = `readonly:${normalizeDocumentPath(path)}`
  function soundOf(bytes: Uint8Array<ArrayBuffer>): Sound {
    if (extensionOf(path) === 'fsb') return { bank: bytes }
    return { url: URL.createObjectURL(new Blob([bytes], { type: mimeForPath(path) })) }
  }
  function createSound() {
    const sound = createReadonlyResource<Sound>({
      identity,
      loader: async () => soundOf(new Uint8Array(await services.readBytes(path))),
      disposeValue(sound) {
        if ('url' in sound) URL.revokeObjectURL(sound.url)
      }
    })
    const stop = services.subscribeBytes(
      path,
      bytes => void sound.load(async () => soundOf(new Uint8Array(bytes)))
    )
    return {
      ...sound,
      dispose() {
        stop()
        sound.dispose()
      }
    }
  }
  return { resources: [acquire(identity, createSound)] }
}

export function createDiffSession(
  context: EditorSessionFactoryContext<IdeDiffTab>
): EditorSessionSetup {
  const { acquire, services } = createSessionTools(context)
  return {
    context: services.contexts.git,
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
