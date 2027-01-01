import {
  OrientationGizmo,
  Select,
  Slider,
  TransportControls,
  ViewportBarDivider
} from '@salplabs/ui'
import type { ModelViewerCameraState } from '@salplabs/model-viewer'
import type { CiModelLook } from '@salplabs/protocol'
import { createSignal, onSettled, Show } from 'solid-js'
import { Compare3D, type Mode, type Side } from './compare'
import type { Files } from './files'
import { clipsOf, openModel, type ModelView } from './models'

/** The animations its entity plays by itself. */
const GAME = ''

export function ModelCompare(props: {
  files: Files
  looks: Partial<Record<Side, CiModelLook>>
  sides: readonly Side[]
  mode: Mode
  dark: boolean
}) {
  const names = [
    ...new Set(props.sides.flatMap(side => Object.keys(clipsOf(props.files, props.looks[side]!))))
  ]
  const options = [
    { value: GAME, label: 'As in the game' },
    ...names.map(name => ({ value: name, label: name.replace(/^animation\./, '') }))
  ]
  const [views, setViews] = createSignal<readonly ModelView[]>([])
  const [lead, setLead] = createSignal<ModelView>()
  const [camera, setCamera] = createSignal<ModelViewerCameraState>()
  const [clip, setClip] = createSignal(GAME)
  const [playing, setPlaying] = createSignal(false)
  const [time, setTime] = createSignal(0)
  const [length, setLength] = createSignal(0)

  const withClip = () => views().filter(view => view.listAnimationIds().includes(clip()))
  const choose = (next: string) => {
    for (const view of views()) view.chooseClip(next)
    setClip(next)
    setPlaying(next !== GAME)
    setTime(0)
  }
  const play = (on: boolean) => {
    for (const view of withClip()) {
      if (on) view.setClipPlaying(clip(), true)
      else view.pauseAnimation(clip())
    }
    setPlaying(on)
  }
  const seek = (next: number) => {
    play(false)
    for (const view of withClip()) view.seekAnimation(clip(), next)
    setTime(next)
  }
  onSettled(() => {
    let frame = requestAnimationFrame(function tick() {
      frame = requestAnimationFrame(tick)
      if (clip() === GAME || !playing()) return
      const states = withClip().map(view => view.getAnimationState())
      const longest = states.sort((a, b) => b.length - a.length)[0]
      if (!longest) return
      setTime(longest.time)
      setLength(longest.length)
      // One that doesn't loop ended.
      if (states.every(state => !state.playing)) setPlaying(false)
    })
    return () => cancelAnimationFrame(frame)
  })

  return (
    <Compare3D
      sides={props.sides}
      mode={props.mode}
      dark={props.dark}
      open={(side, canvas, size) =>
        openModel(canvas, props.files, props.looks[side]!, size, props.dark)
      }
      onReady={(opened, leader) => {
        // Each began when it was loaded, so together they'd be out of step.
        for (const view of opened) view.chooseClip(clip())
        setViews(opened)
        setLead(() => leader)
        return leader.addCameraListener(setCamera)
      }}
      corner={
        <Show when={camera()}>
          {state => (
            <OrientationGizmo
              quaternion={state().quaternion}
              projection={state().projection}
              onView={view => lead()?.setCameraView(view)}
              onProjection={() =>
                lead()?.setProjection(
                  state().projection === 'perspective' ? 'orthographic' : 'perspective'
                )
              }
              onReset={() => lead()?.reset()}
            />
          )}
        </Show>
      }
      bar={
        <Show when={names.length}>
          <Select
            size="xs"
            class="w-40"
            ariaLabel="Animation"
            options={options}
            value={clip()}
            onValueChange={value => choose(value ?? GAME)}
            placement="top-start"
          />
          <Show when={clip() !== GAME}>
            <TransportControls playing={playing()} onTogglePlay={() => play(!playing())} />
            <Slider
              size="xs"
              class="w-24 sm:w-40"
              ariaLabel="Time"
              min={0}
              max={Math.max(length(), 0.01)}
              step={0.01}
              value={Math.min(time(), length())}
              formatValue={value => `${value.toFixed(2)} s`}
              onValueChange={seek}
            />
          </Show>
          <ViewportBarDivider />
        </Show>
      }
    />
  )
}
