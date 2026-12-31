import { mapConcurrent } from '@salplabs/task-queue'
import { sameAuthoredBytes } from './authoredPreconditions'

/** Files read or written at once; each path belongs to one write, so order never matters. */
const CONCURRENT_FILES = 8

export type AuthoredPlanWrite = { path: string; bytes: Uint8Array; text?: string }
export type AuthoredPlanChange = AuthoredPlanWrite & { before: Uint8Array | null }
export type AuthoredPlanRecovery = { path: string; message: string }
export type AuthoredPlanOutcome = {
  committed: boolean
  restored: string[]
  recovery: AuthoredPlanRecovery[]
}

export class AuthoredPlanFailure extends Error {
  constructor(
    message: string,
    readonly outcome: AuthoredPlanOutcome,
    cause: unknown
  ) {
    super(message, { cause })
    this.name = 'AuthoredPlanFailure'
  }
}

/**
 * Files are independent, so `read`, `write` and `validate([path])` run for several
 * paths at once. Admitted work always settles before compensation starts.
 * Compensate handled write failures; portable filesystem operations are not crash-atomic.
 */
export async function executeAuthoredPlan(ports: {
  writes: readonly AuthoredPlanWrite[]
  paths: readonly string[]
  reserve<T>(paths: readonly string[], work: () => Promise<T>): Promise<T>
  validate(paths?: readonly string[]): Promise<void>
  assertCurrent(): void
  assertLive(): void
  read(path: string): Promise<Uint8Array | null>
  write(path: string, bytes: Uint8Array): Promise<void>
  /** Recovery ports are captured to the original filesystem, even after admission is revoked. */
  restore(path: string, before: Uint8Array | null): Promise<void>
  cleanup?(): Promise<AuthoredPlanRecovery[]>
  publish(changes: readonly AuthoredPlanChange[]): Promise<void>
  recoverPublication(changes: readonly AuthoredPlanChange[]): Promise<void>
  onProgress?(completed: number, total: number): void
}): Promise<void> {
  const paths = [...new Set([...ports.paths, ...ports.writes.map(write => write.path)])]
  if (new Set(ports.writes.map(write => write.path)).size !== ports.writes.length)
    throw new Error('Authored plan contains duplicate outputs.')
  return ports.reserve(paths, async () => {
    ports.assertCurrent()
    await ports.validate()
    const changes: AuthoredPlanChange[] = await mapConcurrent(
      ports.writes,
      CONCURRENT_FILES,
      async write => ({
        ...write,
        bytes: write.bytes.slice(),
        before: (await ports.read(write.path))?.slice() ?? null
      })
    )
    const attempted = new Set<AuthoredPlanChange>()
    const outcome: AuthoredPlanOutcome = { committed: false, restored: [], recovery: [] }
    try {
      ports.assertCurrent()
      ports.assertLive()
      await ports.validate()
      const remaining = new Set(paths)
      let completed = 0
      let failed = false
      await mapConcurrent(changes, CONCURRENT_FILES, async change => {
        try {
          ports.assertCurrent()
          ports.assertLive()
          // Validate the target immediately before its write. Rechecking every
          // remaining target here makes large imports quadratic. Live inputs and
          // read-only dependencies are checked again before committing.
          await ports.validate([change.path])
          // Another file failed while this one was validating; do not widen the rollback.
          if (failed) return
          attempted.add(change)
          await ports.write(change.path, change.bytes)
          ports.assertCurrent()
          remaining.delete(change.path)
          ports.onProgress?.(++completed, changes.length)
        } catch (cause) {
          failed = true
          throw cause
        }
      })
      // A user can edit a buffer or save a file while a physical write is pending.
      // Recheck live inputs separately from disk bytes now owned by this batch.
      ports.assertLive()
      await ports.validate([...remaining])
      const intact = await mapConcurrent(changes, CONCURRENT_FILES, async change =>
        sameAuthoredBytes(await ports.read(change.path), change.bytes)
      )
      const changed = changes[intact.indexOf(false)]
      if (changed) throw new Error(`${changed.path} changed during feature creation.`)
      ports.assertCurrent()
      ports.assertLive()
      outcome.committed = true
    } catch (cause) {
      for (const change of changes.filter(change => attempted.has(change)).reverse()) {
        try {
          const actual = await ports.read(change.path)
          if (sameAuthoredBytes(actual, change.before)) {
            outcome.restored.push(change.path)
            continue
          }
          if (!sameAuthoredBytes(actual, change.bytes))
            throw new Error(
              'Edited after this operation wrote it; the newer contents were preserved.'
            )
          await ports.restore(change.path, change.before)
          outcome.restored.push(change.path)
        } catch (error) {
          outcome.recovery.push({
            path: change.path,
            message: error instanceof Error ? error.message : String(error)
          })
        }
      }
      try {
        outcome.recovery.push(...((await ports.cleanup?.()) ?? []))
      } catch (error) {
        outcome.recovery.push({ path: '', message: String(error) })
      }
      const detail = outcome.recovery.length
        ? ` Recovery needed: ${outcome.recovery.map(item => `${item.path || 'cleanup'}: ${item.message}`).join('; ')}`
        : ' Earlier writes were restored.'
      throw new AuthoredPlanFailure(
        `Feature creation failed: ${cause instanceof Error ? cause.message : String(cause)}.${detail}`,
        outcome,
        cause
      )
    }
    // Physical commit has completed. Refresh failure must never masquerade as a rollback.
    try {
      ports.assertCurrent()
      await ports.publish(changes)
    } catch (cause) {
      try {
        await ports.recoverPublication(changes)
      } catch (error) {
        outcome.recovery.push({ path: '', message: String(error) })
      }
      outcome.recovery.push(
        ...changes.map(change => ({
          path: change.path,
          message: 'Files committed; refresh or review checkpoint needs recovery.'
        }))
      )
      throw new AuthoredPlanFailure(
        'Feature files were committed, but workspace refresh or review checkpoint failed. Refresh the project before retrying.',
        outcome,
        cause
      )
    }
  })
}
