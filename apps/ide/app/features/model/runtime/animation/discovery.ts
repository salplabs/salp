import { onCleanup } from '@solidjs/signals'
import { parseAnimationDocument } from '@salplabs/editor-model'
import { whenSettled } from '~/shared/settled'
import { sameDocumentPath } from '~/workbench/editor/documentIdentity'
import { readAnimationEditorData } from '../../animationEditorData'
import type { ModelAnimationBindingOptions } from '../../modelAnimationBindingTypes'
import { modelPreviewSeedKindForPath } from '../../modelKinds'
import {
  resolveConnectedAnimationPaths,
  resolveConnectedAnimationPathsWithRetry
} from '../../modelResourceSources'
import type { AnimationClock } from './clock'
import type { KeySelection } from './keySelection'
import type { OnionSkin } from './onionSkin'
import type { AnimationRequests } from './requests'
import type { AnimationTransport } from './useAnimationTransport'
import type { ViewerClips } from './viewerClips'

/** Finds the animation files of the model, and opens one of them. */
export function createAnimationDiscovery(
  options: Pick<
    ModelAnimationBindingOptions,
    | 'props'
    | 'sidePanel'
    | 'animationDocument'
    | 'setAnimationDocument'
    | 'activeAnimationPath'
    | 'connectedAnimationPaths'
    | 'selectedAnimation'
    | 'setSelectedAnimation'
    | 'setAnimateStatus'
    | 'emitState'
    | 'setConnectedAnimationPaths'
    | 'readAnimationSource'
    | 'modelResource'
    | 'bindAnimationSource'
    | 'document'
  >,
  {
    requests,
    clock,
    keys,
    onion,
    transport,
    viewerClips
  }: {
    requests: AnimationRequests
    clock: AnimationClock
    keys: KeySelection
    onion: OnionSkin
    transport: AnimationTransport
    viewerClips: ViewerClips
  }
) {
  const {
    props,
    sidePanel,
    animationDocument,
    setAnimationDocument,
    activeAnimationPath,
    connectedAnimationPaths,
    selectedAnimation,
    setSelectedAnimation,
    setAnimateStatus,
    emitState
  } = options
  /** Counts the files that were asked for. An answer counts only for the newest. */
  let request = 0
  let reloadTimer: ReturnType<typeof setTimeout> | undefined

  async function findPaths(
    find: (source: ReturnType<typeof requests.captureSource>) => Promise<string[]>,
    isCurrent: () => boolean = () => true
  ) {
    const source = requests.captureSource()
    const current = request
    const paths = await find(source)
    if (source.isCurrent() && current === request && isCurrent())
      options.setConnectedAnimationPaths(paths)
    return paths
  }

  function clearDocument() {
    setAnimationDocument(null)
    setSelectedAnimation(null)
  }

  async function load({
    force,
    play,
    bindViewer = true,
    paths: knownPaths
  }: {
    /** Look up the files of the model again. The open one stays as it is. */
    force?: boolean
    play?: boolean
    /** Parse and own the animation data without depending on preview UI state. */
    bindViewer?: boolean
    paths?: readonly string[]
  }) {
    const { context } = props
    if (!context) return
    const current = ++request
    const source = requests.captureSource()
    const pathBefore = activeAnimationPath()
    let expectedPath = pathBefore
    const ownsRequest = () => current === request && source.isCurrent()
    const operation = requests.begin(
      'load',
      source,
      () => ownsRequest() && activeAnimationPath() === expectedPath
    )
    const { isCurrent } = operation
    return requests.run(operation, async () => {
      setAnimateStatus(null)
      const paths =
        knownPaths ??
        (await findPaths(
          force || connectedAnimationPaths().length === 0
            ? resolveConnectedAnimationPathsWithRetry
            : resolveConnectedAnimationPaths,
          isCurrent
        ))
      if (!isCurrent()) return

      // Prefer the user's file selection; fall back to the tab seed path.
      const preferred = pathBefore ?? props.animationPath
      const path =
        preferred && (!paths.length || paths.some(other => sameDocumentPath(other, preferred)))
          ? preferred
          : paths[0]
      if (!path) {
        clearDocument()
        emitState()
        return
      }

      const pathChanged = !sameDocumentPath(pathBefore, path)
      expectedPath = path
      const openText = await options.readAnimationSource(path, ownsRequest)
      if (!isCurrent()) return
      // The signal is behind the text that was just read when an edit came right before.
      const state = options.modelResource()?.snapshot().value
      const openTextChanged =
        openText !== null &&
        (openText !== state?.animationSourceSnapshot ||
          !sameDocumentPath(state?.animationPath, path))

      // Coming back to a document that is in memory keeps its edits and its undo history.
      const document = animationDocument()
      const selected = selectedAnimation()
      if (document && !pathChanged && !openTextChanged) {
        const ids = Object.keys(document.animations)
        if (!selected || !ids.includes(selected)) setSelectedAnimation(ids[0] ?? null)
        if (bindViewer) await viewerClips.reload({ play })
        keys.setPosedBoneNames([])
        emitState()
        return
      }

      try {
        const text =
          openText ||
          (context.assetStore
            ? await context.assetStore.readAssetText(path)
            : await context.readText(path))
        if (!isCurrent()) return
        const native = await parseAnimationDocument(text, context.parseJsonc)
        if (!isCurrent()) return
        const parsed = await readAnimationEditorData(native, path, other => context.readText(other))
        if (!isCurrent()) return
        const isBound = await options.bindAnimationSource(parsed, path, text, document)
        if (!isCurrent()) return
        if (!isBound) {
          // An edit came while the file was read, so what is shown is newer.
          if (bindViewer) await viewerClips.reload({ play })
          emitState()
          return
        }
        const ids = Object.keys(parsed.animations)
        setSelectedAnimation(selected && ids.includes(selected) ? selected : (ids[0] ?? null))
        clock.setAnimateTime(0)
        keys.setTime(null)
        keys.setPosedBoneNames([])
        // Fresh source: don't carry playing toggles from a previous file.
        if (pathChanged) {
          clock.setPlayingAnimationIds([])
          clock.setPausedAnimationIds([])
        }
        if (!ids.length) setAnimateStatus(`No clips found in ${path.split('/').pop()}.`)
        if (bindViewer) await viewerClips.reload({ play })
      } catch (cause) {
        if (!isCurrent()) return
        setAnimateStatus(cause instanceof Error ? cause.message : String(cause))
        // An edit that came while the file was read is newer than its text.
        if (animationDocument() === document) clearDocument()
      }
      emitState()
    })
  }

  /** Opens the animations of the model before the timeline shows. */
  async function preload(acceptedPaths?: readonly string[]) {
    const operation = requests.begin('preload', requests.captureSource())
    return requests.run(operation, async () => {
      if (!props.context || !options.document() || animationDocument()) return
      let paths = acceptedPaths ?? connectedAnimationPaths()
      if (!paths.length && props.animationPath) paths = [props.animationPath]
      if (!paths.length) {
        const seedKind = modelPreviewSeedKindForPath(props.path)
        if (seedKind && seedKind !== 'geometry')
          paths = await findPaths(resolveConnectedAnimationPathsWithRetry, operation.isCurrent)
      }
      if (!operation.isCurrent() || !paths.length) return
      if (animationDocument() || sidePanel() === 'animate') return
      await load({ bindViewer: false, paths: [...paths] })
    })
  }

  async function selectFile(path: string) {
    if (!path || sameDocumentPath(path, activeAnimationPath())) return
    const current = ++request
    const source = requests.captureSource()
    const isCurrent = () => current === request && source.isCurrent()
    await options.readAnimationSource(path, isCurrent)
    if (!isCurrent()) return
    setAnimationDocument(null)
    setSelectedAnimation(null)
    clock.setPlayingAnimationIds([])
    clock.setPausedAnimationIds([])
    transport.stopAnimateTransport()
    emitState()
    await whenSettled()
    await load({ force: true })
  }

  /** A new model in the viewer has no clips, so they are loaded again. */
  function onPreviewModelReady() {
    if (sidePanel() !== 'animate') return
    clearTimeout(reloadTimer)
    reloadTimer = setTimeout(() => {
      if (sidePanel() !== 'animate') return
      // The first time, the viewer is often ready before the document.
      const reloaded = animationDocument()
        ? viewerClips.reload({ play: transport.animatePlaying() })
        : load({ force: true })
      void reloaded.then(onion.refresh)
    }, 60)
  }
  onCleanup(() => clearTimeout(reloadTimer))

  return {
    load,
    preload,
    selectFile,
    /** Looks up the files of the model again. */
    findAgain: () => findPaths(source => resolveConnectedAnimationPaths(source, { force: true })),
    onPreviewModelReady,
    /** Ignores the answers to everything asked so far. */
    invalidate() {
      requests.invalidate()
      request += 1
    }
  }
}
export type AnimationDiscovery = ReturnType<typeof createAnimationDiscovery>
