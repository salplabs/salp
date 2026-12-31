import { createSignal } from '@solidjs/signals'
import type { OpenedProject } from '@salpland/ide-runtime/protocol'
import type { SidebarFeatureDuplicate, SidebarFeatureDuplicateSnapshot } from '~/shared/sidebarHost'
import { fileTypeDuplicateLabel } from '@salpland/ide-runtime/browser/shell'
import type { FeaturePlanner } from '~/shared/featurePlanning'
import type { FeatureDuplicate } from './useFeatureStudio'

const closed: SidebarFeatureDuplicateSnapshot = {
  path: null,
  label: null,
  baseIdentifier: null,
  suggested: null,
  named: false,
  loading: false,
  pending: false,
  error: null
}

/**
 * Explorer state for "Duplicate <Feature>…": the base as the planner
 * inspects it, then one copy request through the same planner. Which files
 * offer it comes from file definitions' `duplicate`.
 */
export function useExplorerFeatureDuplicate(options: {
  currentProject(): OpenedProject | null
  /** The classified file type of a project path. */
  fileType(path: string): string | null
  planner: Pick<FeaturePlanner, 'inspect'>
  /** Copy beside the original; null when nothing was written (the caller reported why). */
  duplicate(kind: string, path: string, input: FeatureDuplicate): Promise<unknown>
}): SidebarFeatureDuplicate {
  const [state, setState] = createSignal(closed)
  let project: OpenedProject | null = null
  let request = 0
  const current = (serial: number) =>
    serial === request && project !== null && options.currentProject() === project
  const close = () => {
    request++
    project = null
    setState(closed)
  }
  return {
    labelOf(path) {
      return fileTypeDuplicateLabel(options.fileType(path))
    },
    snapshot() {
      const value = state()
      return project && options.currentProject() === project ? value : closed
    },
    async open(path) {
      const serial = ++request
      project = options.currentProject()
      const kind = options.fileType(path)
      const label = fileTypeDuplicateLabel(kind)
      if (!project || !label || !kind) return
      setState({ ...closed, path, label, loading: true })
      try {
        const inspection = await options.planner.inspect({ kind, source: 'project', path })
        if (!current(serial)) return
        setState({
          ...closed,
          path,
          label,
          baseIdentifier: inspection.base.identifier,
          suggested: inspection.suggested,
          named: inspection.named
        })
      } catch (cause) {
        if (current(serial))
          setState({
            ...closed,
            path,
            label,
            error: cause instanceof Error ? cause.message : String(cause)
          })
      }
    },
    close,
    async confirm(input) {
      const serial = request
      const path = state().path
      const kind = path ? options.fileType(path) : null
      if (!path || !kind || state().pending || !current(serial)) return
      setState({ ...state(), pending: true, error: null })
      try {
        if (await options.duplicate(kind, path, input)) {
          if (current(serial)) close()
          return
        }
        if (current(serial)) setState({ ...state(), pending: false })
      } catch (cause) {
        if (current(serial))
          setState({
            ...state(),
            pending: false,
            error: cause instanceof Error ? cause.message : String(cause)
          })
      }
    }
  }
}
