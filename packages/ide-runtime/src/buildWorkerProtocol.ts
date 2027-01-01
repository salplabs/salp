/** Browser worker control plane; domain operations use the Rust service protocol. */
import type {
  BuildMode,
  BuildOptions,
  SessionChange,
  BuildProgress,
  SourceDelta,
  CommitPermit,
  BuildStats,
  HostError,
  LintReport,
  LintRunRequest
} from '@salplabs/protocol'
import type { SessionConfiguration } from './contracts'
import type { DraftEdit } from './sessionChanges'

export type WorkerRequest =
  | { type: 'warm'; requestId: number }
  | { type: 'open'; requestId: number; projectId: string; options?: BuildOptions }
  | {
      type: 'apply'
      requestId: number
      session: string
      changes: Array<SessionChange | DraftEdit>
      expectedRevision?: number
    }
  | { type: 'dependencyGraph'; requestId: number; session: string }
  | {
      type: 'export'
      requestId: number
      session: string
      request: Omit<import('@salplabs/protocol').ExportRequest, 'path' | 'sessionId'>
    }
  | { type: 'setMode'; requestId: number; session: string; mode: BuildMode }
  | {
      type: 'configure'
      requestId: number
      session: string
      configuration: SessionConfiguration
    }
  | {
      type: 'build'
      requestId: number
      session: string
      revision: number
      tracked?: boolean
      full?: boolean
    }
  | { type: 'authorize'; requestId: number; session: string; revision: number; granted: boolean }
  | { type: 'cancel'; requestId: number; session: string }
  | { type: 'close'; requestId: number; session: string }
  | { type: 'lint'; requestId: number; lint: Omit<LintRunRequest, 'rootPath'> }

export type WorkerMessage =
  | { type: 'warmed'; requestId: number; elapsedMs: number }
  | { type: 'progress'; requestId: number; progress: BuildProgress }
  | { type: 'opened'; requestId: number; session: string; revision: number }
  | { type: 'applied'; requestId: number; delta: SourceDelta }
  | { type: 'modeSet'; requestId: number }
  | { type: 'configured'; requestId: number }
  | { type: 'prepared'; requestId: number; permit: CommitPermit }
  | {
      type: 'dependencyGraph'
      requestId: number
      graph: import('@salplabs/protocol').BuildDependencyGraph
    }
  | { type: 'exported'; requestId: number; result: import('@salplabs/protocol').ExportResult }
  | { type: 'built'; requestId: number; stats: BuildStats; permit: CommitPermit }
  | { type: 'linted'; requestId: number; report: LintReport }
  | { type: 'cancelled'; requestId: number; session: string }
  | { type: 'closed'; requestId: number; session: string }
  | { type: 'error'; requestId: number; revision?: number; error: HostError }
