import type {
  ExportAllocation,
  ExportFormat,
  ExportRequest,
  ExportReport,
  ExportResult,
  ExportedArchive
} from '@salpland/protocol'
import { HostFailure } from './protocol'
import { detectRuntimeKind } from './runtimeKind'
import type { ProjectSession } from './contracts'

function toBlobPart(bytes: Uint8Array): BlobPart {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

/** What to export; unset fields come from the profile's `export` section. */
export type ExportSettings = Omit<ExportRequest, 'path' | 'sessionId' | 'exportLedger'>

export type ExportProjectOptions = ExportSettings & {
  rootPath?: string
  directoryHandle?: FileSystemDirectoryHandle
  /** Export this open session's sources, unsaved edits included, instead of saved files. */
  session?: ProjectSession
}

export type ExportedProject = {
  archives: ExportedArchive[]
  format: ExportFormat
  /** The packs' version; unset when a manifest that keeps its own has none to read. */
  version?: [number, number, number]
  /** The packs differ from the last export with their manifests' version. */
  versionReused?: boolean
  /** Unset when the packs keep the UUIDs and versions of their manifests. */
  allocation?: ExportAllocation
  /** The label the packs carry, such as `dev`; archive names include it. */
  label?: string
  /** What went into the archives; absent from older hosts. */
  report?: ExportReport
}

function invalid(message: string) {
  return new HostFailure({ code: 'invalid-input', message, paths: [], causes: [] })
}

function exported(result: ExportResult): ExportedProject[] {
  if (!result.exports?.length)
    throw new Error('The export host did not return archives. Update Salp and retry.')
  return result.exports.map(item => {
    // A .mcpack export of a project without packs has nothing to offer.
    if (!item.archives.length) throw new Error('The project has no packs to export.')
    return {
      archives: item.archives,
      format: item.format,
      ...(item.version ? { version: item.version } : {}),
      ...(item.versionReused ? { versionReused: true } : {}),
      ...(item.exportAllocation ? { allocation: item.exportAllocation } : {}),
      ...(item.label ? { label: item.label } : {}),
      report: item.report
    }
  })
}

/** What the browser ledger persists: the state after the last export. */
const ledgerOf = (result: ExportResult) => ({
  ledger: result.exportLedger,
  allocation: result.exports.filter(item => item.exportAllocation).at(-1)?.exportAllocation,
  released: result.exports.every(item => !item.exportAllocation)
})

/**
 * Build the project once, then version and package its exports: the one named
 * by `item` or `format`, else every export of the profile. Each is one archive,
 * or one per pack for `.mcpack`.
 */
export async function exportProject(options: ExportProjectOptions): Promise<ExportedProject[]> {
  const { rootPath, directoryHandle, session, ...settings } = options
  const native = detectRuntimeKind() === 'tauri'
  if (session) {
    if (!session.exportSession) throw invalid('This project session cannot export')
    if (native) return exported(await session.exportSession(settings))
    const { withBrowserExportLedger } = await import('./browserExportLedger')
    return withBrowserExportLedger(async exportLedger => {
      const result = await session.exportSession!({ ...settings, exportLedger })
      return { value: exported(result), ...ledgerOf(result) }
    }).then(result => result.value)
  }
  if (native) {
    if (!rootPath) throw invalid('Native export requires rootPath')
    const [{ tauriServiceRequest }, { ensureNativeProtocol }] = await Promise.all([
      import('./tauriServiceTransport'),
      import('./nativeProtocol')
    ])
    await ensureNativeProtocol(['build'])
    const { type: _type, ...result } = await tauriServiceRequest({
      domain: 'build',
      request: { type: 'export', path: rootPath, ...settings }
    })
    return exported(result)
  }
  if (!directoryHandle) throw invalid('Web export requires a directory handle')
  const [{ withBrowserExportLedger }, { languageExport }] = await Promise.all([
    import('./browserExportLedger'),
    import('./languageOps')
  ])
  const result = await withBrowserExportLedger(async exportLedger => {
    const result = await languageExport(directoryHandle, { ...settings, exportLedger })
    return { value: exported(result), ...ledgerOf(result) }
  })
  return result.value
}

/** Import a `.mcaddon` / `.mcpack` archive into the project root. */
export async function importProjectMcaddon(options: {
  rootPath?: string
  directoryHandle?: FileSystemDirectoryHandle
  bytes: Uint8Array
  destination?: string
}): Promise<string[]> {
  const kind = detectRuntimeKind()
  const destination = options.destination ?? ''
  if (kind === 'tauri') {
    if (!options.rootPath) {
      throw new HostFailure({
        code: 'invalid-input',
        message: 'Native import requires rootPath',
        paths: [],
        causes: []
      })
    }
    const [{ tauriServiceRequest }, { ensureNativeProtocol }] = await Promise.all([
      import('./tauriServiceTransport'),
      import('./nativeProtocol')
    ])
    await ensureNativeProtocol(['build'])
    const result = await tauriServiceRequest({
      domain: 'fs',
      request: {
        type: 'importMcaddon',
        rootPath: options.rootPath,
        destination,
        bytes: options.bytes
      }
    })
    return result.paths
  }
  if (options.directoryHandle) {
    const { languageImportMcaddon } = await import('./languageOps')
    return languageImportMcaddon(options.directoryHandle, options.bytes, destination)
  }
  throw new HostFailure({
    code: 'invalid-input',
    message: 'Browser import requires a directory handle',
    paths: [],
    causes: []
  })
}

export function downloadBytes(filename: string, bytes: Uint8Array, mime = 'application/zip') {
  const blob = new Blob([toBlobPart(bytes)], { type: mime })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.click()
  URL.revokeObjectURL(url)
}
