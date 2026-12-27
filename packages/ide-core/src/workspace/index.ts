export {
  WorkspaceController,
  WorkspaceSources,
  type WorkspaceControllerPorts,
  type WorkspaceDocument,
  type WorkspacePlanProgress,
  type WorkspaceOperation,
  type WorkspaceProjectIdentity
} from './workspaceController'

export {
  WorkspaceResourceRegistry,
  type WorkspaceResource,
  type EditorResourceHandle
} from './workspaceController'

export type { WorkspaceAssetDocument } from './workspaceSources'

export * from './authoredPreconditions'
export * from './authoredPlanExecutor'

export {
  ResourceTransactions,
  resourceHistory,
  type ResourceTransaction,
  type TransactionResource,
  type HistoryDirection
} from './resourceTransactions'

export { hasUnsavedResourceChanges } from './workspaceResourceRegistry'

export {
  captureOwnedOperation,
  isOperationRetired,
  OperationRetiredError,
  type CapturedOperation,
  type OperationRetirement
} from './capturedOperation'
