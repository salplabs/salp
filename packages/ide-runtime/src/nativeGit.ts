import type { GitRequest, SERVICE_ROUTES } from '@salplabs/protocol'
import type { ProjectGit, GitOperationResult } from './contracts'
import { servicePayload } from './serviceClient'
import { tauriServiceRequest } from './tauriServiceTransport'

type GitRoutes = typeof SERVICE_ROUTES.git
type Operation = {
  [K in keyof GitRoutes]: GitRoutes[K][number] extends 'operation' ? K : never
}[keyof GitRoutes]

async function gitOperation(
  request: Extract<GitRequest, { type: Operation }>
): Promise<GitOperationResult> {
  return servicePayload(await tauriServiceRequest({ domain: 'git', request }))
}

export function createNativeGit(rootPath: string): ProjectGit {
  return {
    status: async () => {
      const result = await tauriServiceRequest({
        domain: 'git',
        request: { type: 'status', rootPath }
      })
      return servicePayload(result)
    },
    init: () => gitOperation({ type: 'init', rootPath }),
    diff: async (path, staged = false, originalPath = null) => {
      const result = await tauriServiceRequest({
        domain: 'git',
        request: { type: 'diff', rootPath, path: path ?? null, staged, originalPath }
      })
      return servicePayload(result)
    },
    indexText: async path => {
      const result = await tauriServiceRequest({
        domain: 'git',
        request: { type: 'indexText', rootPath, path }
      })
      return result.text
    },
    stage: paths => gitOperation({ type: 'stage', rootPath, paths }),
    unstage: paths => gitOperation({ type: 'unstage', rootPath, paths }),
    applySelection: (path, expectedPatch, selectedLines, staged) =>
      gitOperation({
        type: 'applySelection',
        rootPath,
        path,
        expectedPatch,
        selectedLines,
        staged
      }),
    resolveConflict: (path, resolution) =>
      gitOperation({ type: 'resolveConflict', rootPath, path, resolution }),
    merge: action => gitOperation({ type: 'merge', rootPath, action }),
    rebase: action => gitOperation({ type: 'rebase', rootPath, action }),
    discard: paths => gitOperation({ type: 'discard', rootPath, paths }),
    commit: message => gitOperation({ type: 'commit', rootPath, message }),
    branches: async () => {
      const result = await tauriServiceRequest({
        domain: 'git',
        request: { type: 'branches', rootPath }
      })
      return result.branches
    },
    checkout: name => gitOperation({ type: 'checkoutBranch', rootPath, name }),
    createBranch: name => gitOperation({ type: 'createBranch', rootPath, name }),
    deleteBranch: name => gitOperation({ type: 'deleteBranch', rootPath, name }),
    history: async (path, limit = 50) => {
      const result = await tauriServiceRequest({
        domain: 'git',
        request: { type: 'history', rootPath, path: path ?? null, limit }
      })
      return result.entries
    },
    remotes: async () => {
      const result = await tauriServiceRequest({
        domain: 'git',
        request: { type: 'remotes', rootPath }
      })
      return result.remotes
    },
    fetch: () => gitOperation({ type: 'fetch', rootPath }),
    pull: () => gitOperation({ type: 'pull', rootPath }),
    push: () => gitOperation({ type: 'push', rootPath }),
    publishPlan: async (newRemote = null) => {
      const result = await tauriServiceRequest({
        domain: 'git',
        request: { type: 'publishPlan', rootPath, newRemote }
      })
      return servicePayload(result)
    },
    publish: async request => {
      const result = await tauriServiceRequest({
        domain: 'git',
        request: { type: 'publish', rootPath, ...request }
      })
      return result.outcome
    }
  }
}
