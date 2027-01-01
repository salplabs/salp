import { createEffect, untrack } from '@solidjs/signals'
import type { ModelAnimationBindingOptions } from '../../modelAnimationBindingTypes'
import type { AnimationClock } from './clock'
import type { AnimationDiscovery } from './discovery'
import type { OnionSkin } from './onionSkin'
import type { AnimationRequests } from './requests'
import type { AnimationTransport } from './useAnimationTransport'
import type { TimelineViewer } from './viewer'

/** Shows the clips in the viewport while the Animate panel is open, and the model at rest after. */
export function createAnimatePanel(
  options: Pick<
    ModelAnimationBindingOptions,
    | 'props'
    | 'loading'
    | 'sidePanel'
    | 'setSidePanel'
    | 'writeTool'
    | 'selectedAnimation'
    | 'setActiveAnimationPath'
    | 'persistModelEditLayout'
    | 'emitState'
  >,
  {
    viewer,
    clock,
    onion,
    transport,
    requests,
    discovery
  }: {
    viewer: TimelineViewer
    clock: AnimationClock
    onion: OnionSkin
    transport: AnimationTransport
    requests: AnimationRequests
    discovery: AnimationDiscovery
  }
) {
  const { props, loading, sidePanel, setSidePanel, writeTool, selectedAnimation } = options
  /** Whether the panel was opened as the tab asked for, which happens once. */
  let isInitialToolApplied = false

  function loadClips() {
    const id = selectedAnimation()
    const play = id !== null && clock.playingAnimationIds().includes(id)
    void discovery.load({ force: true, play }).then(onion.refresh)
  }

  /** Opens the panel. If it is open, loads the clips again. */
  function open() {
    if (props.animationPath) options.setActiveAnimationPath(props.animationPath)
    // Camera orbit must work immediately; pose tools are opted into with W/E/R.
    writeTool('select')
    if (sidePanel() === 'animate') loadClips()
    else {
      setSidePanel('animate')
      options.persistModelEditLayout()
    }
    options.emitState()
  }

  function applyInitialTool() {
    if (isInitialToolApplied || loading() || props.initialTool !== 'animate') return
    isInitialToolApplied = true
    open()
  }

  function attach() {
    // A preload that is still running would replace what the panel loads.
    requests.invalidate('preload')
    writeTool('select')
    loadClips()
  }

  function detach() {
    requests.invalidate('viewer')
    transport.stopAnimateTransport()
    const current = viewer.current()
    // Stop viewport effects so particles cannot survive a closed Animate panel.
    transport.stopViewerAnimation(current)
    current?.resetToBindPose?.()
    current?.setOnionSkin?.(null)
    current?.setKeyframeBoneHighlights?.(null)
    onion.reset()
  }

  // The action bar, the rail, the mobile tab and a restored session all only set the side panel.
  createEffect(
    () => [sidePanel(), loading()] as const,
    ([panel, isLoading], previous) =>
      untrack(() => {
        const wasOpen = previous?.[0] === 'animate'
        const wasLoading = previous?.[1]
        if (panel !== 'animate') {
          if (wasOpen) detach()
        } else if (!isLoading && (!wasOpen || wasLoading)) attach()
      }),
    { defer: true }
  )
  createEffect(
    () => [props.animationPath, props.initialTool, props.path, props.animateLaunchId] as const,
    () =>
      untrack(() => {
        isInitialToolApplied = false
        applyInitialTool()
      }),
    { defer: true }
  )

  return {
    applyInitialTool,
    /** Another model is about to load, and may open the panel again. */
    resetInitialTool: () => void (isInitialToolApplied = false)
  }
}
