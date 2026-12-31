import { createSignal, For, Show } from 'solid-js'
import {
  NumberScrubField,
  Button,
  Checkbox,
  Icon,
  Input,
  InspectorSection,
  PropertyRow,
  Select,
  Switch,
  TooltipArea,
  VectorField
} from '@salplabs/ui'
import { cubeCenter } from '../../../app/features/model/runtime/useModelElementCommands'
import type { ModelController } from './useModelRuntime'

const ZERO = [0, 0, 0]
const CUBE_FIELDS = [
  ['origin', 'Origin'],
  ['size', 'Size'],
  ['pivot', 'Pivot'],
  ['rotation', 'Rotation']
] as const
/** The selected bone, cube or locator, for the inspector's header. */
export function selectionHeading(api: ModelController) {
  const count = api.selectionCount()
  const bone = api.currentBone()?.name
  if (api.currentCube())
    return count > 1
      ? {
          kind: 'Cubes',
          icon: 'box',
          name: `${count} cubes`,
          description: 'Edits apply to every selected cube'
        }
      : {
          kind: 'Cube',
          icon: 'box',
          name: `Cube ${(api.selectedCubeIndex[0]() ?? 0) + 1}`,
          description: `in ${bone}`
        }
  if (api.currentLocator())
    return {
      kind: 'Locator',
      icon: 'crosshair',
      name: api.selectedLocatorName[0]() ?? 'Locator',
      description: `in ${bone}`
    }
  if (bone)
    return count > 1
      ? {
          kind: 'Bones',
          icon: 'bone',
          name: `${count} bones`,
          description: 'Showing the primary bone'
        }
      : { kind: 'Bone', icon: 'bone', name: bone }
  return null
}

export function ModelInspector(props: { api: ModelController }) {
  /** Whether a texture size change scales the UVs with it. */
  const [scaleUvs, setScaleUvs] = createSignal(false)
  const api = () => props.api
  const disabled = () => api().currentElementLocked()
  // Snapping drives keyboard and scrub increments, like the viewport gizmo.
  const step = () => (api().snap[0]() ? api().viewport[0]().snapStep : 1)
  const rotationStep = () => (api().snap[0]() ? api().viewport[0]().rotationSnapStep : 1)
  const gesture = (label: string) => ({
    onGestureStart: () => api().beginGesture(),
    onGestureEnd: () => api().endGesture(label)
  })
  const scrub = (label: string) => ({
    onScrubStart: () => api().beginGesture(),
    onScrubEnd: () => api().endGesture(label)
  })
  const kind = () =>
    api().currentCube()
      ? 'cube'
      : api().currentLocator()
        ? 'locator'
        : api().currentBone()
          ? 'bone'
          : null
  return (
    <div aria-label="Model properties" class="flex min-w-0 flex-col">
      <Show when={kind()}>
        {current => (
          <InspectorSection
            label="Properties"
            icon="sliders-horizontal"
            density="dense"
            collapsible
            actions={
              <Show when={disabled()}>
                <Icon
                  name="lock"
                  size="sm"
                  label="Locked — unlock it in the outliner to edit"
                  class="shrink-0 text-[var(--salp-warning)]"
                />
              </Show>
            }
          >
            <Show when={current() === 'cube' && api().currentCube()}>
              {cube => (
                <>
                  <For each={CUBE_FIELDS}>
                    {([field, label]) => (
                      <VectorField
                        layout="row"
                        label={label}
                        value={
                          cube()[field] ??
                          (field === 'pivot'
                            ? (api().currentBone()?.pivot ?? cubeCenter(cube()))
                            : field === 'size'
                              ? [1, 1, 1]
                              : ZERO)
                        }
                        min={field === 'size' ? 0 : undefined}
                        unit={field === 'rotation' ? '°' : undefined}
                        disabled={disabled()}
                        step={field === 'rotation' ? rotationStep() : step()}
                        {...gesture(`Edit cube ${field}`)}
                        onValueChange={(value, axis) =>
                          api().updateCubeVector(field, axis, String(value[axis]))
                        }
                      />
                    )}
                  </For>
                  <PropertyRow label="Inflate">
                    <NumberScrubField
                      ariaLabel="Cube inflate"
                      axis="±"
                      value={cube().inflate ?? 0}
                      step={0.25}
                      disabled={disabled()}
                      class="w-20"
                      {...scrub('Edit cube inflate')}
                      onValueChange={value => api().updateCubeInflate(String(value))}
                    />
                    <Checkbox
                      label="Mirror UV"
                      size="xs"
                      checked={cube().mirror ?? false}
                      disabled={disabled()}
                      onCheckedChange={value => api().updateCubeMirror(value)}
                    />
                  </PropertyRow>
                  <div class="flex justify-end">
                    <Button
                      size="xs"
                      variant="ghost"
                      icon="locate-fixed"
                      label="Center pivot"
                      disabled={disabled()}
                      onClick={() => api().centerCubePivot()}
                    />
                  </div>
                </>
              )}
            </Show>
            <Show when={current() === 'locator' && api().currentLocator()}>
              {locator => (
                <>
                  <PropertyRow label="Name">
                    <Input
                      ariaLabel="Locator name"
                      value={api().selectedLocatorName[0]() ?? ''}
                      size="xs"
                      class="w-full font-mono"
                      disabled={disabled()}
                      onValueChange={value => api().renameLocator(value)}
                    />
                  </PropertyRow>
                  <VectorField
                    layout="row"
                    label="Offset"
                    value={locator().offset ?? ZERO}
                    step={step()}
                    disabled={disabled()}
                    {...gesture('Edit locator offset')}
                    onValueChange={(value, axis) =>
                      api().updateLocatorVector('offset', axis, String(value[axis]))
                    }
                  />
                  <VectorField
                    layout="row"
                    label="Rotation"
                    unit="°"
                    value={locator().rotation ?? ZERO}
                    step={rotationStep()}
                    disabled={disabled()}
                    {...gesture('Edit locator rotation')}
                    onValueChange={(value, axis) =>
                      api().updateLocatorVector('rotation', axis, String(value[axis]))
                    }
                  />
                  <Checkbox
                    label="Ignore inherited scale"
                    size="xs"
                    checked={locator().ignore_inherited_scale ?? false}
                    disabled={disabled()}
                    onCheckedChange={value => api().updateLocatorFlag(value)}
                  />
                </>
              )}
            </Show>
            <Show when={current() === 'bone' && api().currentBone()}>
              {bone => (
                <>
                  <PropertyRow label="Name">
                    <Input
                      ariaLabel="Bone name"
                      value={bone().name}
                      size="xs"
                      class="w-full font-mono"
                      disabled={disabled()}
                      onValueChange={value => api().renameBone(value)}
                    />
                  </PropertyRow>
                  <PropertyRow label="Parent">
                    <Select
                      ariaLabel="Parent bone"
                      class="w-full"
                      value={bone().parent ?? '__root__'}
                      size="xs"
                      disabled={disabled()}
                      options={[
                        { value: '__root__', label: 'None (root)' },
                        ...api()
                          .bones()
                          .filter(entry => entry.name !== bone().name)
                          .map(entry => ({ value: entry.name, label: entry.name }))
                      ]}
                      onValueChange={value =>
                        api().reparentBone(value === '__root__' ? undefined : (value ?? undefined))
                      }
                    />
                  </PropertyRow>
                  <VectorField
                    layout="row"
                    label="Pivot"
                    value={bone().pivot ?? ZERO}
                    step={step()}
                    disabled={disabled()}
                    {...gesture('Edit bone pivot')}
                    onValueChange={(value, axis) =>
                      api().updateBoneVector('pivot', axis, String(value[axis]))
                    }
                  />
                  <VectorField
                    layout="row"
                    label="Rotation"
                    unit="°"
                    value={bone().rotation ?? ZERO}
                    step={rotationStep()}
                    disabled={disabled()}
                    {...gesture('Edit bone rotation')}
                    onValueChange={(value, axis) =>
                      api().updateBoneVector('rotation', axis, String(value[axis]))
                    }
                  />
                  <PropertyRow label="Inflate">
                    <NumberScrubField
                      ariaLabel="Bone inflate"
                      axis="±"
                      value={bone().inflate ?? 0}
                      step={0.25}
                      disabled={disabled()}
                      class="w-20"
                      {...scrub('Edit bone inflate')}
                      onValueChange={value => api().updateBoneInflate(String(value))}
                    />
                    <Checkbox
                      label="Mirror UV"
                      size="xs"
                      checked={bone().mirror ?? false}
                      disabled={disabled()}
                      onCheckedChange={value => api().updateBoneMirror(value)}
                    />
                  </PropertyRow>
                  <PropertyRow label="Binding">
                    <Input
                      ariaLabel="Attachable binding"
                      value={
                        typeof bone().extras?.binding === 'string'
                          ? String(bone().extras?.binding)
                          : ''
                      }
                      size="xs"
                      class="w-full font-mono"
                      placeholder="q.item_slot_to_bone_name(…)"
                      disabled={disabled()}
                      onValueChange={value => api().updateBoneBinding(value)}
                    />
                  </PropertyRow>
                  <div class="flex justify-end">
                    <Button
                      size="xs"
                      variant="ghost"
                      icon="locate-fixed"
                      label="Pivot to cubes center"
                      disabled={disabled() || bone().cubes.length === 0}
                      onClick={() => api().centerBonePivot()}
                    />
                  </div>
                </>
              )}
            </Show>
          </InspectorSection>
        )}
      </Show>
      <Show when={api().activeGeometry()}>
        {geometry => (
          <InspectorSection
            label="Geometry"
            icon="box"
            density="dense"
            collapsible
            defaultOpen={false}
            meta={
              <TooltipArea content={geometry().description.identifier} class="font-mono">
                {shortGeometryName(geometry().description.identifier)}
              </TooltipArea>
            }
          >
            <PropertyRow label="Texture">
              {/* A pending drag or keyboard draft belongs to this geometry alone. */}
              <Show when={geometry()} keyed>
                {owner => (
                  <div class="grid w-full grid-cols-2 gap-1">
                    <NumberScrubField
                      ariaLabel="Texture width"
                      commitOnEnd={scaleUvs()}
                      axis="W"
                      value={geometry().description.texture_width ?? 16}
                      min={1}
                      onValueChange={value => {
                        if (api().activeGeometry() === owner)
                          api().updateTextureSize('texture_width', String(value), scaleUvs())
                      }}
                    />
                    <NumberScrubField
                      ariaLabel="Texture height"
                      commitOnEnd={scaleUvs()}
                      axis="H"
                      value={geometry().description.texture_height ?? 16}
                      min={1}
                      onValueChange={value => {
                        if (api().activeGeometry() === owner)
                          api().updateTextureSize('texture_height', String(value), scaleUvs())
                      }}
                    />
                  </div>
                )}
              </Show>
            </PropertyRow>
            <label class="flex items-center justify-end gap-1.5 text-3xs text-[var(--salp-text-muted)]">
              <Switch
                ariaLabel="Scale UVs with the texture size"
                size="sm"
                checked={scaleUvs()}
                onCheckedChange={setScaleUvs}
              />
              Scale UVs too
            </label>
            <PropertyRow label="Bounds">
              <div class="grid w-full grid-cols-2 gap-1">
                <NumberScrubField
                  ariaLabel="Visible bounds width"
                  axis="W"
                  value={geometry().description.visible_bounds_width ?? 0}
                  min={0}
                  step={0.1}
                  onValueChange={value =>
                    api().updateVisibleBounds('visible_bounds_width', String(value))
                  }
                />
                <NumberScrubField
                  ariaLabel="Visible bounds height"
                  axis="H"
                  value={geometry().description.visible_bounds_height ?? 0}
                  min={0}
                  step={0.1}
                  onValueChange={value =>
                    api().updateVisibleBounds('visible_bounds_height', String(value))
                  }
                />
              </div>
            </PropertyRow>
            <VectorField
              layout="row"
              label="Offset"
              value={geometry().description.visible_bounds_offset ?? ZERO}
              step={0.1}
              {...gesture('Edit visible bounds offset')}
              onValueChange={(value, axis) =>
                api().updateVisibleBoundsOffsetAxis(axis, String(value[axis]))
              }
            />
          </InspectorSection>
        )}
      </Show>
    </div>
  )
}

/** `geometry.my_pack.moss_cow` → `moss_cow`; the full identifier stays in the tooltip and the section body. */
function shortGeometryName(identifier: string | undefined): string {
  if (!identifier) return ''
  return (
    identifier
      .replace(/^geometry\./, '')
      .split('.')
      .pop() || identifier
  )
}
