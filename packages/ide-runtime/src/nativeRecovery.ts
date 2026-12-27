import { invalidateStartupRecovery, takeStartupRecovery } from './nativeStartup'
import { nativeInvoke } from './nativeInvoke'

/**
 * Workspace recovery journals kept by the desktop shell (`recovery.rs`), so a
 * restored workspace does not wait for IndexedDB to open in a cold WebView.
 * Records are protocol frames; the shell stores their bytes as they are.
 */

type RawResponse = ArrayBuffer | Uint8Array | number[]
type StoredRecord = { revision: string; frame: Uint8Array } | undefined

function bytesOf(response: RawResponse): Uint8Array {
  return response instanceof Uint8Array
    ? response
    : response instanceof ArrayBuffer
      ? new Uint8Array(response)
      : Uint8Array.from(response)
}

/** `recovery.rs` prefixes a record with whether the journal exists. */
function storedRecord(bytes: Uint8Array): StoredRecord {
  if (bytes.length === 1 && bytes[0] === 0) return undefined
  const revision = new TextDecoder().decode(bytes.subarray(1, 33))
  if (bytes[0] !== 1 || bytes.length <= 33 || !/^[0-9a-f]{32}$/.test(revision))
    throw new Error('Invalid recovery journal header')
  return { revision, frame: bytes.subarray(33) }
}

/** The stored frame, or `undefined` when the shell has no journal for the key. */
export async function readNativeWorkspaceRecovery(projectKey: string): Promise<StoredRecord> {
  const launch = await takeStartupRecovery(projectKey)
  if (launch) {
    try {
      return storedRecord(launch)
    } catch {
      // A damaged launch copy must never masquerade as an absent journal.
    }
  }
  return storedRecord(
    bytesOf(await nativeInvoke<RawResponse>('read_workspace_recovery', { projectKey }))
  )
}

export async function writeNativeWorkspaceRecovery(
  projectKey: string,
  frame: Uint8Array,
  expected: string
): Promise<string | null> {
  // The launch copy is stale once anything is written.
  invalidateStartupRecovery()
  return nativeInvoke<string | null>('write_workspace_recovery', frame, {
    // Header values are ASCII; project keys are paths.
    headers: { 'salp-project-key': encodeURIComponent(projectKey), 'salp-revision': expected }
  })
}

export async function lockRecoveryWriter(
  writerId: string,
  journal?: [projectKey: string, revision: string]
): Promise<(() => Promise<void>) | null> {
  const token = await nativeInvoke<string | null>('lock_recovery_writer', { writerId, journal })
  if (!token) return null
  return () => nativeInvoke<void>('unlock_recovery_writer', { token })
}
