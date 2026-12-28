import { createEffect, createMemo, createSignal, For, Show, untrack } from 'solid-js'
import {
  NumberScrubField,
  Button,
  Checkbox,
  Icon,
  IconButton,
  Input,
  Menu,
  PropertyRow,
  SegmentedControl,
  Select,
  Textarea,
  ToolbarButton,
  classes
} from '@salpland/ui'
import { ANIMATION_EVENT_TRACK_NAMES } from '@salpland/editor-model'
import type { TimelinePoseDetail } from '../../../app/features/model/runtime/useAnimationTimeline'
import type { ModelController, ModelPreviewController } from './useModelRuntime'
import { IdentifierField } from './ModelIdentifierField'
import { ModelExpressionField } from './ModelExpressionField'

type Channel = 'position' | 'rotation' | 'scale'
const CHANNELS: readonly { value: Channel; label: string; icon: string }[] = [
  { value: 'position', label: 'Position', icon: 'move-3d' },
  { value: 'rotation', label: 'Rotation', icon: 'rotate-3d' },
  { value: 'scale', label: 'Scale', icon: 'scaling' }
]
const AXES = [
  ['X', 'var(--salp-danger)'],
  ['Y', 'var(--salp-success)'],
  ['Z', 'var(--salp-info)']
] as const
const TRACK_LABELS: Record<string, string> = {
  timeline: 'Timeline',
  sound_effects: 'Sound effects',
  particle_effects: 'Particle effects'
}
export function ModelKeyframeInspector(props: {
  api: ModelController
  /** The entity, whose particle and sound short names an effect keyframe picks from. */
  preview?: ModelPreviewController
  poseDetailsAt?(time: number): TimelinePoseDetail[]
}) {
  const t = () => props.api.animationTimeline
  /** The short names the entity gives the effects of the keyframe's track. */
  const effectNames = (): string[] => {
    const track = t().eventDraftTrack
    if (track === 'timeline') return []
    const description = props.preview?.exposed.entity()?.definition?.description
    const names =
      description && typeof description === 'object'
        ? (description as Record<string, unknown>)[track]
        : null
    return names && typeof names === 'object' && !Array.isArray(names) ? Object.keys(names) : []
  }
  const locators = (): string[] =>
    (props.api.activeGeometry()?.bones ?? []).flatMap(bone => Object.keys(bone.locators ?? {}))
  const locked = () => t().currentElementLocked
  const opaque = () => t().selectedKeyframeSideDetail?.kind === 'opaque'
  const [mode, setMode] = createSignal<'vector' | 'molang'>('vector')
  const [relativeToDraft, setRelativeToDraft] = createSignal(
    untrack(() => t().selectedBoneRelativeTo)
  )
  createEffect(
    () => ({ path: t().filePath, bone: t().selectedBoneName, value: t().selectedBoneRelativeTo }),
    value => {
      setRelativeToDraft(value.value)
    }
  )
  createEffect(
    () =>
      [
        t().selectedKeyframeChannel,
        t().selectedKeyframeSide,
        t().selectedKeyframeSideDetail?.kind
      ] as const,
    value => {
      setMode(value[2] === 'molang' ? 'molang' : 'vector')
    }
  )
  const cluster = createMemo(() =>
    t().selectedTime === null ? [] : (props.poseDetailsAt?.(t().selectedTime!) ?? [])
  )
  const activeChannels = () =>
    CHANNELS.filter(
      item =>
        (t().selectedKeyframeDetail?.[item.value]?.kind ?? 'missing') !== 'missing' ||
        item.value === t().selectedKeyframeChannel
    )
  const missingChannels = () => CHANNELS.filter(item => !activeChannels().includes(item))
  const addableBones = () => {
    const keyed = new Set(cluster().map(detail => detail.bone))
    return t().animationBones.filter(bone => !keyed.has(bone.name))
  }
  const axis = (index: 0 | 1 | 2, value: string) =>
    t().selectedKeyframeFormat === 'simple'
      ? t().updateSelectedKeyframeSimpleAxis(t().selectedKeyframeChannel, index, value)
      : t().updateSelectedKeyframeSideAxis(
          t().selectedKeyframeChannel,
          t().selectedKeyframeSide,
          index,
          value
        )
  const molang = (value: string) =>
    t().selectedKeyframeFormat === 'simple'
      ? t().updateSelectedKeyframeSimpleMolang(t().selectedKeyframeChannel, value)
      : t().updateSelectedKeyframeSideMolang(
          t().selectedKeyframeChannel,
          t().selectedKeyframeSide,
          value
        )
  const component = (index: 0 | 1 | 2) =>
    t().selectedKeyframeSideDetail?.components?.[index] ??
    (t().selectedKeyframeChannel === 'scale' ? 1 : 0)
  const fieldIdentity = (suffix: string | number) =>
    `${t().selectedBoneName}.${t().selectedKeyframeChannel}.${t().selectedKeyframeSide}.${suffix}`
  const commitRelativeTo = (value: string) => t().updateSelectedBoneRelativeTo(value)
  return (
    <aside
      aria-label="Animation keyframe inspector"
      class="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto text-xs"
    >
      <Show
        when={t().selectedEvent}
        fallback={
          <Show
            when={t().selectedTime !== null}
            fallback={
              <p class="p-3 text-[var(--salp-text-muted)]">
                Select a keyframe or event to edit its authored value.
              </p>
            }
          >
            <header class="flex items-center gap-1.5 border-b border-[var(--salp-border)] px-2 py-1.5">
              <Icon name="diamond" size="xs" class="shrink-0 text-[var(--salp-accent)]" />
              <strong class="min-w-0 flex-1 truncate font-semibold text-[var(--salp-text-highlighted)]">
                {t().selectedBoneName ?? 'Pose'} · {t().selectedTime?.toFixed(2)}s
              </strong>
              <ToolbarButton
                label="Close keyframe inspector"
                tooltip="Close"
                icon="x"
                size="xs"
                onClick={() => t().clearSelectedKeyframe()}
              />
            </header>
            <div class="space-y-2 p-2">
              <Show when={t().selectedKeyframeDelta}>
                {delta => (
                  <p class="rounded bg-[var(--salp-surface-elevated)]/50 px-1.5 py-1 font-mono text-3xs leading-relaxed text-[var(--salp-text-muted)]">
                    Δ vs{' '}
                    {delta().previousTime != null ? `${delta().previousTime!.toFixed(2)}s` : 'rest'}
                    : pos {t().formatDelta(delta().position)} · rot{' '}
                    {t().formatDelta(delta().rotation)} · scl {t().formatDelta(delta().scale)}
                  </p>
                )}
              </Show>
              <Show when={locked()}>
                <p
                  role="status"
                  class="flex items-center gap-1 text-3xs text-[var(--salp-warning)]"
                >
                  <Icon name="lock" size="xs" />
                  This bone is locked. Keyframe values are read-only.
                </p>
              </Show>
              <section
                aria-label="Bones at this key"
                class="rounded-md border border-[var(--salp-border)]"
              >
                <div class="flex items-center gap-1 border-b border-[var(--salp-border)] px-1.5 py-0.5">
                  <span class="text-2xs font-semibold text-[var(--salp-text-muted)]">Bones</span>
                  <span class="font-mono text-3xs text-[var(--salp-text-dimmed)]">
                    {cluster().length}
                  </span>
                  <Menu
                    ariaLabel="Add bone to animation key"
                    disabled={!addableBones().some(bone => !bone.locked)}
                    groups={[
                      addableBones().map(bone => ({
                        id: bone.name,
                        label: bone.name,
                        disabled: bone.locked,
                        iconName: bone.locked ? 'lock' : 'bone',
                        onSelect: () => t().onAnimateAddBone(bone.name)
                      }))
                    ]}
                    renderTrigger={attributes => (
                      <IconButton
                        {...attributes}
                        label="Add bone to animation key"
                        icon="plus"
                        size="xs"
                        variant="ghost"
                        class="ms-auto"
                      />
                    )}
                  />
                </div>
                <ul class="m-0 max-h-32 list-none overflow-y-auto p-0.5">
                  <For
                    each={cluster()}
                    fallback={
                      <li class="px-1.5 py-1 text-3xs text-[var(--salp-text-muted)]">
                        No animated bones at this key.
                      </li>
                    }
                  >
                    {detail => (
                      <li
                        class={classes(
                          'salp-hover-scope flex min-w-0 items-center gap-0.5 rounded',
                          detail.bone === t().selectedBoneName
                            ? 'bg-[var(--salp-state-selected)]'
                            : 'hover:bg-[var(--salp-state-hover)]'
                        )}
                      >
                        <button
                          type="button"
                          aria-current={detail.bone === t().selectedBoneName ? 'true' : undefined}
                          class="flex h-6 min-w-0 flex-1 items-center gap-1.5 px-1.5 text-start"
                          onClick={() =>
                            t().onAnimateSelectPose({
                              bone: detail.bone,
                              time: detail.time,
                              channel: detail.channels.includes(t().selectedKeyframeChannel)
                                ? t().selectedKeyframeChannel
                                : detail.preferredChannel
                            })
                          }
                        >
                          <Icon
                            name={detail.locked ? 'lock' : 'bone'}
                            size="xs"
                            class={
                              detail.locked
                                ? 'text-[var(--salp-warning)]'
                                : 'text-[var(--salp-text-muted)]'
                            }
                          />
                          <span class="truncate">{detail.bone}</span>
                          <span class="ms-auto flex gap-0.5">
                            <For
                              each={CHANNELS.filter(item => detail.channels.includes(item.value))}
                            >
                              {item => (
                                <span
                                  class="size-1.5 rounded-full"
                                  style={{
                                    background:
                                      item.value === 'position'
                                        ? 'var(--salp-info)'
                                        : item.value === 'rotation'
                                          ? 'var(--salp-warning)'
                                          : 'var(--salp-success)'
                                  }}
                                />
                              )}
                            </For>
                          </span>
                        </button>
                        <IconButton
                          label={`Remove ${detail.bone} animation data`}
                          icon="trash-2"
                          size="xs"
                          variant="ghost"
                          tone="danger"
                          disabled={detail.locked}
                          class="salp-hover-actions"
                          onClick={() => t().onAnimateRemoveAnimationBone(detail.bone)}
                        />
                      </li>
                    )}
                  </For>
                </ul>
              </section>
              <div class="flex items-center gap-1">
                <SegmentedControl
                  label="Transform channel"
                  value={t().selectedKeyframeChannel}
                  options={activeChannels().map(item => ({ value: item.value, label: item.label }))}
                  onValueChange={value => t().onAnimateSelectKeyframeChannel(value)}
                />
                <Show when={missingChannels().length}>
                  <Menu
                    ariaLabel="Add transform channel"
                    disabled={locked()}
                    groups={[
                      missingChannels().map(item => ({
                        id: item.value,
                        label: item.label,
                        iconName: item.icon,
                        onSelect: () => t().onAnimateSelectKeyframeChannel(item.value)
                      }))
                    ]}
                    renderTrigger={attributes => (
                      <IconButton
                        {...attributes}
                        label="Add transform channel"
                        icon="plus"
                        size="xs"
                        variant="ghost"
                      />
                    )}
                  />
                </Show>
                <ToolbarButton
                  label="Delete channel"
                  tooltip="Delete this bone's channel at this time"
                  icon="trash-2"
                  size="xs"
                  tone="danger"
                  disabled={
                    locked() || t().selectedKeyframeChannelDetail?.kind === 'missing' || opaque()
                  }
                  onClick={() => t().onAnimateDeleteSelectedChannel()}
                />
              </div>
              <div class="flex items-center justify-between gap-2">
                <Checkbox
                  label="Use Pre/Post"
                  size="xs"
                  checked={t().selectedKeyframeFormat === 'prepost'}
                  disabled={locked() || opaque()}
                  onCheckedChange={value =>
                    t().onAnimateSelectKeyframeFormat(value ? 'prepost' : 'simple')
                  }
                />
                <Show when={t().selectedKeyframeFormat === 'prepost'}>
                  <SegmentedControl
                    label="Interpolation side"
                    value={t().selectedKeyframeSide}
                    options={[
                      { value: 'pre', label: 'Pre' },
                      { value: 'post', label: 'Post' }
                    ]}
                    onValueChange={value => t().onAnimateSelectKeyframeSide(value)}
                  />
                </Show>
              </div>
              <Show when={t().keyframeFormatWarning}>
                <p role="status" class="text-3xs text-[var(--salp-warning)]">
                  {t().keyframeFormatWarning}
                </p>
              </Show>
              <div class="flex items-center justify-between gap-2">
                <div class="min-w-0">
                  <p class="truncate text-2xs font-medium capitalize text-[var(--salp-text-highlighted)]">
                    {t().selectedKeyframeFormat === 'simple'
                      ? `${t().selectedKeyframeChannel} value`
                      : `${t().selectedKeyframeChannel} ${t().selectedKeyframeSide} value`}
                  </p>
                  <p class="text-3xs text-[var(--salp-text-muted)]">
                    {t().selectedKeyframeFormat === 'prepost' &&
                    t().selectedKeyframeSideDetail?.inherited
                      ? 'Inherited fallback'
                      : 'Authored at this keyframe'}
                  </p>
                </div>
                <SegmentedControl
                  label="Value mode"
                  value={mode()}
                  disabled={locked() || opaque()}
                  options={[
                    { value: 'vector', label: 'Vector' },
                    { value: 'molang', label: 'Molang' }
                  ]}
                  onValueChange={setMode}
                />
              </div>
              <Show
                when={!opaque()}
                fallback={
                  <p class="text-3xs text-[var(--salp-warning)]">
                    This authored value is preserved but cannot be edited by the structured
                    inspector.
                  </p>
                }
              >
                <Show
                  when={mode() === 'vector' || t().selectedKeyframeSideDetail?.components}
                  fallback={
                    <ModelExpressionField
                      label="Molang expression"
                      identity={fieldIdentity('molang')}
                      value={t().selectedKeyframeSideDetail?.molang ?? ''}
                      disabled={locked()}
                      placeholder="query.anim_time * 10"
                      onCommit={molang}
                    />
                  }
                >
                  <div class="grid grid-cols-3 gap-1">
                    <For each={[0, 1, 2] as const}>
                      {index => (
                        <Show
                          when={mode() === 'vector' && typeof component(index) === 'number'}
                          fallback={
                            <ModelExpressionField
                              label={AXES[index][0]}
                              identity={fieldIdentity(index)}
                              value={String(component(index))}
                              disabled={locked()}
                              onCommit={value => axis(index, value)}
                            />
                          }
                        >
                          <NumberScrubField
                            ariaLabel={`${t().selectedKeyframeChannel} ${AXES[index][0]}`}
                            axis={AXES[index][0]}
                            color={AXES[index][1]}
                            value={Number(component(index))}
                            step={t().selectedKeyframeChannel === 'scale' ? 0.1 : 1}
                            disabled={locked()}
                            onValueChange={value => axis(index, String(value))}
                          />
                        </Show>
                      )}
                    </For>
                  </div>
                </Show>
              </Show>
              <Show
                when={
                  t().selectedKeyframeFormat === 'prepost' &&
                  t().selectedKeyframeSideDetail?.inherited
                }
              >
                <p class="text-3xs text-[var(--salp-text-muted)]">
                  Editing creates an explicit {t().selectedKeyframeSide} value.
                </p>
              </Show>
              <Show
                when={
                  t().selectedKeyframeFormat === 'prepost' &&
                  t().selectedKeyframeChannelDetail?.kind === 'object'
                }
              >
                <PropertyRow label="Easing">
                  <Select
                    ariaLabel="Interpolation"
                    class="w-full"
                    size="xs"
                    value={t().selectedKeyframeChannelDetail?.object?.lerp_mode ?? 'linear'}
                    disabled={locked()}
                    options={[
                      { value: 'linear', label: 'Linear' },
                      { value: 'catmullrom', label: 'Catmull-Rom' },
                      ...(['linear', 'catmullrom', undefined].includes(
                        t().selectedKeyframeChannelDetail?.object?.lerp_mode
                      )
                        ? []
                        : [
                            {
                              value: t().selectedKeyframeChannelDetail!.object!.lerp_mode!,
                              label: t().selectedKeyframeChannelDetail!.object!.lerp_mode!
                            }
                          ])
                    ]}
                    onValueChange={value => {
                      if (value)
                        t().updateSelectedKeyframeObjectField(
                          t().selectedKeyframeChannel,
                          'lerp_mode',
                          value
                        )
                    }}
                  />
                </PropertyRow>
              </Show>
              <p class="font-mono text-3xs text-[var(--salp-text-dimmed)]">
                eval {t().formatDelta(t().selectedKeyframeSideEval ?? null)}
              </p>
              <Input
                label="Relative to (JSON)"
                size="xs"
                class="font-mono"
                value={relativeToDraft()}
                disabled={locked()}
                placeholder='{"rotation":"entity"}'
                onValueChange={setRelativeToDraft}
                inputProps={{
                  onBlur: event => commitRelativeTo(event.currentTarget.value),
                  onKeyDown: event => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      commitRelativeTo(event.currentTarget.value)
                    }
                  }
                }}
              />
            </div>
          </Show>
        }
      >
        <header class="flex items-center gap-1.5 border-b border-[var(--salp-border)] px-2 py-1.5">
          <Icon
            name={
              t().eventDraftTrack === 'sound_effects'
                ? 'volume-2'
                : t().eventDraftTrack === 'particle_effects'
                  ? 'sparkles'
                  : 'flag'
            }
            size="xs"
            class="shrink-0 text-[var(--salp-accent)]"
          />
          <strong class="min-w-0 flex-1 truncate font-semibold text-[var(--salp-text-highlighted)]">
            {TRACK_LABELS[t().eventDraftTrack] ?? t().eventDraftTrack} event
          </strong>
          <ToolbarButton
            label="Close event inspector"
            icon="x"
            size="xs"
            onClick={() => t().clearSelectedAnimateEvent()}
          />
        </header>
        <div class="space-y-2 p-2">
          <div class="grid grid-cols-[minmax(0,1fr)_5rem] items-end gap-1">
            <Select
              label="Track"
              size="xs"
              value={t().eventDraftTrack}
              options={ANIMATION_EVENT_TRACK_NAMES.map(value => ({ value, label: value }))}
              onValueChange={value => {
                if (
                  ANIMATION_EVENT_TRACK_NAMES.includes(
                    value as (typeof ANIMATION_EVENT_TRACK_NAMES)[number]
                  )
                )
                  t().setEventDraftTrack(value as (typeof ANIMATION_EVENT_TRACK_NAMES)[number])
              }}
            />
            <Input
              label="Time (s)"
              size="xs"
              class="font-mono"
              value={t().eventDraftTime}
              onValueChange={value => t().setEventDraftTime(value)}
            />
          </div>
          <Textarea
            label="Value (JSON or bare string)"
            size="xs"
            class="font-mono"
            value={t().eventDraftValue}
            rows={3}
            onValueChange={value => t().setEventDraftValue(value)}
          />
          <Show when={t().eventDraftTrack !== 'timeline'}>
            <section
              aria-label="Common Bedrock fields"
              class="space-y-1.5 rounded-md border border-[var(--salp-border)] p-1.5"
            >
              <p class="text-3xs font-medium text-[var(--salp-text-muted)]">
                Common Bedrock fields
              </p>
              <PropertyRow label="effect">
                <IdentifierField
                  label="effect"
                  value={t().eventDraftField('effect')}
                  keepTyped
                  choices={effectNames()}
                  emptyLabel="The entity names none"
                  onCommit={value => t().updateEventDraftField('effect', value)}
                />
              </PropertyRow>
              <Show when={t().eventDraftTrack === 'particle_effects'}>
                <PropertyRow label="locator">
                  <IdentifierField
                    label="locator"
                    value={t().eventDraftField('locator')}
                    keepTyped
                    choices={locators()}
                    emptyLabel="The geometry has none"
                    onCommit={value => t().updateEventDraftField('locator', value)}
                  />
                </PropertyRow>
                <PropertyRow label="pre_effect_script">
                  <Input
                    ariaLabel="pre_effect_script"
                    size="xs"
                    class="w-full font-mono"
                    value={t().eventDraftField('pre_effect_script')}
                    onValueChange={value => t().updateEventDraftField('pre_effect_script', value)}
                  />
                </PropertyRow>
                <Checkbox
                  label="Bind to actor"
                  size="xs"
                  checked={t().eventDraftBoolean('bind_to_actor')}
                  onCheckedChange={value => t().updateEventDraftBoolean('bind_to_actor', value)}
                />
              </Show>
            </section>
          </Show>
          <div class="flex flex-wrap items-center gap-1">
            <Button
              label="Add / update event"
              size="xs"
              variant="soft"
              tone="primary"
              onClick={() => t().commitAnimationEvent()}
            />
            <Button
              label="Duplicate"
              size="xs"
              variant="ghost"
              disabled={!t().selectedEvent}
              onClick={() => t().duplicateSelectedAnimationEvent()}
            />
            <Button
              label="Remove"
              size="xs"
              variant="ghost"
              tone="danger"
              disabled={!t().selectedEvent}
              onClick={() => t().removeSelectedAnimationEvent()}
            />
          </div>
        </div>
      </Show>
    </aside>
  )
}
