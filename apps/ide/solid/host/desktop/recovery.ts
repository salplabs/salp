import { joinTexts } from '~/workbench/editor/indexedRecoveryStorage'
import type { WorkspaceRecoveryStorage } from '~/workbench/editor/workspaceRecovery'
import { BLOB_KEY, decodeFrame, encodeFrame } from '@salpland/protocol'
import * as shell from '@salpland/ide-runtime/desktop/recovery'

type Transport = Pick<
  typeof shell,
  'readNativeWorkspaceRecovery' | 'writeNativeWorkspaceRecovery' | 'lockRecoveryWriter'
>

/**
 * Records are protocol frames: JSON with `Uint8Array` blobs. IndexedDB's
 * structured clone kept more types; reject them instead of storing a value
 * that would come back changed.
 */
function assertFrameSafe(value: unknown, path = 'record'): void {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value))
      throw new Error(`Workspace recovery cannot store a non-finite number at ${path}.`)
    if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint')
      throw new Error(`Workspace recovery cannot store ${typeof value} at ${path}.`)
    return
  }
  if (value instanceof Uint8Array) return
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertFrameSafe(item, `${path}[${index}]`))
    return
  }
  if (Object.hasOwn(value, BLOB_KEY) && Object.keys(value).length === 1)
    throw new Error(`Workspace recovery cannot store a reserved blob reference at ${path}.`)
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null)
    throw new Error(
      `Workspace recovery cannot store ${prototype?.constructor?.name ?? 'object'} at ${path}.`
    )
  for (const [key, item] of Object.entries(value)) assertFrameSafe(item, `${path}.${key}`)
}

function encodeRecord(record: unknown): Uint8Array {
  assertFrameSafe(record)
  return encodeFrame({ record })
}

/** The shell serializes publication across processes. A losing writer repeats
 * its transformation against the winner's journal, preserving other drafts. */
export function recoveryStorage(
  legacy: WorkspaceRecoveryStorage,
  validate: (record: unknown, key: string) => void,
  native: Transport = shell
): WorkspaceRecoveryStorage {
  type Journal = { revision: string; record: unknown }
  // Reuse a load for the immediately following claim. The revision is checked
  // on disk even when the record came from launch prewarming.
  let loaded: { key: string; journal: Journal } | undefined
  // Reuse the last record across checkpoints, which only move what others wrote in it.
  // A revision mismatch always falls through to a fresh read and merge.
  let saved: { key: string; journal: Journal } | undefined
  function decode(key: string, stored: { revision: string; frame: Uint8Array }): Journal {
    const decoded = decodeFrame<{ record: unknown }>(stored.frame)
    if (!Object.hasOwn(decoded, 'record')) throw new Error('Invalid recovery journal')
    validate(decoded.record, key)
    return { revision: stored.revision, record: decoded.record }
  }
  async function read(key: string): Promise<Journal> {
    const stored = await native.readNativeWorkspaceRecovery(key)
    if (stored) return decode(key, stored)
    // A failed or unsupported legacy read must never install an empty journal.
    const record = (await legacy.read(key)) ?? null
    validate(record, key)
    const revision = await native.writeNativeWorkspaceRecovery(key, encodeRecord(record), 'absent')
    if (revision) return { revision, record }
    // Another window completed migration during the IndexedDB read.
    const winner = await native.readNativeWorkspaceRecovery(key)
    if (!winner) throw new Error('Recovery journal disappeared during migration')
    return decode(key, winner)
  }
  return {
    async read(key) {
      saved = undefined
      const journal = await read(key)
      loaded = { key, journal }
      return journal.record
    },
    async update(key, change) {
      let journal = loaded?.key === key ? loaded.journal : undefined
      if (saved?.key === key) journal = saved.journal
      loaded = saved = undefined
      for (let attempt = 0; attempt < 8; attempt++) {
        journal ??= await read(key)
        const next = change(journal.record)
        if (next === undefined) return
        joinTexts(next)
        const revision = await native.writeNativeWorkspaceRecovery(
          key,
          encodeRecord(next),
          journal.revision
        )
        if (revision) {
          saved = { key, journal: { revision, record: next } }
          return
        }
        journal = undefined
      }
      throw new Error('Recovery journal is busy. Please retry.')
    },
    async retainWriter(id) {
      const release = await native.lockRecoveryWriter(id)
      if (!release) throw new Error('Recovery writer is already active')
      return release
    },
    async adoptWriter(key, id) {
      if (loaded?.key !== key) return null
      const release = await native.lockRecoveryWriter(id, [key, loaded.journal.revision])
      // A busy writer or a stale launch copy requires a fresh read.
      if (!release) loaded = undefined
      return release
    },
    async claimWriter(id, claim) {
      const release = await native.lockRecoveryWriter(id)
      if (!release) return false
      try {
        await claim()
        return true
      } finally {
        await release()
      }
    }
  }
}
