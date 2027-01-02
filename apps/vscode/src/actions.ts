import * as vscode from 'vscode'
import { dataEnvironment } from './data'
import { execFile } from 'node:child_process'
import { cliError, findings, profiles } from './workflow'

const severity: Record<string, vscode.DiagnosticSeverity> = {
  error: vscode.DiagnosticSeverity.Error,
  warning: vscode.DiagnosticSeverity.Warning,
  hint: vscode.DiagnosticSeverity.Hint,
  info: vscode.DiagnosticSeverity.Information
}

export class ProjectActions {
  private readonly problems = vscode.languages.createDiagnosticCollection('salp-check')
  private readonly report = new Map<string, vscode.Diagnostic[]>()
  private readonly changes = vscode.languages.onDidChangeDiagnostics(({ uris }) => {
    for (const uri of uris) this.publish(uri)
  })
  private checkRun?: { controller: AbortController; invalidated: Set<string> }
  private launching = false

  constructor(
    readonly folder: vscode.WorkspaceFolder,
    private readonly cli: string
  ) {}

  private dev() {
    return vscode.tasks.taskExecutions.find(
      ({ task }) =>
        task.definition.type === 'salp' &&
        task.definition.action === 'dev' &&
        typeof task.scope === 'object' &&
        task.scope.uri.toString() === this.folder.uri.toString()
    )
  }

  stopDev() {
    const running = this.dev()
    if (running) running.terminate()
    else vscode.window.setStatusBarMessage('Salp Dev Mode is not running.', 3000)
  }

  dispose() {
    this.checkRun?.controller.abort()
    this.changes.dispose()
    this.problems.dispose()
  }

  async run(action: 'dev' | 'build' | 'export', pick = false) {
    if (action === 'dev' && (this.launching || this.dev())) {
      vscode.window.setStatusBarMessage('Salp Dev Mode is already running.', 3000)
      return
    }
    let profile: string | undefined
    if (pick) {
      const config = await vscode.workspace.fs.readFile(
        vscode.Uri.joinPath(this.folder.uri, 'config.json')
      )
      const names = profiles(new TextDecoder().decode(config))
      if (action !== 'dev') names.unshift(...names.splice(names.indexOf('release'), 1))
      profile = await vscode.window.showQuickPick(names, {
        title:
          action === 'dev'
            ? 'Start Dev Mode with Profile'
            : action === 'export'
              ? 'Export Add-on with Profile'
              : 'Build with Profile'
      })
      if (!profile) return
    }
    // A second command may have started Dev Mode while the picker was open.
    if (pick && action === 'dev' && (this.launching || this.dev())) return
    const args = profile ? [action, '--profile', profile] : [action]
    if (action === 'export') args.push('--format', 'mcaddon')
    const task = new vscode.Task(
      { type: 'salp', action, profile },
      this.folder,
      args.join(' '),
      'Salp',
      new vscode.ProcessExecution(this.cli, args, {
        cwd: this.folder.uri.fsPath,
        env: dataEnvironment()
      })
    )
    task.isBackground = action === 'dev'
    task.group = vscode.TaskGroup.Build
    if (action === 'dev') this.launching = true
    try {
      await vscode.tasks.executeTask(task)
    } finally {
      if (action === 'dev') this.launching = false
    }
  }

  invalidate(uri: vscode.Uri) {
    const key = uri.toString()
    this.checkRun?.invalidated.add(key)
    if (this.report.delete(key)) this.problems.delete(uri)
  }

  // Keep the live server's quick fixes when the saved report has the same finding.
  private publish(uri: vscode.Uri) {
    const report = this.report.get(uri.toString())
    if (!report) return
    const live = vscode.languages.getDiagnostics(uri).filter(d => d.source?.startsWith('salp'))
    const next = report.filter(
      item =>
        !live.some(
          d =>
            (typeof d.code === 'object' ? d.code.value : d.code) === item.code &&
            d.range.start.isEqual(item.range.start)
        )
    )
    const previous = this.problems.get(uri) ?? []
    if (previous.length !== next.length || next.some((d, i) => d !== previous[i])) {
      this.problems.set(uri, next)
    }
  }

  async check() {
    this.checkRun?.controller.abort()
    const controller = new AbortController()
    const invalidated = new Set<string>()
    this.checkRun = { controller, invalidated }
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Checking ${this.folder.name}`,
        cancellable: true
      },
      async (_, token) => {
        const cancel = token.onCancellationRequested(() => controller.abort())
        try {
          const stdout = await new Promise<string>((resolve, reject) => {
            execFile(
              this.cli,
              ['check', '--json'],
              {
                cwd: this.folder.uri.fsPath,
                env: { ...process.env, ...dataEnvironment() },
                signal: controller.signal,
                maxBuffer: 64 * 1024 * 1024
              },
              (error, stdout, stderr) => {
                // Findings that fail the check still produce a complete JSON report.
                if (error && !(error.code === 1 && stdout.trim()))
                  reject(cliError(Object.assign(error, { stderr })))
                else resolve(stdout)
              }
            )
          })
          if (controller.signal.aborted) return
          const dirty = new Set(
            vscode.workspace.textDocuments
              .filter(
                d =>
                  d.isDirty &&
                  vscode.workspace.getWorkspaceFolder(d.uri)?.uri.toString() ===
                    this.folder.uri.toString()
              )
              .map(d => d.uri.toString())
          )
          const items = findings(stdout)
          this.report.clear()
          this.problems.clear()
          const groups = this.report
          for (const item of items) {
            const uri = vscode.Uri.joinPath(this.folder.uri, item.path || 'config.json')
            const key = uri.toString()
            if (invalidated.has(key) || dirty.has(key)) continue
            const { start, end } = item.range ?? {
              start: { line: 0, character: 0 },
              end: { line: 0, character: 0 }
            }
            const diagnostic = new vscode.Diagnostic(
              new vscode.Range(start.line, start.character, end.line, end.character),
              item.message,
              severity[item.severity] ?? vscode.DiagnosticSeverity.Information
            )
            diagnostic.code = item.rule
            diagnostic.source = 'Salp Check'
            const group = groups.get(key) ?? []
            group.push(diagnostic)
            groups.set(key, group)
          }
          for (const key of groups.keys()) this.publish(vscode.Uri.parse(key))
          if (groups.size) {
            const files = groups.size === 1 ? '1 file' : `${groups.size} files`
            void vscode.window
              .showInformationMessage(
                `${this.folder.name}: Salp found issues in ${files}.`,
                'Show Problems'
              )
              .then(choice => {
                if (choice) void vscode.commands.executeCommand('workbench.actions.view.problems')
              })
          } else {
            vscode.window.setStatusBarMessage(
              dirty.size
                ? 'No findings for saved files. Save changes and check again.'
                : 'Salp found no problems.',
              5000
            )
          }
        } catch (error) {
          if (!controller.signal.aborted)
            void vscode.window.showErrorMessage(
              `Salp check failed: ${error instanceof Error ? error.message : error}`
            )
        } finally {
          if (this.checkRun?.controller === controller) this.checkRun = undefined
          cancel.dispose()
        }
      }
    )
  }
}
