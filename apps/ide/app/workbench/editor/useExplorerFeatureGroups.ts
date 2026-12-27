import { createSignal, onCleanup } from '@solidjs/signals'
import type { OpenedProject } from '@salpland/ide-runtime/protocol'
import type { IdeDocuments } from '~/composables/useIdeDocuments'
import type { SidebarFeatureGroups } from '~/shared/sidebarHost'
import type { FeatureGroupView } from '~/shared/featureGroups'
import { captureProjectOperation } from '~/utils/projectOperation'
import { sameDocumentPath } from './documentIdentity'
import type { FeatureTabProject } from './featureTabProject'
import { openSavedTabView } from './savedTabViews'

/** Explorer admission uses the same lazy graph, resource owners and view reconstruction as tab navigation. */
export function useExplorerFeatureGroups(options: {
  project: FeatureTabProject
  documents: IdeDocuments
  currentProject(): OpenedProject | null
  showEditor(): void
  reportError?(message: string, retry: () => void): void
  reportMissing?(paths: readonly string[]): void
}): SidebarFeatureGroups {
  const { project, documents } = options
  const empty = () =>
    ({ path: null, loading: false, choices: [], error: null }) satisfies ReturnType<
      SidebarFeatureGroups['snapshot']
    >
  let acceptedState: ReturnType<SidebarFeatureGroups['snapshot']> = empty()
  const [state, publish] = createSignal(acceptedState)
  const update = (next: typeof acceptedState) => {
    acceptedState = next
    publish(next)
  }
  let request = 0
  let admission: {
    current(): boolean
    paneId: string
    path: string
    featureKey?: string
    features: FeatureGroupView[]
  } | null = null
  let disposed = false
  let finishPresentation: (() => void) | null = null
  function close() {
    request++
    admission = null
    finishPresentation?.()
    finishPresentation = null
    update(empty())
  }
  const snapshot = () => {
    state()
    return !disposed && admission?.current() ? acceptedState : empty()
  }
  function fail(message: string) {
    const accepted = admission
    if (!accepted?.current()) return
    if (accepted.featureKey) {
      const { path, featureKey } = accepted
      close()
      options.reportError?.(message, () => {
        void open(path, featureKey)
      })
    } else {
      update({ ...acceptedState, path: accepted.path, loading: false, error: message })
    }
  }
  async function choose(key: string) {
    const accepted = admission
    const feature = accepted?.features.find(feature => feature.key === key)
    if (!accepted?.current() || !feature || acceptedState.loading) return
    update({ ...acceptedState, loading: true, error: null })
    const operation = captureProjectOperation(options.currentProject, documents, accepted.current)
    if (!operation) return
    let anchorId: string | null =
      documents.tabGroups.list(accepted.paneId).find(group => group.featureKey === key)
        ?.tabIds[0] ?? null
    let anchor: ReturnType<typeof documents.groupStore.getTab> | undefined
    const current = () =>
      accepted.current() &&
      (!anchor ||
        (documents.groupStore.getTab(anchor.id) === anchor &&
          documents.groupStore.getGroup(accepted.paneId)?.tabIds.includes(anchor.id) === true &&
          documents.tabGroups.groupKey(anchor.id) === key))
    const represents = (id: string, path: string) => {
      const tab = documents.groupStore.getTab(id)
      return (
        !!tab &&
        documents.tabHost.representedPaths(tab).some(source => sameDocumentPath(source, path))
      )
    }
    const reveal = documents.groupStore.deferNewTabPresentation(accepted.paneId, current)
    finishPresentation = reveal
    const missingPaths = new Set<string>()
    type Availability = { exists: boolean; cause?: never } | { cause: unknown; exists?: never }
    const availability = new Map<string, Promise<Availability>>()
    const lookahead = 8
    const lanes: Promise<unknown>[] = Array.from({ length: lookahead }, () => Promise.resolve())
    let nextLane = 0
    const checkAvailability = (path: string) => {
      let check = availability.get(path)
      if (!check) {
        // Catch immediately: a later prefetched failure must remain observed even
        // if navigation retires the group before this member is consumed.
        const lane = nextLane++ % lookahead
        check = lanes[lane]!.then(() =>
          current() ? operation.run(() => operation.project.fs.exists(path)) : false
        ).then(
          exists => ({ exists }),
          cause => ({ cause })
        )
        lanes[lane] = check
        availability.set(path, check)
      }
      return check
    }
    const available = async (path: string) => {
      const result = await checkAvailability(path)
      if (!current()) return false
      if ('cause' in result) throw result.cause
      const exists = result.exists
      project.recordMissing(path, !exists)
      if (!exists) missingPaths.add(path)
      return exists
    }
    try {
      if (!anchorId) {
        // Search results may include a seed supplied by a saved build that is
        // absent from the authored project. Anchor on an available member.
        let anchorPath: string | undefined
        for (const path of new Set([accepted.path, ...feature.paths])) {
          if (await available(path)) {
            anchorPath = path
            break
          }
        }
        if (!anchorPath) throw new Error('No feature files are available in this project.')
        anchorId = await operation.run(() =>
          project.openFile(anchorPath!, accepted.paneId, current, feature.paths, {
            activate: false
          })
        )
        if (!anchorId) throw new Error(`Could not open ${anchorPath}.`)
        const source = documents.groupStore.getTab(anchorId)
        const pane = documents.groupStore.getGroup(accepted.paneId)
        if (!source || !pane) return
        // Existing membership and foreign panes keep their own view lifecycles.
        if (documents.tabGroups.groupForTab(anchorId) || !pane.tabIds.includes(anchorId)) {
          const descriptor = await operation.run(() =>
            documents.tabHost.serializeTabMetadata(source)
          )
          anchorId = await operation.run(() =>
            openSavedTabView(
              {
                documents,
                project: operation.project,
                isCurrent: current,
                targetPaneId: accepted.paneId,
                targetTabGroupId: null,
                activate: false
              },
              { memberPath: anchorPath, descriptor }
            )
          )
          if (!anchorId) throw new Error(`Could not create a group view for ${anchorPath}.`)
        }
        documents.tabGroups.selectGroup(anchorId, key, feature.label)
      }
      anchor = documents.groupStore.getTab(anchorId)
      if (!anchor || !current()) return
      documents.pinTab(anchorId)
      const paths = feature.paths.filter(
        path => !documents.tabGroups.memberTabIds(anchorId!).some(id => represents(id, path))
      )
      // Overlap filesystem round trips with the ordered editor admissions. Never
      // open editors concurrently: contributors may reconstruct the same view.
      for (const path of paths.slice(0, lookahead)) void checkAvailability(path)
      for (const [index, path] of paths.entries()) {
        if (!current()) return
        if (index + lookahead < paths.length) void checkAvailability(paths[index + lookahead]!)
        if (documents.tabGroups.memberTabIds(anchorId).some(id => represents(id, path))) continue
        if (!(await available(path))) continue
        if (!current()) return
        const added = await documents.tabGroups.switchMember(
          anchorId,
          stillCurrent =>
            project.openFile(path, accepted.paneId, stillCurrent, feature.paths, {
              anchorTabId: anchorId!,
              activate: false
            }),
          current,
          path,
          { activate: false }
        )
        if (!current()) return
        if (!added)
          throw new Error(
            `Could not open ${path}. Already opened files are kept; try again to finish the group.`
          )
      }
      if (!current()) return
      const group = documents.tabGroups.groupForTab(anchorId)
      if (group && !group.expanded) documents.tabGroups.toggleExpanded(group.id)
      const selected =
        documents.tabGroups.memberTabIds(anchorId).find(id => represents(id, accepted.path)) ??
        anchorId
      options.showEditor()
      documents.setActiveTab(accepted.paneId, selected)
      close()
      if (missingPaths.size) options.reportMissing?.([...missingPaths])
    } catch (cause) {
      if (current()) fail(cause instanceof Error ? cause.message : String(cause))
    } finally {
      reveal()
      if (finishPresentation === reveal) finishPresentation = null
      if (!current() && admission === accepted) close()
    }
  }
  async function open(path: string, featureKey?: string) {
    close()
    const serial = request
    const capturedIndex = project.captureRequest?.()
    const owner = capturedIndex?.owner ?? project.owner(),
      revision = capturedIndex?.revision ?? project.revision()
    const indexCurrent = () =>
      capturedIndex
        ? capturedIndex.isCurrent()
        : project.owner() === owner && project.revision() === revision
    const paneId = documents.groupStore.getFocusedGroupId(),
      pane = documents.groupStore.getGroup(paneId)
    const navigationCurrent = project.beginNavigation?.() ?? (() => true)
    const operation = captureProjectOperation(
      options.currentProject,
      documents,
      () =>
        !disposed &&
        serial === request &&
        indexCurrent() &&
        navigationCurrent() &&
        documents.groupStore.getGroup(paneId) === pane
    )
    if (!pane || !operation) return
    admission = { current: operation.isCurrent, paneId, path, featureKey, features: [] }
    update({ path: null, loading: true, choices: [], error: null })
    if (!owner || (project.captureRequest ? !capturedIndex : !project.ready())) {
      fail(
        project.indexError() ?? 'Project analysis is not ready. Try again once indexing finishes.'
      )
      return
    }
    try {
      await operation.run(() => project.refresh())
      const reply = project.snapshot()
      if (reply.error) throw new Error(reply.error)
      const features = featureKey
        ? reply.groups.filter(feature => feature.key === featureKey)
        : reply.groups.filter(feature =>
            feature.paths.some(member => sameDocumentPath(member, path))
          )
      admission.features = features
      update({
        path: featureKey || features.length === 1 ? null : path,
        loading: false,
        choices: features.map(feature => ({
          key: feature.key,
          label: feature.label,
          seedPath: feature.seedPath ?? '',
          count: feature.paths.length
        })),
        error: features.length
          ? null
          : 'No connected feature found for this file. Build the project to include generated imports, then try again.'
      })
      if (featureKey) {
        if (features.some(feature => feature.key === featureKey)) await choose(featureKey)
        else
          fail('This feature is no longer available. Search again after project analysis finishes.')
      } else if (features.length === 1) await choose(features[0]!.key)
    } catch (cause) {
      if (operation.isCurrent()) fail(cause instanceof Error ? cause.message : String(cause))
    }
  }
  async function seedMembers(paths: readonly string[]) {
    const capturedIndex = project.captureRequest?.()
    const owner = project.owner()
    const revision = project.revision()
    if (project.captureRequest ? !capturedIndex : !owner || !project.ready()) {
      throw new Error(project.indexError() ?? 'Project analysis is not ready.')
    }
    await project.refresh()
    if (
      disposed ||
      (capturedIndex
        ? !capturedIndex.isCurrent()
        : project.owner() !== owner || project.revision() !== revision)
    ) {
      throw new Error('Project analysis changed. Reopen Delete to check connected files.')
    }
    const reply = project.snapshot()
    if (reply.error) throw new Error(reply.error)
    const seeds = new Set(paths)
    return reply.groups.flatMap(feature =>
      feature.seedPath && seeds.has(feature.seedPath) ? feature.paths : []
    )
  }
  onCleanup(() => {
    disposed = true
    close()
  })
  return { snapshot, open, choose, close, seedMembers }
}
