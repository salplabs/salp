import type { BuildState } from '../../app/composables/useBuildSession'
import type { SalpDiagnostic } from '@salplabs/ide-runtime/protocol'
import { baseName } from '~/utils/fileTree'

export type BuildRow = {
  key: string
  label: string
  tone: 'error' | 'warning' | 'changed'
  path?: string
  /** For a destination's changed files: whether the build wrote or removed it. */
  change?: 'written' | 'removed'
  count?: number
  collapsed?: boolean
  diagnostic?: SalpDiagnostic
}
export function buildRows(state: BuildState, collapsed: ReadonlySet<string>): BuildRow[] {
  const paths = new Map<
    string,
    {
      diagnostic: SalpDiagnostic
      index: number
    }[]
  >()
  state.diagnostics.forEach((diagnostic, index) => {
    const path = diagnostic.path ?? ''
    const group = paths.get(path) ?? []
    group.push({ diagnostic, index })
    paths.set(path, group)
  })
  const rows: BuildRow[] = []
  for (const [path, diagnostics] of [...paths].sort(([a], [b]) => a.localeCompare(b))) {
    const key = `build:${path}`
    rows.push({
      key,
      path,
      label: path ? baseName(path) : 'Build',
      count: diagnostics.length,
      tone: 'error',
      collapsed: collapsed.has(key)
    })
    if (!collapsed.has(key))
      for (const { diagnostic, index } of diagnostics)
        rows.push({
          key: `${key}:${index}`,
          label: diagnostic.message,
          path,
          tone: 'error',
          diagnostic
        })
  }
  const warnings = state.stats?.warnings ?? []
  if (warnings.length) {
    const key = 'warnings'
    rows.push({
      key,
      label: 'Warnings',
      count: warnings.length,
      tone: 'warning',
      collapsed: collapsed.has(key)
    })
    if (!collapsed.has(key))
      warnings.forEach((label, index) =>
        rows.push({ key: `${key}:${index}`, label, tone: 'warning' })
      )
  }
  for (const destination of state.stats?.published ?? []) {
    const total = destination.filesWritten + destination.filesRemoved
    if (!total) continue
    // Changed files start collapsed; the set holds the groups someone opened.
    const key = `changed:${destination.id}`
    const open = collapsed.has(key)
    rows.push({
      key,
      label: `Changed in ${destination.fallback || destination.id.startsWith('project:') ? destination.root : (DESTINATION_LABEL[destination.id] ?? destination.id)}`,
      count: total,
      tone: 'changed',
      collapsed: !open
    })
    if (!open) continue
    const changes = [
      ...(destination.written ?? []).map(path => ({ path, change: 'written' as const })),
      ...(destination.removed ?? []).map(path => ({ path, change: 'removed' as const }))
    ]
    for (const { path, change } of changes)
      rows.push({ key: `${key}:${change}:${path}`, label: path, tone: 'changed', change })
    const unlisted = total - changes.length
    if (unlisted > 0) rows.push({ key: `${key}:more`, label: `${unlisted} more`, tone: 'changed' })
  }
  return rows
}

const DESTINATION_LABEL: Record<string, string> = {
  project: 'target folder',
  minecraft: 'Minecraft',
  minecraftPreview: 'Minecraft Preview',
  server: 'Dedicated Server',
  device: 'phone or tablet folder'
}

export const buildPhases = {
  idle: { label: 'Ready to build', icon: 'circle-dashed', tone: 'text-[var(--salp-text-muted)]' },
  saving: {
    label: 'Saving…',
    icon: 'loader-circle',
    tone: 'text-[var(--salp-accent)] animate-spin'
  },
  building: {
    label: 'Building…',
    icon: 'loader-circle',
    tone: 'text-[var(--salp-accent)] animate-spin'
  },
  success: { label: 'Build succeeded', icon: 'circle-check', tone: 'text-[var(--salp-success)]' },
  error: { label: 'Build failed', icon: 'circle-x', tone: 'text-[var(--salp-danger)]' },
  cancelled: {
    label: 'Build cancelled',
    icon: 'circle-slash',
    tone: 'text-[var(--salp-text-muted)]'
  }
} as const
