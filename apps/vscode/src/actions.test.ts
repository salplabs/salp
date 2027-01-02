import { expect, test, vi } from 'vite-plus/test'
import * as vscode from 'vscode'
import { ProjectActions } from './actions'

const { published, finish } = vi.hoisted(() => ({
  published: new Map<string, unknown>(),
  finish: [] as Array<(...paths: string[]) => void>
}))

vi.mock('node:child_process', () => ({
  execFile(
    _cli: string,
    _args: string[],
    _options: unknown,
    done: (error: null, stdout: string) => void
  ) {
    finish.push((...paths) =>
      done(
        null,
        JSON.stringify({
          diagnostics: paths.map(path => ({ path, severity: 'error', rule: 'test', message: path }))
        })
      )
    )
  }
}))

vi.mock('vscode', () => {
  const disposable = { dispose() {} }
  return {
    DiagnosticSeverity: { Error: 0 },
    Diagnostic: class {},
    Range: class {},
    ProgressLocation: { Notification: 1 },
    Uri: {
      file: (path: string) => path,
      joinPath: (_root: string, path: string) => path,
      parse: (path: string) => path
    },
    languages: {
      createDiagnosticCollection: () => Object.assign(published, disposable),
      onDidChangeDiagnostics: () => disposable,
      getDiagnostics: () => []
    },
    workspace: {
      textDocuments: [{ uri: 'dirty', isDirty: true }],
      getWorkspaceFolder: () => ({ uri: 'root' }),
      getConfiguration: () => ({ get: () => '' })
    },
    window: {
      withProgress: (_options: unknown, task: Parameters<typeof vscode.window.withProgress>[1]) =>
        task(
          { report() {} },
          { isCancellationRequested: false, onCancellationRequested: () => disposable }
        ),
      showInformationMessage: async () => undefined,
      showErrorMessage: (error: string) => {
        throw new Error(error)
      }
    }
  }
})

test('a late check skips changed and deleted files only for that run', async () => {
  const actions = new ProjectActions(
    { uri: vscode.Uri.file('root'), name: 'project', index: 0 },
    'salp'
  )
  const old = actions.check()
  const current = actions.check()
  finish.shift()!('obsolete')
  await old
  expect(published.size).toBe(0)
  for (const path of ['saved', 'deleted']) actions.invalidate(vscode.Uri.file(path))
  finish.shift()!('saved', 'deleted', 'dirty', 'unchanged')
  await current
  expect([...published.keys()]).toEqual(['unchanged'])

  actions.invalidate(vscode.Uri.file('unchanged'))
  expect(published.size).toBe(0)
  const next = actions.check()
  finish.shift()!('saved', 'unchanged')
  await next
  expect([...published.keys()]).toEqual(['saved', 'unchanged'])
  actions.dispose()
})
