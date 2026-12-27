import {
  createEffect,
  createMemo,
  onCleanup,
  until,
  untrack,
  type Accessor
} from '@solidjs/signals'
import { createLifetime } from '~/runtime/owner'
import { packFolder } from '~/shared/vanillaPackPaths'
import { IMAGE_EXTENSIONS } from '@salpland/ide-runtime/protocol'
import type { OpenedProject } from '@salpland/ide-runtime/browser/shell'
import { imageBytesToPreviewUrl } from '~/shared/image/imageCodec'
import type { TexturePreviewResolver } from '~/workbench/codemirror/texturePreviewKey'
const MAX_CACHED_PREVIEWS = 64

/** Demand-loaded texture reads belong to the project, never the pane requesting them. */
export function useTexturePreviews(options: {
  project: Accessor<OpenedProject | null>
  currentProject?: () => OpenedProject | null
  packRoots: Accessor<Record<string, string>>
}): TexturePreviewResolver {
  const lifetime = createLifetime()
  const cache = new Map<
    string,
    { promise: Promise<string | null>; pending: boolean; dispose(): void }
  >()
  let activeProject: OpenedProject | null = null
  function clear() {
    for (const entry of cache.values()) entry.dispose()
    cache.clear()
  }
  createEffect(options.project, project => {
    if (project !== activeProject) {
      clear()
      activeProject = project
    }
  })
  onCleanup(clear)
  return texture => {
    const project = options.currentProject ? options.currentProject() : untrack(options.project)
    if (project !== activeProject) {
      clear()
      activeProject = project
    }
    if (!project || !lifetime.active) return Promise.resolve(null)
    const root = packFolder('resourcePack', untrack(options.packRoots))
    const relative = texture.replace(/^\/+/, '')
    const base = root ? `${root}/${relative}` : relative
    // Only concurrent hovers can share a read. A later one may see a changed or new file.
    const previous = cache.get(base)
    if (previous?.pending) return previous.promise
    previous?.dispose()
    cache.delete(base)
    const candidates = IMAGE_EXTENSIONS.some(extension =>
      base.toLowerCase().endsWith(`.${extension}`)
    )
      ? [base]
      : IMAGE_EXTENSIONS.map(extension => `${base}.${extension}`)
    const job = lifetime.run(() => createLifetime())
    const abort = new AbortController()
    let url: string | null = null
    const read = job.run(() => {
      onCleanup(() => {
        abort.abort()
        if (url) URL.revokeObjectURL(url)
        url = null
      })
      return createMemo<{ url: string | null } | null>(
        async () => {
          abort.signal.throwIfAborted()
          const matches = await Promise.all(
            candidates.map(path => project.fs.exists(path).catch(() => false))
          )
          abort.signal.throwIfAborted()
          const path = candidates.find((_, index) => matches[index])
          if (!path) return { url: null }
          const bytes = await project.fs.readBytes(path)
          abort.signal.throwIfAborted()
          const next = await imageBytesToPreviewUrl(path, bytes)
          if (abort.signal.aborted) {
            URL.revokeObjectURL(next)
            throw abort.signal.reason
          }
          url = next
          return { url: next }
        },
        { loadingValue: null }
      )
    })
    const promise = job
      .run(() => until(() => read() ?? undefined, { signal: abort.signal }))
      .then(
        answer => answer.url,
        () => null
      )
    const entry = { promise, pending: true, dispose: job.dispose }
    cache.set(base, entry)
    void promise.then(() => {
      entry.pending = false
    })
    if (cache.size > MAX_CACHED_PREVIEWS) {
      const oldest = cache.keys().next().value!
      cache.get(oldest)!.dispose()
      cache.delete(oldest)
    }
    return promise
  }
}
