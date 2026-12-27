import type { WorkbenchShellSnapshot } from '../runtime/host'

type Hint = WorkbenchShellSnapshot['status']['hints'][number]

/** Compact "just now / 5s / 3m / 2h" age for the footer build badge. */
export function relativeAge(elapsedMs: number): string {
  const seconds = Math.max(0, Math.floor(elapsedMs / 1000))
  if (seconds < 10) return 'just now'
  if (seconds < 60) return `${seconds}s ago`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  return `${Math.floor(minutes / 60)}h ago`
}

/** Sections of the controls dialog: the active tool first, then everything else in first-seen order. */
export function groupHints(hints: readonly Hint[]): Array<{ label: string; hints: Hint[] }> {
  const groups = new Map<string, Hint[]>()
  for (const hint of hints) {
    const label = hint.group ?? 'Active tool'
    groups.set(label, [...(groups.get(label) ?? []), hint])
  }
  return [...groups]
    .map(([label, entries]) => ({ label, hints: entries }))
    .sort(
      (left, right) => Number(right.label === 'Active tool') - Number(left.label === 'Active tool')
    )
}

/** Port of the first joinable endpoint, e.g. `192.168.1.5:19132` → `19132`. */
export function serverPort(addresses: readonly string[] | undefined): string | null {
  return addresses?.[0]?.split(':').pop() || null
}
