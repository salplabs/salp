import { createMemo, createSignal, onCleanup } from '@solidjs/signals'
import type { ExtensionRecord } from '@salplabs/ide-runtime/protocol'
import { writeClipboardText } from '@salplabs/ui'

import { bundledExtensions } from './bundled'
import { createPanelDraft } from '~/shell/sidebar/draft'
import type { ExtensionsHost } from './extensionsHost'
import { usePanelOwner, type PanelDependencies } from '~/shell/sidebar/owner'

export type ExtensionRow = {
  key: string
  name: string
  description: string
  icon: string
  version?: string
  enabled: boolean
  /** Whether its switch does anything. */
  controllable: boolean
  errors: string[]
}
type Scope = 'bundled' | ExtensionRecord['scope']

const bundledBuildExtensions = bundledExtensions.filter(manifest => !manifest.contributes?.ui)
const HOOKS = ['loaders', 'transformers', 'finalizers', 'rules'] as const

const keyOf = (record: ExtensionRecord) => `${record.scope}:${record.directory}`
const nameOf = (record: ExtensionRecord) => record.manifest?.name || record.directory
const hasBuildHooks = (record: ExtensionRecord) =>
  HOOKS.some(kind => (record.manifest?.contributes?.[kind]?.length ?? 0) > 0)
/** Disabling an extension only turns off its themes. Build hooks still run. */
const canSetEnabled = (record: ExtensionRecord, enabled: boolean) =>
  !!record.manifest && record.themes.length > 0 && (enabled || !hasBuildHooks(record))
function describe({ manifest, themes }: ExtensionRecord) {
  if (!manifest) return 'Invalid manifest — check extension.json'
  if (manifest.description) return manifest.description
  return themes.length
    ? `${themes.length} color theme${themes.length === 1 ? '' : 's'}`
    : manifest.id
}

export type Extensions = ReturnType<typeof createExtensions>

/** What the Extensions view reads and does: the built-in ones, and those of project and user. */
export function createExtensions(
  options: PanelDependencies<ExtensionsHost> & {
    uiExtensions?: import('@salplabs/ide-extension-api').UiExtensionHost | null
  }
) {
  const { host, uiExtensions: ui } = options
  const owner = usePanelOwner(options)
  const revision = owner.revision
  const [draft, update] = createPanelDraft(host, 'extensions', { filter: '' })
  const [builtIn, setBuiltIn] = createSignal(ui?.getSnapshot().extensions ?? [])
  if (ui) onCleanup(ui.subscribe(() => setBuiltIn(ui.getSnapshot().extensions)))
  const [busy, setBusy] = createSignal(() => (revision(), false))
  const records = () => host.extensionHost?.records() ?? []
  const resolve = (key: string | null) => records().find(record => keyOf(record) === key)
  const loading = () => host.extensionHost?.loading() ?? false

  const rows = createMemo(() => {
    const query = draft.filter.toLowerCase()
    const matches = (...texts: (string | undefined)[]) =>
      !query || texts.some(text => text?.toLowerCase().includes(query))
    const found: Record<Scope, ExtensionRow[]> = { bundled: [], workspace: [], global: [] }
    for (const { id, name, description = '', version } of bundledBuildExtensions)
      if (matches(name, id, description))
        found.bundled.push({
          key: `bundled-build:${id}`,
          name,
          description,
          icon: 'puzzle',
          version,
          enabled: true,
          controllable: false,
          errors: []
        })
    for (const {
      id,
      name,
      description = '',
      icon = 'puzzle',
      version,
      enabled,
      error
    } of builtIn())
      if (matches(name, description))
        found.bundled.push({
          key: `bundled:${id}`,
          name,
          description,
          icon,
          version,
          enabled,
          controllable: true,
          errors: error ? [error] : []
        })
    for (const record of records())
      if (matches(nameOf(record), record.manifest?.id, record.manifest?.description))
        found[record.scope].push({
          key: keyOf(record),
          name: nameOf(record),
          description: describe(record),
          icon: record.manifest?.icon || 'puzzle',
          version: record.manifest?.version,
          enabled: record.enabled,
          controllable: canSetEnabled(record, false),
          errors: record.errors.map(entry => entry.message)
        })
    return found
  })

  function enable(key: string, enabled: boolean) {
    if (key.startsWith('bundled:')) {
      const id = key.slice('bundled:'.length)
      if (enabled) void ui?.enable(id)
      else ui?.disable(id)
      return
    }
    const record = resolve(key)
    const extensions = host.extensionHost
    if (record && extensions && canSetEnabled(record, enabled) && !loading() && !busy())
      owner.run(() => extensions.setEnabled(record, enabled))
  }
  function requestDelete(record: ExtensionRecord) {
    const extensions = host.extensionHost
    if (!extensions || busy()) return
    const { current } = owner.capture()
    const admitted = () => current() && host.extensionHost === extensions
    const description = `Delete ${nameOf(record)} and its files?`
    owner.confirm({
      title: 'Delete extension',
      description,
      confirmLabel: 'Delete',
      danger: true,
      async run() {
        if (!admitted()) return
        setBusy(true)
        try {
          await host.withDirtyGuard(
            async () => {
              if (admitted()) await extensions.deleteExtension(record)
            },
            'Delete extension',
            description
          )
        } finally {
          if (current()) setBusy(false)
        }
      }
    })
  }
  function rowMenu(key: string | null) {
    const record = resolve(key)
    const extensions = host.extensionHost
    if (!record || !extensions) return owner.menu([])
    return owner.menu([
      ...(canSetEnabled(record, !record.enabled)
        ? [
            [
              {
                label: record.enabled
                  ? 'Disable'
                  : hasBuildHooks(record)
                    ? 'Enable Themes'
                    : 'Enable',
                icon: record.enabled ? 'circle-pause' : 'circle-play',
                run: () => {
                  if (resolve(key) === record) enable(keyOf(record), !record.enabled)
                }
              }
            ]
          ]
        : []),
      ...(record.enabled && record.themes.length
        ? [
            [
              {
                label: 'Set Color Theme',
                icon: 'palette',
                children: [
                  record.themes.map(theme => ({
                    label: theme.label,
                    icon: theme.document.mode === 'dark' ? 'moon' : 'sun',
                    run: () =>
                      extensions.setTheme(
                        record.scope,
                        theme.document.mode,
                        extensions.themeKey(theme)
                      )
                  }))
                ]
              }
            ]
          ]
        : []),
      [
        {
          label: 'Copy Extension ID',
          icon: 'copy',
          disabled: !record.manifest,
          run: () => writeClipboardText(record.manifest!.id)
        },
        {
          label: 'Delete…',
          icon: 'trash-2',
          danger: true,
          run: () => requestDelete(record)
        }
      ]
    ])
  }

  return {
    revision,
    filter: () => draft.filter,
    setFilter: (filter: string) => update({ filter }),
    available: () => !!host.extensionHost || !!ui,
    installedCount: () => records().length + builtIn().length + bundledBuildExtensions.length,
    loading,
    error: () => host.extensionHost?.error() ?? null,
    busy,
    rows,
    refresh: () => owner.run(() => host.extensionHost?.refresh()),
    enable,
    confirmation: owner.confirmation,
    settle: owner.settle,
    rowMenu
  }
}
