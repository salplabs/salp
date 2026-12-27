/** Plain notice state; canonical recovery and opened-file services retain their resources. */
export type WorkspaceNoticesSnapshot = {
  revision: number
  recovery: {
    error: string | null
    retainedPaths: string[]
    conflicts: Array<{ path: string; canUseDisk: boolean }>
    busy: boolean
  } | null
  files: {
    error: string | null
    choices: Array<{ path: string; label: string; displayPath: string }>
    busy: boolean
  }
}
export type WorkspaceNoticeAction = { revision: number } & (
  | { kind: 'retry' | 'download' | 'discard' }
  | { kind: 'recovery' | 'file'; path: string; useDisk: boolean }
)
