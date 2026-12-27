import type { CiReport } from '@salpland/ide-runtime/browser'
import type { captureProjectOperation } from '~/utils/projectOperation'
import type { useToast } from '~/composables/useToast'
import { taskProgress } from '~/shared/taskProgress'

type Toast = Parameters<ReturnType<typeof useToast>['add']>[0]

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

/** What a run says in a toast. The full report is in its summary. */
export function localCiResult(report: CiReport): Pick<Toast, 'title' | 'description' | 'color'> {
  const { check, error, exports } = report
  const warnings = check?.warnings ? plural(check.warnings, 'warning') : undefined
  if (check && !check.passed) {
    const first = check.diagnostics.find(item => item.severity === 'error')
    const place = first?.path
      ? `${first.path}${first.range ? `:${first.range.start.line + 1}` : ''}: `
      : ''
    return {
      title: `CI would fail with ${plural(check.errors, 'error')}`,
      description: first ? `${place}${first.message}` : warnings,
      color: 'error'
    }
  }
  if (error) return { title: 'CI would fail', description: error, color: 'error' }
  const files = exports.map(item => item.file.split('/').pop()).join(', ')
  return {
    title: 'CI would pass',
    description: [warnings, files || 'No files to export'].filter(Boolean).join('. '),
    color: warnings ? 'warning' : 'success'
  }
}

/** The command that runs what CI runs, one at a time. */
export function createLocalCi(options: {
  capture: () => ReturnType<typeof captureProjectOperation>
  request: (rootPath: string) => Promise<CiReport>
  dirtyCount: () => number
  toast: Pick<ReturnType<typeof useToast>, 'add'>
  openFile: (path: string, line?: number, column?: number) => unknown
  showFiles: () => unknown
}): () => Promise<void> {
  let running = false
  return async () => {
    const operation = options.capture()
    if (running || !operation || operation.project.origin !== 'native') return
    running = true
    const task = taskProgress.start({
      label: 'CI',
      icon: 'check',
      detail: 'Checking and exporting the project'
    })
    try {
      const unsaved = options.dirtyCount()
      const report = await options.request(operation.project.locationKey)
      if (!operation.isCurrent()) return
      const result = localCiResult(report)
      const first = report.check?.diagnostics.find(item => item.severity === 'error' && item.path)
      options.toast.add({
        ...result,
        description: [
          result.description,
          unsaved ? `${plural(unsaved, 'file')} with unsaved changes ran as last saved.` : undefined
        ]
          .filter(Boolean)
          .join('\n'),
        actions: [
          { label: 'Report', onClick: () => void options.openFile('target/ci/summary.md') },
          ...(first?.path
            ? [
                {
                  label: 'First error',
                  onClick: () =>
                    void options.openFile(
                      first.path!,
                      first.range?.start.line,
                      first.range?.start.character
                    )
                }
              ]
            : []),
          ...(report.exports.length
            ? [{ label: 'Show files', onClick: () => void options.showFiles() }]
            : [])
        ]
      })
    } catch (cause) {
      if (!operation.isCurrent()) return
      options.toast.add({
        title: 'CI couldn’t run',
        description: cause instanceof Error ? cause.message : String(cause),
        color: 'error'
      })
    } finally {
      running = false
      task.finish()
    }
  }
}
