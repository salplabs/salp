import * as vscode from 'vscode'

export function setupError(
  output: vscode.LogOutputChannel,
  error: unknown,
  folder?: vscode.WorkspaceFolder
) {
  const name = folder ? ` for ${folder.name}` : ''
  const code = (error as NodeJS.ErrnoException)?.code
  const message =
    code === 'ENOENT'
      ? 'Cannot find the Salp executable. Install the native VSIX or set salp.lsp.serverPath.'
      : code === 'EACCES' || code === 'EPERM'
        ? 'Cannot run Salp. Check executable permissions and salp.lsp.serverPath.'
        : 'Check the CLI path and its matching Bedrock data.'
  output.error(`Salp${name}: ${error}`)
  void vscode.window
    .showErrorMessage(
      `Salp failed to start${name}. ${message}`,
      'Retry',
      'Open Settings',
      'Show Logs'
    )
    .then(choice => {
      if (choice === 'Show Logs') output.show()
      if (choice === 'Open Settings')
        void vscode.commands.executeCommand('workbench.action.openSettings', 'salp.lsp.serverPath')
      if (choice === 'Retry') void vscode.commands.executeCommand('salp.restart')
    })
}
