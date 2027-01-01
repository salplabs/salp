import { cloneJson } from '@salplabs/json-source'
import type { Accessor, Setter } from '@solidjs/signals'
import {
  animationChannelLanes,
  FACE_NAMES,
  followCubeSize,
  previewToModelPositionDelta,
  previewToModelRotationDelta,
  promoteBoneField,
  promoteCubeField,
  promoteLocatorField,
  setBoneKeyframeTransformChannel,
  snapMovedModelValue,
  type AnimationDocument,
  type AnimationTransformChannel,
  type EditableBone,
  type EditableCube,
  type FaceName,
  type ModelElementRef,
  type Vec3
} from '@salplabs/editor-model'
import type { GeometryChange } from '@salplabs/model-viewer/editor'
import type { AnimationMarker } from './animation/keySelection'
import { uniqueBone, type ModelSidePanel, type SelectedCube } from './useModelSelectionState'
import { cubeCenter } from './useModelElementCommands'

export type ViewportSelection = {
  bone: string
  cube: number | null
  locator?: string | null
  face?: string | null
} | null

export type ViewportTransformPayload = {
  selection: { bone: string; cube: number | null; locator?: string | null }
  mode: 'move' | 'rotate' | 'scale'
  position: [number, number, number]
  rotation: [number, number, number]
  scale: [number, number, number]
  /** A face handle's drag: the cube grows (or shrinks) on that side only, by `amount` pixels. */
  resize?: { axis: 0 | 1 | 2; side: 1 | -1; amount: number }
}

export type UseModelViewportEditsOptions = {
  sidePanel: Accessor<ModelSidePanel>
  tool: Accessor<'select' | 'move' | 'rotate' | 'scale' | 'pivot'>
  writeTool: Setter<'select' | 'move' | 'rotate' | 'scale' | 'pivot'>
  snap: Accessor<boolean>
  /** Translation snap increment (model pixels). */
  snapStep: Accessor<number>
  bones: Accessor<EditableBone[]>
  setSelectedBoneName: Setter<string | null>
  selectedBoneGroup: Accessor<string[]>
  setSelectedCubeIndex: Setter<number | null>
  /** Every selected cube, primary first. */
  selectedCubes: Accessor<SelectedCube[]>
  setSelectedLocatorName: Setter<string | null>
  setSelectedFace: Setter<FaceName>
  /** Animate-mode state (all optional — absent outside ModelEditPanel). */
  animate?: {
    playing: Accessor<boolean>
    playingAnimationIds: Accessor<string[]>
    setPlayingAnimationIds: Setter<string[]>
    selectedAnimation: Accessor<string | null>
    animationDocument: Accessor<AnimationDocument | null>
    animateTime: Accessor<number>
    setAnimateTime: Setter<number>
    selectedKeyframeTime: Accessor<number | null>
    setSelectedKeyframeTime: (time: number | null) => void
    setSelectedKeyframeChannel: (channel: AnimationTransformChannel) => void
    setSelectedAnimationMarker: (marker: AnimationMarker | null) => void
    posedBoneNames: Accessor<string[]>
    setPosedBoneNames: Setter<string[]>
    setAnimateStatus: Setter<string | null>
    capturePoses: (onlyBones?: string[] | null) => Record<
      string,
      {
        position: [number, number, number]
        rotation: [number, number, number]
        scale: [number, number, number]
      }
    > | null
    applyDocument: (next: AnimationDocument) => void
    stopViewerClip: (viewer: unknown, id?: string) => unknown
    stopTransport: () => void
    getViewer: () => unknown
    seek: (time: number) => void
  }
  isElementLocked: (bone: string, cube?: number | null, locator?: string | null) => boolean
  selectBone: (bone: EditableBone) => void
  selectCube: (bone: EditableBone, index: number) => void
  selectLocator: (bone: EditableBone, name: string) => void
  /** Shift/Ctrl-click: add or remove an element from the selection. */
  toggleSelection: (ref: ModelElementRef) => void
  clearSelection: () => void
  boneSubtree: (bone: EditableBone) => EditableBone[]
  selectedBoneRoots: () => EditableBone[]
  snapModelValue: (value: number) => number
  /** Whether resizing a cube resizes the face mappings that fitted it. */
  keepUvFitted?: () => boolean
  emitState: () => void
  mutate: (action: () => void, label?: string, patch?: () => GeometryChange | null) => void
  /** Edits between these show live and become one undo step. */
  beginGesture?: (label?: string) => void
  endGesture?: (label?: string) => void
}

/**
 * Viewport-facing editing: click selection and gizmo transform commits for the
 * edit tools plus keyframe writes while the Animate panel owns the viewport.
 */
export function useModelViewportEdits(options: UseModelViewportEditsOptions) {
  /** Give a cube a new size; its fitted face mappings follow when the setting asks. */
  function resize(cube: EditableCube, size: Vec3) {
    const before = cube.size
    cube.size = size
    if (options.keepUvFitted?.() ?? true) followCubeSize(cube, before)
  }
  /** Translation snapping at the configured increment, only on axes that moved. */
  function snapMoved(value: number, movement: number) {
    return snapMovedModelValue(value, options.snap(), movement, options.snapStep())
  }

  function onViewportSelect(selection: ViewportSelection, modifiers: { additive?: boolean } = {}) {
    const sidePanelValue1 = options.sidePanel()
    if (!selection) {
      // Shift/Ctrl-clicking empty space keeps the selection, like Blockbench.
      if (modifiers.additive) return
      options.clearSelection()
      // A missed raycast means the user clicked empty space. Return to the
      // selection tool so the next click cannot transform a stale object.
      if (sidePanelValue1 !== 'animate') {
        options.writeTool('select')
        options.emitState()
      }
      return
    }
    const bone = options.bones().find(entry => entry.name === selection.bone)
    if (!bone) return
    if (modifiers.additive && sidePanelValue1 !== 'animate' && selection.locator == null) {
      options.toggleSelection(
        selection.cube !== null && bone.cubes[selection.cube]
          ? { kind: 'cube', bone: bone.name, index: selection.cube }
          : { kind: 'bone', bone: bone.name }
      )
      if (options.tool() === 'select') options.writeTool('move')
      return
    }
    if (sidePanelValue1 === 'animate') {
      // Stay in Animate; pick the bone for posing (channels are bone-level).
      options.selectBone(bone)
      return
    }
    if (selection.locator != null && bone.locators?.[selection.locator]) {
      options.selectLocator(bone, selection.locator)
      options.writeTool('move')
    } else if (selection.cube !== null && bone.cubes[selection.cube]) {
      options.selectCube(bone, selection.cube)
      if (selection.face && (FACE_NAMES as readonly string[]).includes(selection.face)) {
        options.setSelectedFace(selection.face as FaceName)
      }
      // Selection immediately exposes a tangible transform gizmo; Orbit remains
      // available from the shared action bar whenever camera movement is needed.
      options.writeTool('move')
    } else {
      options.selectBone(bone)
      options.writeTool('move')
    }
  }

  /** An element the active drag touches: where to find it, and how it was when the drag began. */
  type ElementStart = { find: () => object | undefined; saved: object }

  /** The touched elements, restored before each step so snapping stays exact. */
  let liveStart: ElementStart[] | null = null

  /**
   * Save every element `applyViewportTransform` may change for this drag. Elements are found by
   * position: an edit may replace the bone objects while the drag is in progress.
   */
  function captureLiveStart({ selection, mode }: ViewportTransformPayload): ElementStart[] {
    const bones = options.bones()
    const start: ElementStart[] = []
    const captureCube = (bone: number, cube: number) => {
      const saved = bones[bone]?.cubes[cube]
      if (saved)
        start.push({
          find: () => options.bones()[bone]?.cubes[cube],
          saved: cloneJson(saved)
        })
    }
    const captureLocator = (bone: number, name: string) => {
      const saved = bones[bone]?.locators?.[name]
      if (saved)
        start.push({
          find: () => options.bones()[bone]?.locators?.[name],
          saved: cloneJson(saved)
        })
    }

    const primary = bones.findIndex(entry => entry.name === selection.bone)
    if (primary < 0) return start
    if (selection.locator != null) {
      captureLocator(primary, selection.locator)
      return start
    }
    if (selection.cube !== null) {
      captureCube(primary, selection.cube)
      for (const { bone, index } of options.selectedCubes()) {
        const boneIndex = bones.indexOf(bone)
        if (boneIndex !== primary || index !== selection.cube) captureCube(boneIndex, index)
      }
      return start
    }

    const roots = [bones[primary]!]
    if (options.selectedBoneGroup().length > 1) roots.push(...options.selectedBoneRoots())
    // Rotating a bone changes only the bone; moving or scaling it changes its whole subtree.
    const subtree = mode !== 'rotate'
    for (const bone of new Set(subtree ? roots.flatMap(options.boneSubtree) : roots)) {
      const index = bones.indexOf(bone)
      const { cubes, locators, ...own } = bone
      start.push({ find: () => options.bones()[index], saved: cloneJson(own) })
      if (!subtree) continue
      for (const cube of cubes.keys()) captureCube(index, cube)
      for (const name of Object.keys(locators ?? {})) captureLocator(index, name)
    }
    return start
  }

  function restoreLiveStart() {
    for (const { find, saved } of liveStart ?? []) {
      const element = find() as Record<string, unknown> | undefined
      if (!element) continue
      for (const key of Object.keys(element)) {
        // A bone's children are saved as elements of their own.
        if (!(key in saved) && key !== 'cubes' && key !== 'locators') delete element[key]
      }
      Object.assign(element, cloneJson(saved))
    }
  }

  /**
   * A gizmo drag in progress: show it on the model now, without an undo step.
   * Each step starts again from where the drag began and applies the total.
   */
  function onViewportTransformLive(payload: ViewportTransformPayload) {
    if (options.sidePanel() === 'animate' || !options.beginGesture) return
    if (!liveStart) {
      liveStart = captureLiveStart(payload)
      options.beginGesture('Transform')
    } else restoreLiveStart()
    applyViewportTransform(payload)
  }

  function onViewportTransform(payload: ViewportTransformPayload) {
    // A live drag ends: put the model back as it began, so the final edit is one undo step.
    if (liveStart) {
      restoreLiveStart()
      liveStart = null
      options.endGesture?.()
    }
    applyViewportTransform(payload)
  }

  function applyViewportTransform(payload: ViewportTransformPayload) {
    const changed =
      payload.mode === 'move'
        ? payload.position.some(value => Math.abs(value) > 1e-5)
        : payload.mode === 'rotate'
          ? payload.rotation.some(value => Math.abs(value) > 1e-5)
          : payload.resize
            ? Math.abs(payload.resize.amount) > 1e-5
            : payload.scale.some(value => Math.abs(value - 1) > 1e-5)
    if (!changed) return
    const animate = options.animate
    if (options.sidePanel() === 'animate') {
      if (
        !animate ||
        options.isElementLocked(
          payload.selection.bone,
          payload.selection.cube,
          payload.selection.locator ?? null
        )
      )
        return
      const posedBoneNamesValue4 = animate.posedBoneNames()
      const playingAnimationIdsValue3 = animate.playingAnimationIds()
      const selectedAnimationValue2 = animate.selectedAnimation()
      // TransformControls has already moved the bone in the scene. Don't change the geometry,
      // because keyframes store the transform relative to the rest pose.
      if (animate.playing()) {
        const id = selectedAnimationValue2
        const viewer = animate.getViewer()
        const remaining = id
          ? playingAnimationIdsValue3.filter(pid => pid !== id)
          : playingAnimationIdsValue3
        if (id) {
          animate.setPlayingAnimationIds(remaining)
          animate.stopViewerClip(viewer, id)
        }
        if (remaining.length === 0) {
          animate.stopTransport()
        }
      }
      const boneName = payload.selection.bone
      if (!posedBoneNamesValue4.includes(boneName)) {
        animate.setPosedBoneNames([...posedBoneNamesValue4, boneName])
      }
      options.setSelectedBoneName(boneName)
      options.setSelectedCubeIndex(null)
      options.setSelectedLocatorName(null)

      // Gizmo edits always target the selected keyframe or the current playhead.
      const time = animate.selectedKeyframeTime() ?? Math.round(animate.animateTime() * 100) / 100
      const doc = animate.animationDocument()
      const id = selectedAnimationValue2
      if (doc && id) {
        const clip = doc.animations[id]
        const poses = animate.capturePoses([boneName])
        const pose = poses?.[boneName]
        if (clip && pose) {
          const channel =
            payload.mode === 'move' ? 'position' : payload.mode === 'rotate' ? 'rotation' : 'scale'
          const result = setBoneKeyframeTransformChannel(
            clip,
            boneName,
            time,
            channel,
            pose[channel],
            {
              materializeStart: true,
              locked: options.isElementLocked(boneName)
            }
          )
          if (result.blockedReason) {
            animate.setAnimateStatus(result.blockedReason)
          } else if (result.changed) {
            animate.setAnimateTime(time)
            animate.setSelectedKeyframeTime(time)
            animate.setSelectedKeyframeChannel(channel)
            const marker = animationChannelLanes(result.clip)
              .find(lane => lane.channel === channel)
              ?.markers.find(entry => Math.abs(entry.time - time) < 1e-6)
            animate.setSelectedAnimationMarker(
              marker
                ? { channel, time, bones: [...marker.bones] }
                : { channel, time, bones: [boneName] }
            )
            animate.applyDocument({
              ...doc,
              animations: { ...doc.animations, [id]: result.clip }
            })
            animate.seek(time)
          }
        }
      }
      options.emitState()
      return
    }
    const bone = uniqueBone(options.bones(), payload.selection.bone)
    if (!bone) return
    const { locator, cube } = payload.selection
    if (locator != null && !Object.hasOwn(bone.locators ?? {}, locator)) return
    if (cube !== null && !bone.cubes[cube]) return
    if (
      options.isElementLocked(
        payload.selection.bone,
        payload.selection.cube,
        payload.selection.locator ?? null
      )
    )
      return

    // The gizmo sits on the primary cube; every other selected cube receives
    // the same authored delta around its own center.
    const cubes = options.selectedCubes()
    if (
      payload.selection.cube !== null &&
      payload.selection.locator == null &&
      cubes.length > 1 &&
      options.tool() !== 'pivot'
    ) {
      const targets = cubes.filter(entry => !options.isElementLocked(entry.bone.name, entry.index))
      if (targets.length === 0) return
      options.mutate(() => {
        for (const target of targets) applyCubeTransform(target.cube, payload)
      }, `Transform ${targets.length} cubes`)
      options.emitState()
      return
    }

    // A gizmo remains attached to the primary bone, while modifier-selected bone
    // roots receive the same authored transform. Descendants are de-duplicated so
    // selecting a parent and child cannot scale or translate the child twice.
    if (
      payload.selection.cube === null &&
      payload.selection.locator == null &&
      options.selectedBoneGroup().length > 1
    ) {
      const roots = options
        .selectedBoneRoots()
        .filter(entry => !options.isElementLocked(entry.name))
      if (roots.length > 1) {
        options.mutate(() => {
          for (const target of roots) applyBoneTransform(target, payload)
        }, 'Transform bone group')
        options.emitState()
        return
      }
    }
    options.mutate(
      () => {
        const locator =
          payload.selection.locator != null
            ? (bone.locators?.[payload.selection.locator] ?? null)
            : null
        if (locator) {
          promoteLocatorField(locator, payload.mode === 'rotate' ? 'rotation' : 'offset')
          locator.sourceShape = 'object'
          if (payload.mode === 'move') {
            const delta = previewToModelPositionDelta(payload.position)
            locator.offset = [
              snapMoved(locator.offset[0] + delta[0], delta[0]),
              snapMoved(locator.offset[1] + delta[1], delta[1]),
              snapMoved(locator.offset[2] + delta[2], delta[2])
            ]
          }
          if (payload.mode === 'rotate') {
            const rotation = locator.rotation ?? [0, 0, 0]
            const delta = previewToModelRotationDelta(payload.rotation)
            locator.rotation = [
              rotation[0] + delta[0],
              rotation[1] + delta[1],
              rotation[2] + delta[2]
            ]
          }
          if (payload.mode === 'scale') {
            const pivot = bone.pivot ?? [0, 0, 0]
            locator.offset = [
              pivot[0] + (locator.offset[0] - pivot[0]) * payload.scale[0],
              pivot[1] + (locator.offset[1] - pivot[1]) * payload.scale[1],
              pivot[2] + (locator.offset[2] - pivot[2]) * payload.scale[2]
            ]
          }
          return
        }
        const cube =
          payload.selection.cube === null ? null : (bone.cubes[payload.selection.cube] ?? null)
        const toolValue5 = options.tool()
        if (cube) {
          if (toolValue5 === 'pivot' && payload.mode === 'move') {
            promoteCubeField(cube, 'pivot')
            // Without its own pivot a cube turns around its center.
            const pivot = cube.pivot ?? cubeCenter(cube)
            const delta = previewToModelPositionDelta(payload.position)
            cube.pivot = [
              snapMoved(pivot[0] + delta[0], delta[0]),
              snapMoved(pivot[1] + delta[1], delta[1]),
              snapMoved(pivot[2] + delta[2], delta[2])
            ]
            return
          }
          applyCubeTransform(cube, payload)
          return
        }
        if (
          toolValue5 === 'pivot' &&
          payload.mode === 'move' &&
          payload.selection.locator == null
        ) {
          promoteBoneField(bone, 'pivot')
          const pivot = bone.pivot ?? [0, 0, 0]
          const delta = previewToModelPositionDelta(payload.position)
          bone.pivot = [
            snapMoved(pivot[0] + delta[0], delta[0]),
            snapMoved(pivot[1] + delta[1], delta[1]),
            snapMoved(pivot[2] + delta[2], delta[2])
          ]
          return
        }
        applyBoneTransform(bone, payload)
      },
      'Transform',
      () => {
        const bonesValue6 = options.bones()
        if (payload.selection.locator != null) {
          const next = bonesValue6.find(entry => entry.name === payload.selection.bone)
          const locator = next?.locators?.[payload.selection.locator]
          return next && locator
            ? { kind: 'locator', bone: next.name, locator: payload.selection.locator }
            : null
        }
        if (payload.selection.cube !== null) {
          const next = bonesValue6.find(entry => entry.name === payload.selection.bone)
          const cube = next?.cubes[payload.selection.cube]
          return next && cube
            ? { kind: 'cube-geometry', bone: next.name, cube: payload.selection.cube }
            : null
        }
        // A bone move/scale changes its subtree, so use the guarded model fallback.
        return null
      }
    )
  }

  /** Move/rotate/scale one cube by an authored gizmo delta (scale is center-anchored). */
  function applyCubeTransform(cube: EditableCube, payload: ViewportTransformPayload) {
    promoteCubeField(
      cube,
      payload.mode === 'rotate' ? 'rotation' : payload.mode === 'scale' ? 'size' : 'origin'
    )
    if (payload.mode === 'move') {
      const delta = previewToModelPositionDelta(payload.position)
      cube.origin = [
        snapMoved(cube.origin[0] + delta[0], delta[0]),
        snapMoved(cube.origin[1] + delta[1], delta[1]),
        snapMoved(cube.origin[2] + delta[2], delta[2])
      ]
      // A custom cube pivot moves with the cube in Blockbench. Inherited
      // bone pivots remain owned by the bone and are intentionally unchanged.
      if (cube.pivot) {
        promoteCubeField(cube, 'pivot')
        cube.pivot = [
          snapMoved(cube.pivot[0] + delta[0], delta[0]),
          snapMoved(cube.pivot[1] + delta[1], delta[1]),
          snapMoved(cube.pivot[2] + delta[2], delta[2])
        ]
      }
    }
    if (payload.mode === 'rotate') {
      const rotation = cube.rotation ?? [0, 0, 0]
      const delta = previewToModelRotationDelta(payload.rotation)
      cube.rotation = [rotation[0] + delta[0], rotation[1] + delta[1], rotation[2] + delta[2]]
    }
    if (payload.mode === 'scale' && payload.resize) {
      // A face handle moves only its own face. The viewer reflects X, so a
      // handle on the viewer's +X face is the cube's −X face.
      const { axis, amount } = payload.resize
      const side = axis === 0 ? -payload.resize.side : payload.resize.side
      const size = Math.max(0.1, options.snapModelValue(cube.size[axis]! + amount))
      const grown = size - cube.size[axis]!
      const sizes = [...cube.size] as Vec3
      sizes[axis] = size
      resize(cube, sizes)
      if (side < 0) {
        promoteCubeField(cube, 'origin')
        const origin = [...cube.origin] as Vec3
        origin[axis] = origin[axis]! - grown
        cube.origin = origin
      }
      return
    }
    if (payload.mode === 'scale') {
      // Scale the cube around its visible center, matching the center-anchored
      // gizmo.  Keeping the old origin would make the preview jump when the
      // rebuilt geometry reapplies the authored pivot hierarchy.
      const center: Vec3 = [
        cube.origin[0]! + cube.size[0]! / 2,
        cube.origin[1]! + cube.size[1]! / 2,
        cube.origin[2]! + cube.size[2]! / 2
      ]
      const size: Vec3 = [
        Math.max(0.1, options.snapModelValue(cube.size[0] * Math.abs(payload.scale[0]))),
        Math.max(0.1, options.snapModelValue(cube.size[1] * Math.abs(payload.scale[1]))),
        Math.max(0.1, options.snapModelValue(cube.size[2] * Math.abs(payload.scale[2])))
      ]
      promoteCubeField(cube, 'origin')
      if (cube.pivot) {
        promoteCubeField(cube, 'pivot')
        cube.pivot = [
          options.snapModelValue(
            cube.size[0]
              ? center[0] + ((cube.pivot[0] - center[0]) * size[0]) / cube.size[0]
              : cube.pivot[0]
          ),
          options.snapModelValue(
            cube.size[1]
              ? center[1] + ((cube.pivot[1] - center[1]) * size[1]) / cube.size[1]
              : cube.pivot[1]
          ),
          options.snapModelValue(
            cube.size[2]
              ? center[2] + ((cube.pivot[2] - center[2]) * size[2]) / cube.size[2]
              : cube.pivot[2]
          )
        ]
      }
      cube.origin = [
        options.snapModelValue(center[0] - size[0] / 2),
        options.snapModelValue(center[1] - size[1] / 2),
        options.snapModelValue(center[2] - size[2] / 2)
      ]
      resize(cube, size)
    }
  }

  function applyBoneTransform(bone: EditableBone, payload: ViewportTransformPayload) {
    if (payload.mode === 'move') {
      const delta = previewToModelPositionDelta(payload.position)
      for (const subtreeBone of options.boneSubtree(bone)) {
        if (options.isElementLocked(subtreeBone.name)) continue
        promoteBoneField(subtreeBone, 'pivot')
        const pivot = subtreeBone.pivot ?? [0, 0, 0]
        subtreeBone.pivot = [
          snapMoved(pivot[0] + delta[0], delta[0]),
          snapMoved(pivot[1] + delta[1], delta[1]),
          snapMoved(pivot[2] + delta[2], delta[2])
        ]
        for (const [cubeIndex, child] of subtreeBone.cubes.entries()) {
          if (options.isElementLocked(subtreeBone.name, cubeIndex)) continue
          promoteCubeField(child, 'origin')
          child.origin = [
            snapMoved(child.origin[0] + delta[0], delta[0]),
            snapMoved(child.origin[1] + delta[1], delta[1]),
            snapMoved(child.origin[2] + delta[2], delta[2])
          ]
        }
        for (const [locatorName, locator] of Object.entries(subtreeBone.locators ?? {})) {
          if (options.isElementLocked(subtreeBone.name, null, locatorName)) continue
          promoteLocatorField(locator, 'offset')
          locator.offset = [
            snapMoved(locator.offset[0] + delta[0], delta[0]),
            snapMoved(locator.offset[1] + delta[1], delta[1]),
            snapMoved(locator.offset[2] + delta[2], delta[2])
          ]
        }
      }
    }
    if (payload.mode === 'rotate') {
      promoteBoneField(bone, 'rotation')
      const rotation = bone.rotation ?? [0, 0, 0]
      const delta = previewToModelRotationDelta(payload.rotation)
      bone.rotation = [rotation[0] + delta[0], rotation[1] + delta[1], rotation[2] + delta[2]]
    }
    if (payload.mode === 'scale') {
      const pivot = bone.pivot ?? [0, 0, 0]
      for (const subtreeBone of options.boneSubtree(bone)) {
        if (options.isElementLocked(subtreeBone.name)) continue
        if (subtreeBone !== bone && subtreeBone.pivot) {
          promoteBoneField(subtreeBone, 'pivot')
          subtreeBone.pivot = [
            options.snapModelValue(pivot[0] + (subtreeBone.pivot[0] - pivot[0]) * payload.scale[0]),
            options.snapModelValue(pivot[1] + (subtreeBone.pivot[1] - pivot[1]) * payload.scale[1]),
            options.snapModelValue(pivot[2] + (subtreeBone.pivot[2] - pivot[2]) * payload.scale[2])
          ]
        }
        for (const [cubeIndex, child] of subtreeBone.cubes.entries()) {
          if (options.isElementLocked(subtreeBone.name, cubeIndex)) continue
          promoteCubeField(child, 'origin')
          promoteCubeField(child, 'size')
          child.origin = [
            options.snapModelValue(pivot[0] + (child.origin[0] - pivot[0]) * payload.scale[0]),
            options.snapModelValue(pivot[1] + (child.origin[1] - pivot[1]) * payload.scale[1]),
            options.snapModelValue(pivot[2] + (child.origin[2] - pivot[2]) * payload.scale[2])
          ]
          resize(child, [
            Math.max(0.1, options.snapModelValue(child.size[0] * Math.abs(payload.scale[0]))),
            Math.max(0.1, options.snapModelValue(child.size[1] * Math.abs(payload.scale[1]))),
            Math.max(0.1, options.snapModelValue(child.size[2] * Math.abs(payload.scale[2])))
          ])
        }
        for (const [locatorName, locator] of Object.entries(subtreeBone.locators ?? {})) {
          if (options.isElementLocked(subtreeBone.name, null, locatorName)) continue
          promoteLocatorField(locator, 'offset')
          locator.offset = [
            options.snapModelValue(pivot[0] + (locator.offset[0] - pivot[0]) * payload.scale[0]),
            options.snapModelValue(pivot[1] + (locator.offset[1] - pivot[1]) * payload.scale[1]),
            options.snapModelValue(pivot[2] + (locator.offset[2] - pivot[2]) * payload.scale[2])
          ]
        }
      }
    }
  }

  return {
    onViewportSelect,
    onViewportTransform,
    onViewportTransformLive
  }
}
