import { joinText } from '~/workbench/recovery/indexedRecoveryStorage'
import type {
  DraftId,
  RecoveryDraft,
  RecoverySave,
  WindowCopy,
  WorkspaceRecoveryStorage
} from '~/workbench/recovery/workspaceRecovery'
import { BLOB_KEY, decodeFrame, encodeFrame } from '@salplabs/protocol'
import * as shell from '@salplabs/ide-runtime/desktop/recovery'

type Transport = Pick<
  typeof shell,
  'readNativeWorkspaceRecovery' | 'writeNativeWorkspaceRecovery' | 'lockRecoveryWriter'
>

/** Reject values a JSON frame with binary blobs cannot preserve. */
function assertFrameSafe(value: unknown, path = 'draft'): void {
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

const VERSION = 3
type DesktopCopy = Omit<WindowCopy, 'drafts'> & { drafts: [DraftId, RecoveryDraft][] }
/** What the shell keeps for a project: the copies of all windows in one file. */
type DesktopRecord = { version: typeof VERSION; copies: DesktopCopy[] }
type Journal = { projectKey: string; revision: string; copies: DesktopCopy[] }

/** Like a database upgrade in the browser, a new version starts without the older records. */
function readRecord(record: DesktopRecord | null): DesktopCopy[] {
  if (record === null || record.version < VERSION) return []
  if (record.version === VERSION && Array.isArray(record.copies) && record.copies.every(isCopy))
    return record.copies
  throw new Error(
    'This workspace recovery snapshot uses an unsupported format. It has been retained.'
  )
}

function isCopy(copy: Partial<DesktopCopy> | null): boolean {
  return (
    typeof copy?.windowId === 'string' &&
    Number.isFinite(copy.updatedAt) &&
    typeof copy.layout === 'object' &&
    typeof copy.viewStates === 'object' &&
    Array.isArray(copy.drafts)
  )
}

function applyChange(copy: DesktopCopy | undefined, save: RecoverySave): DesktopCopy {
  const { windowId, updatedAt, change } = save
  const viewStates = new Map(Object.entries(copy?.viewStates ?? {}))
  const drafts = new Map(copy?.drafts)
  for (const [id, state] of change.viewStates)
    if (state) viewStates.set(id, state)
    else viewStates.delete(id)
  for (const [id, draft] of change.drafts)
    if (draft) {
      const stored = joinText(draft)
      assertFrameSafe(stored)
      drafts.set(id, stored)
    } else drafts.delete(id)
  return {
    windowId,
    updatedAt,
    layout: (change.layout ?? copy?.layout)!,
    viewStates: Object.fromEntries(viewStates),
    drafts: [...drafts]
  }
}

/**
 * The shell only replaces a journal whose revision is the expected one. A window that comes second
 * repeats its change on the journal of the first.
 */
export function recoveryStorage(native: Transport = shell): WorkspaceRecoveryStorage {
  /** The journal as it was last read or written. The shell checks whether it still is. */
  let latest: Journal | undefined
  async function read(projectKey: string): Promise<Journal> {
    const stored = await native.readNativeWorkspaceRecovery(projectKey)
    if (!stored) return { projectKey, revision: 'absent', copies: [] }
    const decoded = decodeFrame<{ record: DesktopRecord | null }>(stored.frame)
    if (!Object.hasOwn(decoded, 'record')) throw new Error('Invalid recovery journal')
    return { projectKey, revision: stored.revision, copies: readRecord(decoded.record) }
  }
  return {
    async read(projectKey) {
      latest = undefined
      latest = await read(projectKey)
      return latest.copies.map(copy => ({ ...copy, drafts: copy.drafts.map(([, draft]) => draft) }))
    },
    async save(save) {
      const { projectKey, windowId, replaces } = save
      for (let attempt = 0; attempt < 8; attempt++) {
        const journal = latest?.projectKey === projectKey ? latest : await read(projectKey)
        latest = undefined
        const own = replaces ? undefined : journal.copies.find(copy => copy.windowId === windowId)
        if (!own && !replaces) return false
        const copies = [
          ...journal.copies.filter(
            other => other.windowId !== windowId && !replaces?.includes(other.windowId)
          ),
          applyChange(own, save)
        ]
        const record: DesktopRecord = { version: VERSION, copies }
        const revision = await native.writeNativeWorkspaceRecovery(
          projectKey,
          encodeFrame({ record }),
          journal.revision
        )
        if (revision) {
          latest = { projectKey, revision, copies }
          return true
        }
      }
      throw new Error('Recovery journal is busy. Please retry.')
    },
    async lockWindow(windowId) {
      const release = await native.lockRecoveryWriter(windowId)
      if (!release) throw new Error('Recovery writer is already active')
      return release
    },
    takeOver: async (projectKey, { windowId }) =>
      latest?.projectKey === projectKey
        ? native.lockRecoveryWriter(windowId, [projectKey, latest.revision])
        : null
  }
}
