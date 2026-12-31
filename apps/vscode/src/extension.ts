import { setupError } from './recovery'
import { createProject, installExtension, manageExtensions } from './commands'
import { Projects } from './explorer'
import { dataEnvironment, watchData } from './data'
import { ProjectActions } from './actions'
import { allowTrigger, matchQuotedEdits, startsJsonValue } from './completion'
import * as vscode from 'vscode'
import { CloseAction, LanguageClient, State } from 'vscode-languageclient/node'
import { resolveServerCommand } from './serverPath'
import { ServerProcess } from './server'
import { isProject, selectorGroups, selectors } from './project'

/** The client forces a popup for a failed start, even after we stopped it or report it ourselves. */
class Client extends LanguageClient {
  quiet = false

  override error(...[message, data, show]: Parameters<LanguageClient['error']>) {
    super.error(message, data, this.quiet ? false : show)
  }
}

let shutdown: (() => Promise<void>) | undefined

async function recognized(folder: vscode.WorkspaceFolder) {
  if (folder.uri.scheme !== 'file') return false
  try {
    const bytes = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(folder.uri, 'config.json'))
    return isProject(new TextDecoder().decode(bytes))
  } catch (error) {
    if (!(error instanceof vscode.FileSystemError && error.code === 'FileNotFound')) throw error
    return false
  }
}

export function activate(context: vscode.ExtensionContext) {
  const output = vscode.window.createOutputChannel('Salp Language Server', { log: true })
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100)
  status.command = 'salp.showLogs'
  status.tooltip = 'Show logs'
  context.subscriptions.push(output, status)
  type Session = {
    server: Client
    process: ServerProcess
    command: string
    actions?: ProjectActions
    watcher?: vscode.FileSystemWatcher
  }
  const sessions = new Map<string, Session>()
  const projects = () => [...sessions.values()].flatMap(s => (s.actions ? [s.actions] : []))
  const explorer = new Projects(() => projects().map(p => p.folder))
  let pending = Promise.resolve()
  let restarting = 0

  function executable(folder?: vscode.WorkspaceFolder) {
    return resolveServerCommand(
      context.extensionPath,
      vscode.workspace.getConfiguration('salp.lsp', folder?.uri).get<string>('serverPath', 'salp'),
      folder ? [folder.uri.fsPath] : [],
      process.platform,
      context.extensionMode === vscode.ExtensionMode.Development
    )
  }

  async function stop(key: string) {
    const session = sessions.get(key)
    if (!session) return
    sessions.delete(key)
    session.actions?.dispose()
    session.watcher?.dispose()
    session.server.quiet = true
    const running = session.server.state === State.Running
    try {
      await session.process.stop(running ? () => session.server.dispose() : undefined)
    } catch (error) {
      // The process is killed either way, so a replacement can start.
      output.warn(`Salp server did not stop cleanly: ${error}`)
    }
  }

  async function start(folder?: vscode.WorkspaceFolder) {
    let actions: ProjectActions | undefined
    let watcher: vscode.FileSystemWatcher | undefined
    const { command, source } = executable(folder ?? vscode.workspace.workspaceFolders?.[0])
    output.info(`Starting ${command} lsp (${source}) for ${folder?.name ?? 'standalone files'}`)
    const root = folder?.uri.toString()
    if (folder) {
      actions = new ProjectActions(folder, command)
      watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, '**/*'))
    }
    if (watcher) {
      watcher.onDidCreate(() => explorer.refresh())
      watcher.onDidDelete(() => explorer.refresh())
      watcher.onDidChange(uri => actions?.invalidate(uri))
      watcher.onDidDelete(uri => actions?.invalidate(uri))
    }
    const serverProcess = new ServerProcess(command, ['lsp'], folder?.uri.fsPath, dataEnvironment())
    const server: Client = new Client('salp', 'Salp Language Server', () => serverProcess.spawn(), {
      documentSelector: selectors(root),
      workspaceFolder: folder,
      synchronize: { fileEvents: watcher },
      outputChannel: output,
      // Failures are reported once, with ways to fix them, by `setupError`.
      initializationFailedHandler: () => false,
      errorHandler: {
        error: (...details) => crashes.error(...details),
        closed: () =>
          serverProcess.stopped
            ? { action: CloseAction.DoNotRestart, handled: true }
            : crashes.closed()
      },
      middleware: {
        async provideCompletionItem(document, position, context, token, next) {
          const result = await next(document, position, context, token)
          if (result) matchQuotedEdits(document, Array.isArray(result) ? result : result.items)
          return result
        }
      }
    })
    const crashes = server.createDefaultErrorHandler()
    const session = { server, process: serverProcess, actions, watcher, command }
    sessions.set(root ?? '', session)
    server.registerFeature({
      fillClientCapabilities() {},
      preInitialize(capabilities, selector) {
        const languages = capabilities.experimental?.salpLanguages
        const groups = selectorGroups(root, languages)
        selector?.splice(0, selector.length, ...Object.values(groups).flat())

        // VS Code can retry a triggered request as an invocation. Register only
        // meaningful triggers up front so layout characters never open the menu.
        const completion = capabilities.completionProvider
        if (!completion) return
        delete capabilities.completionProvider
        const feature = server.getFeature('textDocument/completion')
        for (const [language, documentSelector] of Object.entries(groups)) {
          if (!documentSelector.length) continue
          const registerOptions = {
            ...completion,
            documentSelector,
            triggerCharacters: completion.triggerCharacters?.filter(char =>
              allowTrigger(language, char)
            )
          }
          feature.register({ id: 'salp-' + language, registerOptions })
        }
      },
      initialize() {},
      getState: () => ({ kind: 'static' }),
      clear() {}
    })
    server.onDidChangeState(({ newState }) => {
      if (sessions.get(root ?? '') !== session) return
      const failed = [...sessions.values()].some(s => s.server.state === State.StartFailed)
      status.text = `$(radio-tower) Salp: ${failed ? 'Failed' : State[newState]}`
      status.show()
    })
    server.quiet = true
    try {
      await server.start()
      server.quiet = serverProcess.stopped
    } catch (error) {
      if (serverProcess.stopped) return
      await serverProcess.stop()
      setupError(output, error, folder)
      return
    }
    const version = server.initializeResult?.serverInfo?.version
    if (version && version !== context.extension.packageJSON.version) {
      const message = `Salp CLI ${version} differs from extension ${context.extension.packageJSON.version}. Language features may be out of sync.`
      output.warn(message)
      void vscode.window.showWarningMessage(message, 'Open Settings').then(choice => {
        if (choice)
          void vscode.commands.executeCommand(
            'workbench.action.openSettings',
            'salp.lsp.serverPath'
          )
      })
    }
  }

  function suggestValue({ document, contentChanges, reason }: vscode.TextDocumentChangeEvent) {
    const editor = vscode.window.activeTextEditor
    const [change] = contentChanges
    if (reason || contentChanges.length !== 1 || change.text !== ' ' || change.rangeLength) return
    if (editor?.document !== document || editor.selections.length !== 1) return
    const folder = vscode.workspace.getWorkspaceFolder(document.uri)
    if (!folder || !sessions.has(folder.uri.toString())) return
    const { line, character } = change.range.start
    const before = document.lineAt(line).text.slice(0, character + 1)
    if (!startsJsonValue(document.languageId, before)) return
    if (!vscode.workspace.getConfiguration('editor', document).get('suggestOnTriggerCharacters'))
      return
    void vscode.commands.executeCommand('editor.action.triggerSuggest')
  }

  function updateEditorContext() {
    const uri = vscode.window.activeTextEditor?.document.uri
    const folder = uri && vscode.workspace.getWorkspaceFolder(uri)
    void vscode.commands.executeCommand(
      'setContext',
      'salp.projectEditor',
      !!folder && sessions.has(folder.uri.toString())
    )
  }

  // Each native server attaches to one project on its first didOpen.
  // Returns the starts, so that a server that hangs cannot hold up a later restart.
  async function sync(reset: boolean) {
    const wanted = new Map<string, vscode.WorkspaceFolder | undefined>()
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      try {
        if (await recognized(folder)) wanted.set(folder.uri.toString(), folder)
      } catch (error) {
        output.warn(`Cannot read ${folder.name}/config.json: ${error}`)
      }
    }
    await vscode.commands.executeCommand('setContext', 'salp.project', wanted.size > 0)
    if (!wanted.size && vscode.workspace.textDocuments.some(isStandalone)) wanted.set('', undefined)
    const obsolete = [...sessions].filter(
      ([key, session]) =>
        reset ||
        !wanted.has(key) ||
        session.command !==
          executable(wanted.get(key) ?? vscode.workspace.workspaceFolders?.[0]).command
    )
    await Promise.all(obsolete.map(([key]) => stop(key)))
    if (!wanted.size) status.hide()
    const starts = [...wanted]
      .filter(([key]) => !sessions.has(key))
      .map(([, folder]) => start(folder))
    updateEditorContext()
    explorer.refresh()
    return { started: Promise.all(starts) }
  }

  function restart(reset = true) {
    const failed = (error: unknown) => {
      status.text = '$(error) Salp: Failed'
      status.show()
      setupError(output, error)
    }
    restarting++
    const synced = pending
      .then(() => sync(reset))
      .finally(() => {
        restarting--
      })
    pending = synced.then(
      () => {},
      () => {}
    )
    return synced.then(({ started }) => started).then(() => {}, failed)
  }

  function isStandalone(document: vscode.TextDocument) {
    return document.uri.scheme === 'file' && ['molang', 'mcfunction'].includes(document.languageId)
  }

  const configs = vscode.workspace.createFileSystemWatcher('**/config.json')
  async function detect(uri: vscode.Uri) {
    const folder = vscode.workspace.getWorkspaceFolder(uri)
    if (!folder || vscode.Uri.joinPath(folder.uri, 'config.json').toString() !== uri.toString())
      return
    await restart(false)
  }

  async function select(target?: { uri: vscode.Uri }) {
    const all = projects()
    if (target?.uri) {
      return all.find(project => project.folder.uri.toString() === target.uri.toString())
    }
    if (all.length < 2) return all[0]
    const uri = vscode.window.activeTextEditor?.document.uri
    const active = uri && vscode.workspace.getWorkspaceFolder(uri)
    const current = all.find(p => p.folder.uri.toString() === active?.uri.toString())
    if (current) return current
    return (
      await vscode.window.showQuickPick(
        all.map(project => ({
          label: project.folder.name,
          description: project.folder.uri.fsPath,
          project
        })),
        { title: 'Choose Salp Project' }
      )
    )?.project
  }

  function reportFailure(action: string, error: unknown) {
    output.error(`${action}: ${error}`)
    const detail = error instanceof Error ? error.message : String(error)
    void vscode.window
      .showErrorMessage(`Salp • ${action}: ${detail.split('\n')[0]}`, 'Show Logs')
      .then(choice => {
        if (choice) output.show()
      })
  }

  function command(id: string, run: (project: ProjectActions) => unknown) {
    return vscode.commands.registerCommand('salp.' + id, async (target?: { uri: vscode.Uri }) => {
      const project = await select(target)
      if (!project) return
      try {
        return await run(project)
      } catch (error) {
        reportFailure(project.folder.name, error)
      }
    })
  }

  context.subscriptions.push(
    explorer,
    vscode.window.registerTreeDataProvider('salp.projects', explorer),
    configs,
    vscode.window.onDidChangeActiveTextEditor(updateEditorContext),
    watchData(() => void restart()),
    configs.onDidCreate(detect),
    configs.onDidChange(detect),
    configs.onDidDelete(detect),
    vscode.workspace.onDidChangeTextDocument(event => {
      if (event.contentChanges.length)
        for (const project of projects()) project.invalidate(event.document.uri)
      suggestValue(event)
    }),
    vscode.commands.registerCommand('salp.create', async () => {
      try {
        await createProject(executable(vscode.workspace.workspaceFolders?.[0]).command)
      } catch (error) {
        reportFailure('Create Project', error)
      }
    }),
    command('check', p => p.check()),
    command('build', p => p.run('build')),
    command('buildProfile', p => p.run('build', true)),
    command('dev', p => p.run('dev')),
    command('devProfile', p => p.run('dev', true)),
    command('stopDev', p => p.stopDev()),
    command('export', p => p.run('export', true)),
    command('installExtension', p => installExtension(p.folder)),
    command('manageExtensions', p => manageExtensions(p.folder)),
    vscode.commands.registerCommand('salp.restart', () => restart()),
    vscode.commands.registerCommand('salp.showLogs', () => output.show()),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('salp.lsp.serverPath')) void restart(false)
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => restart(false)),
    vscode.workspace.onDidOpenTextDocument(document => {
      if (!sessions.size && !restarting && isStandalone(document)) void restart()
    })
  )
  shutdown = () =>
    pending.then(async () => {
      await Promise.all([...sessions.keys()].map(stop))
    })
  return restart()
}

export function deactivate() {
  return shutdown?.()
}
