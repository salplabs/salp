import { createMemo, createEffect, createSignal, Show } from 'solid-js'
import { NumberField, Window } from '@salpland/ui'
import type { CreationDependencies } from '../runtime/serviceContracts'
import { CreationActions } from './CreationActions'
import { defaultTextureMaps, TextureMapFields } from './TextureMapFields'

export function TextureSetupWindow(props: { dialog: CreationDependencies['texture'] }) {
  const [maps, setMaps] = createSignal(defaultTextureMaps())
  const [frames, setFrames] = createSignal(1)
  const [ticks, setTicks] = createSignal(10)
  createEffect(
    createMemo(() =>
      JSON.stringify([props.dialog.setupOpen, props.dialog.setupWidth, props.dialog.setupHeight])
    ),
    key => {
      const [open, width, height] = JSON.parse(key) as [boolean, number, number]
      if (open) {
        setMaps(defaultTextureMaps())
        setTicks(10)
        setFrames(width > 0 && height % width === 0 ? Math.max(1, height / width) : 1)
      }
    }
  )
  const animation = () => props.dialog.setupKind === 'animation'
  const error = () =>
    animation()
      ? !Number.isInteger(frames()) || frames() < 1
        ? 'Frame count must be a positive whole number.'
        : !Number.isInteger(ticks()) || ticks() < 1
          ? 'Ticks per frame must be a positive whole number.'
          : props.dialog.setupHeight / frames() !== props.dialog.setupWidth
            ? 'Each frame must be square and the strip must be vertical.'
            : null
      : !Object.values(maps()).some(Boolean)
        ? 'Select at least one linked map.'
        : null
  const submit = () => {
    if (!props.dialog.setupOpen || props.dialog.creating || error()) return
    if (animation())
      void props.dialog.createAnimation({ frameCount: frames(), ticksPerFrame: ticks() })
    else void props.dialog.createSet(maps())
  }
  return (
    <Window
      open={props.dialog.setupOpen}
      busy={props.dialog.creating}
      title={animation() ? 'Set up texture animation' : 'Create a texture set'}
      icon={animation() ? 'film' : 'layers'}
      description={props.dialog.setupPath}
      onPrimary={submit}
      primaryDisabled={!!error()}
      onOpenChange={open => {
        if (!open) props.dialog.setupOpen = false
      }}
    >
      <form
        class="space-y-4"
        onSubmit={event => {
          event.preventDefault()
          submit()
        }}
      >
        <Show when={animation()} fallback={<TextureMapFields value={maps()} onChange={setMaps} />}>
          <div class="grid grid-cols-2 gap-3">
            <NumberField
              label="Frame count"
              value={frames()}
              min={1}
              onValueChange={value => setFrames(value ?? 0)}
            />
            <NumberField
              label="Ticks per frame"
              value={ticks()}
              min={1}
              onValueChange={value => setTicks(value ?? 0)}
            />
          </div>
          <p class="text-xs text-[var(--salp-text-muted)]">
            Frames are square and arranged vertically. Minecraft runs at 20 ticks per second.
          </p>
        </Show>
        <CreationActions
          busy={props.dialog.creating}
          error={props.dialog.error || error()}
          disabled={!!error()}
          onCancel={() => (props.dialog.setupOpen = false)}
        />
      </form>
    </Window>
  )
}
