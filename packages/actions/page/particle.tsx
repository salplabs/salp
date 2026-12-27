import { ToolbarButton, TransportControls, ViewportBarDivider } from '@salpland/ui'
import type { CiParticleLook } from '@salpland/protocol'
import { createSignal } from 'solid-js'
import { Compare3D, type Mode, type Side } from './compare'
import type { Files } from './files'
import { frameParticles, ParticleClock, ParticleView } from './particles'

export function ParticleCompare(props: {
  files: Files
  looks: Partial<Record<Side, CiParticleLook>>
  sides: readonly Side[]
  mode: Mode
  dark: boolean
}) {
  const [clock, setClock] = createSignal<ParticleClock>()
  const [playing, setPlaying] = createSignal(true)
  return (
    <Compare3D
      sides={props.sides}
      mode={props.mode}
      dark={props.dark}
      open={async (side, canvas, size) =>
        new ParticleView(canvas, props.files, props.looks[side]!, size, props.dark)
      }
      prepare={frameParticles}
      onReady={views => {
        const started = new ParticleClock(views)
        setClock(started)
        return () => started.dispose()
      }}
      bar={
        <>
          <TransportControls
            subject="particles"
            playing={playing()}
            onTogglePlay={() => {
              const next = !playing()
              clock()!.playing = next
              setPlaying(next)
            }}
          />
          <ToolbarButton
            icon="rotate-ccw"
            label="Restart"
            size="xs"
            onClick={() => void clock()?.restart()}
          />
          <ViewportBarDivider />
        </>
      }
    />
  )
}
