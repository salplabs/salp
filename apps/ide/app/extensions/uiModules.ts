import { createEffect, onCleanup } from '@solidjs/signals'
import type {
  UiExtensionActivate,
  UiExtensionAssets,
  UiExtensionHost
} from '@salplabs/ide-extension-api'
import type { InstalledExtension } from '@salplabs/ide-runtime/browser/shell'
import { Cell } from '~/shared/cell'
import type { InstalledExtensions } from './installedExtensions'

/** What the build command of `packages/extension-sdk` exports from `extension.js`. */
type UiModule = UiExtensionAssets & { apiVersion: number; activate: UiExtensionActivate }
type Loaded = { source: string; remove(): void }

/** Runs the module, which finds Solid and our components in a table instead of imports. */
async function importModule(source: string): Promise<UiModule> {
  const { apiVersion, modules } = await import('virtual:salp-shared-modules')
  // Not with the module, which fails where it looks for a table of another version.
  const built = /salp\.ui-extension\/(\d+)/.exec(source)?.[1]
  if (built && Number(built) !== apiVersion)
    throw new Error(`It was built for version ${built} of the UI API, but Salp has ${apiVersion}.`)
  Object.assign(globalThis, { [Symbol.for(`salp.ui-extension/${apiVersion}`)]: modules })
  const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
  try {
    const module = (await import(/* @vite-ignore */ url)) as Partial<UiModule>
    if (module.apiVersion !== apiVersion || typeof module.activate !== 'function')
      throw new Error('Its UI module was not made with the build command for extensions.')
    return module as UiModule
  } finally {
    URL.revokeObjectURL(url)
  }
}

/** Runs the UI of the extensions that the user trusts, for as long as they apply. */
export function loadUiModules(
  host: UiExtensionHost,
  installed: Pick<InstalledExtensions, 'list' | 'uiSource'>,
  load: (source: string) => Promise<UiModule> = importModule
) {
  const loaded = new Map<string, Loaded>()
  const errors = new Cell<Readonly<Record<string, string>>>({})
  let revision = 0

  function unload(id: string) {
    loaded.get(id)?.remove()
    loaded.delete(id)
  }

  async function show(extension: InstalledExtension, isCurrent: () => boolean) {
    const { id, name, version, description, icon } = extension
    // Another version can have the same code, and a local copy changes without a new version.
    const source = await installed.uiSource(id)
    if (!isCurrent() || loaded.get(id)?.source === source) return
    const module = await load(source)
    if (!isCurrent()) return
    unload(id)
    const manifest = {
      id,
      name,
      version,
      description: description ?? undefined,
      icon: icon ?? undefined,
      contributes: { ui: { path: '' } }
    }
    const remove = host.install(manifest, module.activate, {
      styles: module.styles,
      icons: module.icons
    })
    loaded.set(id, { source, remove })
    await host.enable(id)
    const failure = host.getSnapshot().extensions.find(item => item.id === id)?.error
    if (failure) throw new Error(failure)
  }

  createEffect(
    () => installed.list().extensions,
    extensions => {
      const request = ++revision
      const isCurrent = () => request === revision
      const wanted = extensions.filter(
        extension => extension.trusted === true && extension.contributes.includes('ui')
      )
      for (const id of [...loaded.keys()])
        if (!wanted.some(extension => extension.id === id)) unload(id)
      errors.set({})
      for (const extension of wanted)
        show(extension, isCurrent).catch(cause => {
          if (!isCurrent()) return
          unload(extension.id)
          const message = cause instanceof Error ? cause.message : String(cause)
          errors.set({ ...errors.now, [extension.id]: message })
        })
    }
  )
  onCleanup(() => {
    revision++
    for (const id of [...loaded.keys()]) unload(id)
  })
  return {
    /** Why the UI of an extension doesn't run. */
    errors: () => errors.value
  }
}
