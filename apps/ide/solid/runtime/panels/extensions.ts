import { createEffect, createMemo, createSignal, runWithOwner, onCleanup } from '@solidjs/signals'

import { bundledExtensions } from '../../../app/extensions/bundled'
import type { ExtensionRecord } from '@salpland/ide-runtime/protocol'
import type { ExtensionsPanelCommands, ExtensionsPanelSnapshot } from '../../panels/contracts'
import { usePanelOwner, type PanelDependencies } from './owner'
import { writeClipboardText } from '@salpland/ui'

const bundledBuildExtensions = bundledExtensions.filter(manifest => !manifest.contributes?.ui)

export function useExtensionsPanel(options: PanelDependencies) {
  const owner = usePanelOwner(options)
  const host = options.host
  const ui = options.uiExtensions
  const [uiState, setUiState] = createSignal(ui?.getSnapshot())
  if (ui) onCleanup(ui.subscribe(() => setUiState(ui.getSnapshot())))

  let serial = 0

  const key = (record: ExtensionRecord) => `${record.scope}:${record.directory}`
  const draft = {
    filter: '',
    busy: false,
    confirmation: null as {
      token: number
      record: ExtensionRecord
      extensionHost: NonNullable<typeof host.extensionHost>
      admission: ReturnType<typeof owner.capture>
    } | null
  }
  const [read, publish] = createSignal({ ...draft })
  const commit = (edit: (state: typeof draft) => void) => {
    edit(draft)
    runWithOwner(null, () => publish({ ...draft }))
  }
  const resolve = (id: string) => host.extensionHost?.records().find(record => key(record) === id)
  const name = (record: ExtensionRecord) => record.manifest?.name || record.directory
  const hasBuildHooks = (record: ExtensionRecord) =>
    (['loaders', 'transformers', 'finalizers', 'rules'] as const).some(
      kind => (record.manifest?.contributes?.[kind]?.length ?? 0) > 0
    )
  // Disabling an extension only turns off its themes. Build hooks still run.
  const canSetEnabled = (record: ExtensionRecord, enabled: boolean) =>
    !!record.manifest && record.themes.length > 0 && (enabled || !hasBuildHooks(record))
  {
    let initialized = false
    createEffect(
      () => owner.revision[0](),
      () => {
        if (!initialized) {
          initialized = true
          return
        }
        commit(state => {
          state.filter = ''
        })

        commit(state => {
          state.busy = false
        })

        commit(state => {
          state.confirmation = null
        })
      }
    )
  }
  const enable: ExtensionsPanelCommands['enable'] = (id, enabled) => {
    if (id.startsWith('bundled-build:')) return
    if (id.startsWith('bundled:')) {
      const extension = id.slice('bundled:'.length)
      if (enabled) void ui?.enable(extension)
      else ui?.disable(extension)
      return
    }
    const record = resolve(id)
    const extensions = host.extensionHost
    const admission = owner.capture()
    if (
      !admission.current() ||
      !record ||
      !canSetEnabled(record, enabled) ||
      !extensions ||
      extensions.loading[0]() ||
      draft.busy
    )
      return
    owner.run(() => extensions.setEnabled(record, enabled))
  }
  const theme = (id: string, value: string) => {
    const record = resolve(id)
    const extensions = host.extensionHost
    const target = record?.themes.find(item => extensions?.themeKey(item) === value)
    if (owner.disposed || !record?.enabled || !extensions || !target) return
    extensions.setTheme(record.scope, target.document.mode, value)
  }
  const commands: ExtensionsPanelCommands = {
    refresh() {
      owner.run(() => host.extensionHost?.refresh())
    },
    filter(value) {
      if (!owner.disposed)
        commit(state => {
          state.filter = value
        })
    },
    enable,
    requestDelete(id) {
      const record = resolve(id),
        extensionHost = host.extensionHost
      if (!record || !extensionHost || draft.busy || owner.disposed) return
      commit(state => {
        state.confirmation = { token: ++serial, record, extensionHost, admission: owner.capture() }
      })
    },
    async settleDelete(token, confirmed) {
      const pending = draft.confirmation
      if (!pending || pending.token !== token || draft.busy) return
      commit(state => {
        state.confirmation = null
      })
      if (
        !confirmed ||
        !pending.admission.current() ||
        host.extensionHost !== pending.extensionHost
      )
        return
      commit(state => {
        state.busy = true
      })
      try {
        await host.withDirtyGuard(
          async () => {
            if (!pending.admission.current() || host.extensionHost !== pending.extensionHost) return
            await pending.extensionHost.deleteExtension(pending.record)
          },
          'Delete extension',
          `Delete ${name(pending.record)} and its files?`
        )
      } catch (error) {
        if (pending.admission.current()) owner.report(error)
      } finally {
        if (pending.admission.current())
          commit(state => {
            state.busy = false
          })
      }
    },
    prepareMenu(id) {
      const record = id ? resolve(id) : null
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
                  run: () => enable(key(record), !record.enabled)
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
                    record.themes.map(item => ({
                      label: item.label,
                      icon: item.document.mode === 'dark' ? 'moon' : 'sun',
                      run: () => theme(key(record), extensions.themeKey(item))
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
            run: () => commands.requestDelete(key(record))
          }
        ]
      ])
    },
    runMenu: owner.runMenu
  }
  const filter = createMemo(() => read().filter)
  const rows = createMemo<ExtensionsPanelSnapshot['rows']>(() => {
    const query = filter().toLowerCase()
    return [
      ...bundledBuildExtensions
        .filter(manifest =>
          [manifest.name, manifest.id, manifest.description].some(value =>
            value?.toLowerCase().includes(query)
          )
        )
        .map(manifest => ({
          key: `bundled-build:${manifest.id}`,
          scope: 'bundled' as const,
          name: manifest.name,
          description: manifest.description ?? '',
          icon: 'puzzle',
          version: manifest.version,
          enabled: true,
          controllable: false,
          valid: true,
          errors: []
        })),
      ...(uiState()?.extensions ?? [])
        .filter(
          entry => !query || `${entry.name} ${entry.description}`.toLowerCase().includes(query)
        )
        .map(entry => ({
          key: `bundled:${entry.id}`,
          scope: 'bundled' as const,
          name: entry.name,
          description: entry.description ?? '',
          icon: entry.icon ?? 'puzzle',
          version: entry.version,
          enabled: entry.enabled,
          valid: true,
          errors: entry.error ? [entry.error] : []
        })),
      ...(host.extensionHost?.records() ?? [])
        .filter(
          record =>
            !query ||
            [name(record), record.manifest?.id, record.manifest?.description].some(value =>
              value?.toLowerCase().includes(query)
            )
        )
        .sort((a, b) => name(a).localeCompare(name(b)))
        .map(record => ({
          key: key(record),
          scope: record.scope,
          name: name(record),
          description:
            record.manifest?.description ||
            (record.manifest
              ? record.themes.length
                ? `${record.themes.length} color theme${record.themes.length === 1 ? '' : 's'}`
                : record.manifest.id
              : 'Invalid manifest — check extension.json'),
          icon: record.manifest?.icon || 'puzzle',
          version: record.manifest?.version,
          enabled: record.enabled,
          controllable: canSetEnabled(record, false),
          valid: !!record.manifest,
          errors: record.errors.map(entry => entry.message)
        }))
    ]
  })
  const confirmation = createMemo<ExtensionsPanelSnapshot['confirmation']>(() => {
    const pending = read().confirmation
    return pending ? { token: pending.token, name: name(pending.record) } : null
  })
  const state: ExtensionsPanelSnapshot = {
    get revision() {
      return owner.revision[0]()
    },
    get loading() {
      return host.extensionHost?.loading[0]() ?? false
    },
    get error() {
      return host.extensionHost?.error[0]() ?? null
    },
    get available() {
      return !!host.extensionHost || !!ui
    },
    get installedCount() {
      return (
        (host.extensionHost?.records().length ?? 0) +
        (uiState()?.extensions.length ?? 0) +
        bundledBuildExtensions.length
      )
    },
    get filter() {
      return filter()
    },
    get busy() {
      return read().busy
    },
    get confirmation() {
      return confirmation()
    },
    get rows() {
      return rows()
    }
  }
  return { state, commands }
}
