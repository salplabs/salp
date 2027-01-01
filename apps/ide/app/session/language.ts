import { createEffect, createMemo, createSignal, onCleanup, untrack } from '@solidjs/signals'
import { writeClipboardText } from '@salplabs/ui'
import { createLocalCi } from '~/builds/localCi'
import { createProjectLintPlanApplier } from '~/language/projectLintOperations'
import { useProjectLint } from '~/language/useProjectLint'
import { useContentLogDiagnostics } from '~/language/useContentLogDiagnostics'
import { useProjectDiagnostics } from '~/language/useProjectDiagnostics'
import { createProjectLanguageOperations } from '~/language/projectLanguageOperations'
import type { useIdeFileOpeners } from '~/files/useIdeFileOpeners'
import type { createPanelLayout } from './layout'
import type { Build } from './build'
import type { useLanguageService } from '~/language/useLanguageService'
import type { useIdePanelHost } from '~/workbench/output/panelHost'
import type { useToast } from '~/shell/notifications/useToast'
import { StaleProjectOperation } from '~/project/projectOperation'
import type { ProjectServices } from './project'
import type { createFileCommands } from './files'

type Language = ReturnType<typeof useLanguageService>

/** Lets the language server and the editor change project files and open them. */
export function answerLanguageRequests(
  { documents, lifetime }: ProjectServices,
  languageService: Language,
  {
    openFileLocation,
    ...changes
  }: Pick<
    Parameters<typeof createProjectLanguageOperations>[0],
    'captureFileChangeNotifications' | 'rename'
  > & {
    openFileLocation: ReturnType<typeof useIdeFileOpeners>['openFileLocation']
  }
) {
  languageService.answerRequests({
    ...createProjectLanguageOperations({ lifetime, documents, ...changes }),
    openLocation: (path, position, _owner, inTab) =>
      openFileLocation(
        path,
        position && position.line + 1,
        position && position.character + 1,
        undefined,
        { inTab }
      )
  })
}

export function startupGate(diagnosticsSettled: () => boolean) {
  const [waited, setWaited] = createSignal(false)
  const timer = setTimeout(() => setWaited(true), 2000)
  onCleanup(() => clearTimeout(timer))
  return createMemo(() => diagnosticsSettled() || waited())
}

export function createLint(options: {
  project: ProjectServices
  dirtyCount(): number
  create(path: string): Promise<void>
  toast: ReturnType<typeof useToast>
  files: ReturnType<typeof createFileCommands>
  showProblems(): void
}) {
  const {
    project: { documents, lifetime },
    dirtyCount,
    toast,
    files,
    showProblems
  } = options
  const { openProblem, revealInFileManager } = files
  const projectLint = useProjectLint({
    lifetime,
    overlays: () =>
      documents.resources
        .documents()
        .filter(document => documents.isDirtyNow(document.path))
        .map(({ path, source }) => ({ path, text: source.value })),
    beforeLint: async () => {
      const operation = lifetime.capture()
      if (!operation) throw new StaleProjectOperation()
      await operation.run(() => operation.controller.flush())
    },
    applyPlan: createProjectLintPlanApplier({
      lifetime,
      documents,
      create: options.create
    })
  })
  // Lint reads files from disk, so check again after files were saved.
  createEffect(
    dirtyCount,
    (count, previous) => {
      if (previous !== undefined && count < previous) untrack(() => projectLint.schedule())
    },
    { defer: true }
  )
  const applyLintFix: Parameters<typeof useIdePanelHost>[0]['applyLintFix'] = async (
    diagnostic,
    title
  ) => {
    const operation = lifetime.capture()
    if (!operation) return
    try {
      const outcome = await projectLint.applyFix(diagnostic, title)
      if (!operation.isCurrent()) return
      if (outcome === 'failed')
        toast.add({
          title: 'Check failed',
          description: projectLint.error() ?? undefined,
          color: 'error'
        })
      else if (outcome === 'resolved')
        toast.add({ title: 'This problem is already resolved', color: 'neutral' })
    } catch (cause) {
      if (!operation.isCurrent()) return
      toast.add({
        title: 'Could not apply the fix',
        description: cause instanceof Error ? cause.message : String(cause),
        color: 'error'
      })
    }
  }
  return {
    problems: projectLint.problems,
    applyLintFix,
    commands: {
      runCi: createLocalCi({
        capture: lifetime.capture,
        request: async rootPath =>
          (await import('@salplabs/ide-runtime/local-ci')).runLocalCi(rootPath),
        dirtyCount,
        toast,
        openFile: (path, line = 0, column = 0) => openProblem(path, line + 1, column + 1),
        showFiles: () => revealInFileManager('target/ci')
      }),
      run: async () => {
        const operation = lifetime.capture()
        if (!operation) return
        showProblems()
        const report = await projectLint.run()
        if (!operation.isCurrent()) return
        if (!report && projectLint.error()) {
          toast.add({
            title: 'Check failed',
            description: projectLint.error() ?? undefined,
            color: 'error'
          })
        }
      },
      fixAll: async () => {
        const operation = lifetime.capture()
        if (!operation) return
        let fixed: number
        try {
          fixed = await projectLint.fixAll()
          if (!operation.isCurrent()) return
        } catch (cause) {
          if (!operation.isCurrent()) return
          toast.add({
            title: 'Could not apply fixes',
            description: cause instanceof Error ? cause.message : String(cause),
            color: 'error'
          })
          return
        }
        if (projectLint.error()) {
          toast.add({
            title: 'Check failed',
            description: projectLint.error() ?? undefined,
            color: 'error'
          })
        } else {
          toast.add(
            fixed
              ? {
                  title: `Fixed ${fixed} problem${fixed === 1 ? '' : 's'}`,
                  description: 'Changes are unsaved — review them in the editor and save.',
                  color: 'success',
                  icon: 'i-lucide-wand-sparkles'
                }
              : { title: 'No automatic fixes available', color: 'neutral' }
          )
        }
      }
    }
  }
}

export function reportLanguage(
  languageService: Language,
  toast: ReturnType<typeof useToast>,
  showLanguageServerLog: () => void
) {
  createEffect(
    languageService.status,
    (status, previous) => {
      if (status !== 'error' || previous === 'error') return
      untrack(() => {
        toast.add({
          title: 'Language server unavailable',
          description: languageService.error() ?? 'Editing continues without diagnostics.',
          color: 'warning',
          icon: 'i-lucide-message-circle-warning',
          actions: [
            {
              label: 'Restart',
              icon: 'i-lucide-rotate-cw',
              onClick: () => void languageService.restart()
            },
            { label: 'Show log', icon: 'i-lucide-scroll-text', onClick: showLanguageServerLog }
          ]
        })
      })
    },
    { defer: true }
  )
  async function copyLanguageServerReport() {
    const report = languageService.diagnosticsReport()
    try {
      await writeClipboardText(report)
      toast.add({
        title: 'Language server report copied',
        color: 'success',
        icon: 'i-lucide-clipboard-check'
      })
    } catch (cause) {
      toast.add({
        title: 'Could not copy the report',
        description: cause instanceof Error ? cause.message : String(cause),
        color: 'error',
        icon: 'i-lucide-alert-triangle'
      })
    }
  }
  return { restartLanguageServer: languageService.restart, copyLanguageServerReport }
}

export function createContentLog(
  workspace: ProjectServices['workspace'],
  bottomPanel: ReturnType<typeof createPanelLayout>['bottomPanel'],
  startupSettled: () => boolean,
  projectFileList: () => Promise<string[]> | string[]
) {
  return useContentLogDiagnostics({
    project: workspace.project,
    native: createMemo(
      () => workspace.runtimeKind() === 'tauri' && workspace.project()?.origin === 'native'
    ),
    files: projectFileList,
    enabled: createMemo(
      () => startupSettled() || (bottomPanel.open() && bottomPanel.activeTab() === 'problems')
    )
  })
}

export function createDiagnostics(
  workspace: ProjectServices['workspace'],
  languageService: Language,
  build: Build['build'],
  contentLog: ReturnType<typeof createContentLog>,
  lint: ReturnType<typeof createLint>
) {
  return useProjectDiagnostics({
    table: languageService.problemTable,
    language: languageService.problemRevision,
    build: build.state,
    minecraft: contentLog.problems,
    lint: lint.problems,
    projectRoot: createMemo(() => workspace.project()?.locationKey ?? '')
  })
}
