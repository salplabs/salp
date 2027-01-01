import { createMemo, createSignal } from '@solidjs/signals'
import {
  cloneAnimationDocument,
  inferredAnimationLength,
  keyframeTimesFromClip,
  parseAnimationDocument,
  type AnimationClip,
  type AnimationDocument
} from '@salplabs/editor-model'
import { jsonEquals } from '@salplabs/json-source/jsonEquals'
import { isMolangExpressionObject } from '@salplabs/molang/json'
import { sameDocumentPath } from '~/workbench/editor/documentIdentity'
import type {
  AnimationClipOptionsDraft,
  ModelAnimationBindingOptions
} from '../../modelAnimationBindingTypes'
import type { EditedAnimation } from './animationDocument'
import type { AnimationClock } from './clock'
import type { AnimationDiscovery } from './discovery'
import type { AnimationEvents } from './events'
import type { KeySelection } from './keySelection'
import type { OnionSkin } from './onionSkin'
import type { AnimationTransport } from './useAnimationTransport'
import type { TimelineViewer } from './viewer'
import type { ViewerClips } from './viewerClips'

const clipLength = (clip: AnimationClip) => clip.animation_length ?? inferredAnimationLength(clip)

function uniqueClipId(base: string, document: AnimationDocument) {
  let id = base
  for (let suffix = 2; document.animations[id]; suffix++) id = `${base}_${suffix}`
  return id
}

/** Keeps what the file has for a clip under another name, including what the editor can't read. */
function copyRawValue(document: AnimationDocument, from: string, to: string): AnimationDocument {
  const raw = document.rawAnimationValues
  if (!raw || !Object.hasOwn(raw, from)) return document
  return { ...document, rawAnimationValues: { ...raw, [to]: raw[from] } }
}

function withoutClip(document: AnimationDocument, id: string): AnimationDocument {
  const animations = { ...document.animations }
  Reflect.deleteProperty(animations, id)
  if (!document.rawAnimationValues || !Object.hasOwn(document.rawAnimationValues, id))
    return { ...document, animations }
  const rawAnimationValues = { ...document.rawAnimationValues }
  Reflect.deleteProperty(rawAnimationValues, id)
  return { ...document, animations, rawAnimationValues }
}

/** The clip with the options of the dialog. What the user didn't change keeps its form. */
function withOptions(clip: AnimationClip, draft: AnimationClipOptionsDraft): AnimationClip {
  const next = { ...clip }
  if (draft.loop === 'loop') next.loop = true
  else if (draft.loop === 'hold') next.loop = 'hold_on_last_frame'
  else if (clip.loop !== false) delete next.loop

  if (Math.abs(clipLength(clip) - draft.length) > 1e-6) {
    if (draft.length > 0) next.animation_length = draft.length
    else delete next.animation_length
  }

  for (const field of ['anim_time_update', 'start_delay', 'loop_delay'] as const) {
    const text = draft[field].trim()
    const before = clip[field]
    if (!text) Reflect.deleteProperty(next, field)
    else next[field] = isMolangExpressionObject(before) ? { ...before, expression: text } : text
  }

  const weight = draft.blend_weight.trim()
  const weightBefore = clip.blend_weight
  if (!weight) delete next.blend_weight
  else if (isMolangExpressionObject(weightBefore))
    next.blend_weight = { ...weightBefore, expression: weight }
  else
    next.blend_weight =
      typeof weightBefore === 'number' && Number.isFinite(Number(weight)) ? Number(weight) : weight

  if (draft.override_previous_animation) next.override_previous_animation = true
  else if (clip.override_previous_animation !== false) delete next.override_previous_animation
  return next
}

/** Selects, plays, adds, renames and removes the clips of the open file. */
export function createAnimationClips(
  options: Pick<
    ModelAnimationBindingOptions,
    | 'props'
    | 'animationDocument'
    | 'selectedAnimation'
    | 'setSelectedAnimation'
    | 'setAnimateStatus'
    | 'emitState'
    | 'activeAnimationPath'
  >,
  {
    viewer,
    clock,
    keys,
    onion,
    transport,
    viewerClips,
    discovery,
    animation,
    events
  }: {
    viewer: TimelineViewer
    clock: AnimationClock
    keys: KeySelection
    onion: OnionSkin
    transport: AnimationTransport
    viewerClips: ViewerClips
    discovery: AnimationDiscovery
    animation: EditedAnimation
    events: AnimationEvents
  }
) {
  const {
    props,
    animationDocument,
    selectedAnimation,
    setSelectedAnimation,
    setAnimateStatus,
    emitState
  } = options
  const ids = createMemo(
    () => {
      const document = animationDocument()
      return document ? Object.keys(document.animations) : []
    },
    {
      equals: (previous, next) =>
        previous.length === next.length && previous.every((id, i) => id === next[i])
    }
  )
  const [importPath, setImportPath] = createSignal<string | null>(null)
  const [optionsOpen, setOptionsOpen] = createSignal(false)
  const [optionsTarget, setOptionsTarget] = createSignal<string | null>(null)
  const optionsClip = createMemo(() => {
    const id = optionsTarget()
    return (id && animationDocument()?.animations[id]) || null
  })
  const optionsMinimumLength = createMemo(() => {
    const clip = optionsClip()
    return clip ? Math.max(0, keyframeTimesFromClip(clip).at(-1) ?? 0) : 0
  })

  /** Writes the document with another set of clips, and selects one of them. */
  function applyClips(next: AnimationDocument, selected: string | null) {
    animation.apply(next)
    setSelectedAnimation(selected)
    emitState()
  }

  function selectClip(id: string) {
    setSelectedAnimation(id)
    keys.setTime(null)
    keys.setChannel('rotation')
    keys.setSide('post')
    keys.setFormat('simple')
    keys.setMarker(null)
    keys.setFormatWarning(null)
    keys.setPosedBoneNames([])
    events.clear()
    const clip = animationDocument()?.animations[id]
    const length = clip ? clipLength(clip) : 0
    if (length > 0) clock.setAnimateLength(length)
    const current = viewer.current()
    current?.selectAnimation?.(id)
    const state = current?.getAnimationState?.()
    if (state) {
      const duration = state.length > 0 ? state.length : clock.duration()
      let time = Math.max(0, state.time)
      if (duration > 0) time = clip?.loop === true ? time % duration : Math.min(time, duration)
      clock.setAnimateTime(time)
      if (transport.animatePlaying()) transport.startAnimateTransport()
    } else if (id) current?.seekAnimation?.(id, clock.animateTime())
    onion.refresh()
    emitState()
  }

  function openOptions(id: string) {
    if (!animationDocument()?.animations[id]) return
    if (selectedAnimation() !== id) selectClip(id)
    setOptionsTarget(id)
    setOptionsOpen(true)
  }

  function applyOptions(draft: AnimationClipOptionsDraft) {
    const document = animationDocument()
    const clip = document?.animations[draft.id]
    const id = draft.identifier.trim()
    if (!document || !clip || !/^[A-Za-z0-9_.:-]+$/.test(id)) return
    const isRenamed = id !== draft.id
    if (isRenamed && document.animations[id]) return
    if (draft.length + 1e-6 < (keyframeTimesFromClip(clip).at(-1) ?? 0)) return
    const nextClip = withOptions(clip, draft)
    if (!isRenamed && jsonEquals(nextClip, clip)) return
    const base = isRenamed ? withoutClip(copyRawValue(document, draft.id, id), draft.id) : document
    if (isRenamed) viewer.current()?.renameAnimation?.(draft.id, id)
    applyClips({ ...base, animations: { ...base.animations, [id]: nextClip } }, id)
    setOptionsTarget(id)
    clock.setAnimateLength(inferredAnimationLength(nextClip))
  }

  /** Add an empty clip, its id from `base` (numbered when taken), select it and return its id. */
  function create(base = 'animation.model.new', { loop }: { loop?: boolean } = {}): string | null {
    const document = animationDocument()
    if (!document) return null
    const id = uniqueClipId(base, document)
    const clip: AnimationClip = { ...(loop ? { loop } : {}), animation_length: 1, bones: {} }
    applyClips({ ...document, animations: { ...document.animations, [id]: clip } }, id)
    clock.setAnimateLength(1)
    keys.setTime(null)
    return id
  }

  /** Copy the selected clip; returns the copy's id. */
  function duplicate(): string | null {
    const document = animationDocument()
    const selected = animation.selected()
    if (!document || !selected) return null
    const id = uniqueClipId(`${selected.id}_copy`, document)
    const { copy } = cloneAnimationDocument({
      formatVersion: document.formatVersion,
      animations: { copy: selected.clip },
      extras: {}
    }).animations
    const animations = { ...document.animations, [id]: copy! }
    applyClips({ ...copyRawValue(document, selected.id, id), animations }, id)
    return id
  }

  function remove() {
    const document = animationDocument()
    const selected = animation.selected()
    if (!document || !selected) return
    const { id } = selected
    const playing = clock.playingAnimationIds()
    if (playing.includes(id)) transport.stopViewerAnimation(viewer.current(), id)
    const next = withoutClip(document, id)
    const [nextId = null] = Object.keys(next.animations)
    applyClips(next, nextId)
    clock.setPlayingAnimationIds(playing.filter(other => other !== id))
    clock.setPausedAnimationIds(clock.pausedAnimationIds().filter(other => other !== id))
    clock.setAnimateLength(nextId ? inferredAnimationLength(next.animations[nextId]!) : 0)
    keys.setTime(null)
  }

  /** Import all clips from another linked Bedrock animation file into the active file. */
  async function importFile() {
    const { context } = props
    const activePath = options.activeAnimationPath()
    if (!context || !activePath) return
    const result = await animation.edits.importClips(async () => {
      const paths = (await discovery.findAgain()).filter(
        path => !sameDocumentPath(path, activePath)
      )
      const chosen = importPath()
      const path =
        chosen && paths.some(other => sameDocumentPath(other, chosen)) ? chosen : paths[0]
      if (!path) return null
      const source = context.assetStore
        ? await context.assetStore.readAssetText(path)
        : await context.readText(path)
      return { path, document: await parseAnimationDocument(source, context.parseJsonc) }
    })
    if (result.status === 'stale') return
    if (result.status === 'changed') {
      setSelectedAnimation(result.selectedAnimation)
      setImportPath(result.path)
    }
    setAnimateStatus(result.message)
    emitState()
  }

  function setPlaybackSpeed(raw: string | number) {
    const speed = Number(raw)
    if (!Number.isFinite(speed) || speed <= 0) return
    clock.setPlaybackSpeed(speed)
    viewer.current()?.setAnimationPlaybackSpeed?.(speed)
    emitState()
  }

  /** Plays or pauses a clip, and selects it so that the timeline follows it. */
  async function togglePlaying(id: string) {
    setSelectedAnimation(id)
    if (transport.isClipPaused(id)) return transport.resumeAnimation(id)
    if (transport.isClipMarkedPlaying(id)) return transport.pauseAnimation(id)

    keys.setTime(null)
    keys.setPosedBoneNames([])
    const clip = animationDocument()?.animations[id]
    const length = clip ? clipLength(clip) : 0
    if (length > 0) clock.setAnimateLength(length)
    const playing = clock.playingAnimationIds().filter(other => other !== id)
    const paused = clock.pausedAnimationIds().filter(other => other !== id)
    clock.setPlayingAnimationIds([...playing, id])
    clock.setPausedAnimationIds(paused)

    let current = await viewer.whenReady(1500)
    if (!current?.playAnimation || !current.listAnimationIds?.()?.includes(id)) {
      await viewerClips.reload({ play: true })
      current = await viewer.whenReady(1500)
    }
    current?.selectAnimation?.(id)
    // Restart from 0 when the playhead is at/past the end (once/hold finished, or
    // loop scrubber stuck at the boundary).
    const duration = clock.duration()
    let time = clock.animateTime()
    if (duration > 0 && time >= duration - 1e-4) {
      time = 0
      clock.setAnimateTime(time)
    }
    current?.seekAnimation?.(id, time)
    if (current?.playAnimation?.(id, { exclusive: false }) === false) {
      setAnimateStatus(`Animation "${id}" is not available on the current model.`)
      clock.setPlayingAnimationIds(playing)
      clock.setPausedAnimationIds(paused)
      emitState()
      return
    }
    transport.startAnimateTransport()
    onion.refresh()
    emitState()
  }

  return {
    ids,
    importPath,
    setImportPath,
    importFile,
    optionsOpen,
    setOptionsOpen,
    optionsTarget,
    optionsClip,
    optionsMinimumLength,
    openOptions,
    applyOptions,
    selectClip,
    create,
    duplicate,
    remove,
    setPlaybackSpeed,
    togglePlaying,
    /** Plays or pauses the selected clip, as its button in the list does. */
    async toggleSelected() {
      const selected = selectedAnimation()
      if (selected && animationDocument()) await togglePlaying(selected)
    }
  }
}
export type AnimationClips = ReturnType<typeof createAnimationClips>
