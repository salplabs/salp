export {
  WorkspaceController,
  WorkspaceSources,
  type WorkspacePlanProgress,
  type WorkspaceProjectIdentity
} from './workspaceController'

export {
  WorkspaceResourceRegistry,
  type WorkspaceResource,
  type EditorResourceHandle
} from './workspaceController'

export { WorkspaceMove, type PathMove, type WorkspaceAssetDocument } from './workspaceSources'

export * from './authoredPreconditions'

export {
  ResourceTransactions,
  separateStep,
  resourceHistory,
  type ResourceTransaction,
  type TransactionResource,
  type HistoryDirection
} from './resourceTransactions'

export {
  discardChanges,
  hasUnsavedResourceChangesNow,
  revisionNow
} from './workspaceResourceRegistry'

export {
  captureOwnedOperation,
  isOperationRetired,
  OperationRetiredError,
  type CapturedOperation,
  type OperationRetirement
} from './capturedOperation'
