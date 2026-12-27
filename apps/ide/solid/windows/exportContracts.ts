import type { ExportFormat } from '@salpland/ide-runtime/protocol'
import type { TemplateExportTarget, WorldDiscoveryStatus } from '~/utils/templateExport'
import type { WindowModel } from './contracts'

export type ExportSnapshot = {
  open: boolean
  busy: boolean
  error: string | null
  /** Pack ids from `config.json`, in order. */
  packs: readonly string[]
  worlds: readonly TemplateExportTarget[]
  worldDiscovery: WorldDiscoveryStatus
  /**
   * The channel each source exports each format on unless another is entered;
   * null keeps the UUIDs and versions in the manifests.
   */
  channels: Record<'release' | 'development', Record<ExportFormat, string | null>>
}

export type ExportInput = {
  format: ExportFormat
  /** Selected pack ids for `.mcaddon` and `.mcpack`. Omit to use the profile selection. */
  packs?: string[]
  world?: TemplateExportTarget
  /** A channel other than the profile's. */
  channel?: string
  /** Export what the live session builds, on its profile's channel. */
  development: boolean
}

export type ExportCommands = {
  close(): void
  export(input: ExportInput): void
}

export type ExportModel = WindowModel<ExportSnapshot, ExportCommands>
