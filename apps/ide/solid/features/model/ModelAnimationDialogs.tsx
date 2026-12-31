import { createEffect, createSignal, For } from 'solid-js'
import { Alert, Button, Checkbox, Dialog, Input, NumberField, Select } from '@salplabs/ui'
import type { AnimationClipOptionsDraft } from '../../../app/features/model/modelAnimationBindingTypes'
import type { ModelController } from './useModelRuntime'
import { normalizeMolangExpressions } from '@salplabs/molang/json'

const EXPRESSIONS = [
  ['anim_time_update', 'Animation time update'],
  ['start_delay', 'Start delay'],
  ['loop_delay', 'Loop delay'],
  ['blend_weight', 'Blend weight']
] as const
export function ModelAnimationDialogs(props: { api: ModelController }) {
  const clips = () => props.api.animationClips,
    timeline = () => props.api.animationTimeline
  const [draft, setDraft] = createSignal<AnimationClipOptionsDraft>({
    id: '',
    identifier: '',
    loop: 'once',
    length: 0,
    anim_time_update: '',
    start_delay: '',
    loop_delay: '',
    blend_weight: '',
    override_previous_animation: false
  })
  const [error, setError] = createSignal<string | null>(null)
  createEffect(
    () => {
      const state = clips(),
        clip = normalizeMolangExpressions(state.clipOptionsClip),
        id = state.clipOptionsTarget
      if (!state.clipOptionsOpen || !id || !clip) return null
      return {
        id,
        identifier: id,
        loop:
          clip.loop === true
            ? ('loop' as const)
            : clip.loop === 'hold_on_last_frame'
              ? ('hold' as const)
              : ('once' as const),
        length: Math.max(clip.animation_length ?? 0, state.clipOptionsMinimumLength),
        anim_time_update: clip.anim_time_update ?? '',
        start_delay: clip.start_delay ?? '',
        loop_delay: clip.loop_delay ?? '',
        blend_weight: String(clip.blend_weight ?? ''),
        override_previous_animation: clip.override_previous_animation === true
      }
    },
    value => {
      if (!value) return
      setDraft(value)
      setError(null)
    }
  )
  const update = <K extends keyof AnimationClipOptionsDraft>(
    key: K,
    value: AnimationClipOptionsDraft[K]
  ) => setDraft(current => ({ ...current, [key]: value }))
  const save = () => {
    const value = draft(),
      identifier = value.identifier.trim()
    if (!/^[A-Za-z0-9_.:-]+$/.test(identifier)) {
      setError('Use letters, numbers, dots, underscores, hyphens or a namespace colon.')
      return
    }
    if (clips().animationIds.some(id => id !== value.id && id === identifier)) {
      setError('That animation identifier is already in use.')
      return
    }
    if (!Number.isFinite(value.length) || value.length < clips().clipOptionsMinimumLength) {
      setError(
        `Length cannot be shorter than authored keys (${clips().clipOptionsMinimumLength.toFixed(2)}s).`
      )
      return
    }
    clips().applyClipOptions({ ...value, identifier, length: Math.round(value.length * 100) / 100 })
    clips().setClipOptionsOpen(false)
  }
  return (
    <>
      <Dialog
        open={clips().clipOptionsOpen}
        onOpenChange={value => {
          clips().setClipOptionsOpen(value)
        }}
        closesWithView
        title="Animation clip options"
        description="Edit clip identity, duration, looping and Molang timing."
        footer={
          <>
            <Button
              label="Cancel"
              variant="ghost"
              onClick={() => {
                clips().setClipOptionsOpen(false)
              }}
            />
            <Button label="Save clip options" onClick={save} />
          </>
        }
      >
        <div class="space-y-3">
          <Input
            label="Identifier"
            value={draft().identifier}
            onValueChange={value => update('identifier', value)}
          />
          <Select
            label="Loop"
            value={draft().loop}
            options={[
              { value: 'once', label: 'Once' },
              { value: 'loop', label: 'Loop' },
              { value: 'hold', label: 'Hold on last frame' }
            ]}
            onValueChange={value => {
              if (value === 'once' || value === 'loop' || value === 'hold') update('loop', value)
            }}
          />
          <NumberField
            label="Animation length"
            value={draft().length}
            min={clips().clipOptionsMinimumLength}
            step={0.05}
            onValueChange={value => update('length', value ?? 0)}
          />
          <For each={EXPRESSIONS}>
            {field => (
              <Input
                label={field[1]}
                value={draft()[field[0]]}
                onValueChange={value => update(field[0], value)}
              />
            )}
          </For>
          <Checkbox
            label="Override previous animation"
            checked={draft().override_previous_animation}
            onCheckedChange={value => update('override_previous_animation', value)}
          />
          <Alert title={error() ?? ''} tone="danger" hidden={!error()} />
        </div>
      </Dialog>
      <Dialog
        open={timeline().keyframeFormatConfirmOpen}
        onOpenChange={value => timeline().onAnimateKeyframeFormatDialogOpenChange(value)}
        closesWithView
        title="Convert key to Simple format?"
        description="The alternate Pre/Post side, interpolation settings and unknown object fields will be removed. This remains undoable."
        footer={
          <>
            <Button
              label="Cancel"
              variant="ghost"
              onClick={() => timeline().onAnimateKeyframeFormatDialogOpenChange(false)}
            />
            <Button
              label="Convert to Simple"
              tone="warning"
              onClick={() => timeline().onAnimateKeyframeFormatConfirm()}
            />
          </>
        }
      >
        <Alert title="This conversion changes authored structure" tone="warning">
          The effective Post value is retained, falling back to Pre when no Post is authored.
        </Alert>
      </Dialog>
    </>
  )
}
