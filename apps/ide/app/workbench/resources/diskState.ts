import type { SourceText } from '../editor/sourceText'

/** `null` if the file doesn't exist, `undefined` if it couldn't be read. */
type DiskRead = string | null | undefined

export class DiskState {
  // Compared by identity, so that resolving an old conflict doesn't affect a newer one.
  conflict: { external: string | null } | null = null
  private compared?: { source: SourceText; same: boolean }

  constructor(
    private source: string | null,
    private readonly optional = false
  ) {}

  get observed(): string | null {
    return this.source
  }

  get baseline(): DiskRead {
    return this.source ?? (this.optional ? null : undefined)
  }

  /** Stores the text that is known to be on disk. The draft can already have newer edits. */
  observe(source: string | null): void {
    if (source === this.source) return
    this.source = source
    this.compared = undefined
  }

  matchesDisk(source: SourceText): boolean {
    if (this.source === null) return true
    if (this.compared?.source !== source)
      this.compared = { source, same: this.source === source.toString() }
    return this.compared.same
  }

  private report(external: string | null): void {
    if (this.conflict) this.conflict.external = external
    else this.conflict = { external }
  }

  /**
   * Handles a new version of the file. If it equals the draft, this also cancels a conflict
   * resolution that still waits for a save.
   */
  external(
    text: string,
    draft: SourceText,
    dirty: () => boolean
  ): 'ignored' | 'conflict' | 'apply' {
    if (text === draft.toString()) {
      this.observe(text)
      this.conflict = null
      return 'ignored'
    }
    if (!dirty()) return 'apply'
    this.report(text)
    return 'conflict'
  }

  /**
   * Checks for a conflict before a save. Without a known disk text, an existing file is a conflict
   * too.
   */
  detectConflict(text: string, draft: SourceText, dirty: () => boolean): boolean {
    if (text === this.source) return false
    if (text === draft.toString() && !dirty()) {
      this.observe(text)
      return false
    }
    this.report(text)
    return true
  }

  keepDraft(): void {
    if (this.conflict) this.observe(this.conflict.external)
    this.conflict = null
  }

  recover(baseline: DiskRead, disk: DiskRead): void {
    this.observe(baseline ?? null)
    this.conflict = baseline !== undefined && baseline === disk ? null : { external: disk ?? null }
  }
}
