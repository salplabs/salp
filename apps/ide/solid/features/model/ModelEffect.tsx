import { createEffect, createSignal, Show } from 'solid-js'
import {
  TooltipArea,
  Button,
  EmptyState,
  Icon,
  InspectorSection,
  PropertyRow,
  ToolbarButton
} from '@salpland/ui'
import type { EffectKind } from '../../../app/features/model/shortNameRename'
import { setDescriptionValue } from '../../../app/features/model/entityDescriptionEdits'
import { EFFECT_TRACKS, playSound, type EffectItem, type PartsSelection } from './ModelParts'
import type { ParticleOnEntity } from '../../../app/features/particle/particleContracts'
import { effectFirings } from '../../../app/features/shared/effectFirings'
import { FiredByList } from '../studio/FiredBy'
import type { ModelPreviewController } from './useModelRuntime'
import { createIdentifierChoices, IdentifierField } from './ModelIdentifierField'

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/**
 * A particle or sound the entity names: what it is (its identifier, and
 * where the project or vanilla declares it) and what fires it.
 */
export function ModelEffect(props: {
  preview: ModelPreviewController
  selection: PartsSelection
  effect: EffectItem
  pickClip: (id: string) => Promise<boolean>
  /** Go to a controller of the entity. */
  pickController: (id: string) => void
  openFile: (path: string) => void
  openParticle: (path: string, testEntity: ParticleOnEntity) => void
}) {
  const exposed = () => props.preview.exposed
  const track = () => EFFECT_TRACKS[props.effect.kind]
  const description = (): Json => {
    const value = exposed().entity()?.definition?.description
    return isObject(value) ? value : {}
  }
  const identifier = () => {
    const names = description()[track()]
    return isObject(names) && typeof names[props.effect.name] === 'string'
      ? (names[props.effect.name] as string)
      : ''
  }
  // Where the identifier is declared: a path, null for nowhere, undefined while looking.
  const [declared, setDeclared] = createSignal<string | null | undefined>(undefined)
  createEffect(identifier, id => {
    let alive = true
    setDeclared(undefined)
    if (!id) return
    void exposed()
      .controllerFile(id, props.effect.kind === 'particle' ? 'particle' : 'soundDefinition')
      .then(path => {
        if (alive) setDeclared(path)
      })
    return () => {
      alive = false
    }
  })
  const firings = () => {
    const entity = exposed().entity()
    return entity ? effectFirings(entity, track(), [props.effect.name]) : []
  }
  function open(path: string) {
    const entity = exposed().entityOwnerPath()
    if (props.effect.kind !== 'particle' || !entity) return props.openFile(path)
    // Particle Studio shows the effect on this entity, where the entity fires it.
    const name = description().identifier
    props.openParticle(path, {
      path: entity,
      identifier: typeof name === 'string' ? name : entity,
      locator: firings().find(firing => firing.locator)?.locator ?? null
    })
  }

  return (
    <div class="flex min-w-0 flex-col">
      <InspectorSection
        label={props.effect.kind === 'particle' ? 'Particle' : 'Sound'}
        icon={props.effect.kind === 'particle' ? 'sparkles' : 'volume-2'}
        density="dense"
        collapsible
      >
        <PropertyRow label="Identifier">
          <div class="flex min-w-0 flex-1 items-center gap-1">
            <div class="min-w-0 flex-1">
              <EffectIdentifierField
                preview={props.preview}
                kind={props.effect.kind}
                value={identifier()}
                disabled={!exposed().canWriteProject()}
                onCommit={value =>
                  void exposed()
                    .editEntity(text =>
                      setDescriptionValue(text, [track(), props.effect.name], value.trim())
                    )
                    .then(props.selection.setNotice)
                }
              />
            </div>
            <Show when={props.effect.kind === 'sound' && identifier()}>
              {id => {
                const playing = () => exposed().playingSound() === id()
                return (
                  <ToolbarButton
                    label={playing() ? `Stop ${id()}` : `Play ${id()}`}
                    tooltip={playing() ? 'Stop' : 'Play'}
                    icon={playing() ? 'square' : 'play'}
                    size="xs"
                    onClick={() =>
                      playing()
                        ? exposed().stopSound()
                        : void playSound(props.preview, id(), props.selection.setNotice)
                    }
                  />
                )
              }}
            </Show>
          </div>
        </PropertyRow>
        <Show when={identifier() && declared() !== undefined}>
          <Show
            when={declared()}
            fallback={
              <p class="flex items-center gap-1.5 text-2xs text-[var(--salp-warning)]">
                <Icon name="circle-alert" size="xs" />
                Neither the project nor vanilla declares {identifier()}.
              </p>
            }
          >
            {path => (
              <div class="flex min-w-0 items-center gap-1.5 text-2xs text-[var(--salp-text-muted)]">
                <Icon name="circle-check" size="xs" class="shrink-0 text-[var(--salp-success)]" />
                <TooltipArea class="min-w-0 flex-1 truncate" content={path()}>
                  {path().startsWith('__vanilla__/')
                    ? 'From vanilla'
                    : `Declared in ${path().split('/').pop()}`}
                </TooltipArea>
                <Show when={props.effect.kind === 'particle' || !path().startsWith('__vanilla__/')}>
                  <Button
                    label="Open"
                    icon="external-link"
                    size="xs"
                    variant="ghost"
                    onClick={() => open(path())}
                  />
                </Show>
              </div>
            )}
          </Show>
        </Show>
      </InspectorSection>

      <InspectorSection
        label="Fired by"
        icon="film"
        meta={firings().length ? String(firings().length) : undefined}
        density="dense"
        collapsible
      >
        <Show
          when={firings().length}
          fallback={
            <EmptyState
              variant="inline"
              icon="film"
              title="Nothing fires it"
              description={`Add a ${props.effect.kind} keyframe to a clip's timeline and pick ${props.effect.name}.`}
            />
          }
        >
          <FiredByList
            label="What fires it"
            firings={firings()}
            onPick={firing =>
              firing.from === 'clip'
                ? void props.pickClip(firing.id)
                : props.pickController(firing.id)
            }
          />
        </Show>
      </InspectorSection>
    </div>
  )
}

/** An effect's identifier, from the ones the project and vanilla declare, or typed. */
function EffectIdentifierField(props: {
  preview: ModelPreviewController
  kind: EffectKind
  value: string
  disabled: boolean
  onCommit: (value: string) => void
}) {
  const choices = createIdentifierChoices(
    () => props.preview,
    () => props.kind,
    kind =>
      props.preview.exposed.identifiersOf(kind === 'particle' ? 'particle' : 'soundDefinition')
  )
  return (
    <IdentifierField
      label={props.kind === 'particle' ? 'Particle identifier' : 'Sound event identifier'}
      placeholder={props.kind === 'particle' ? 'demo:smoke' : 'mob.demo.step'}
      value={props.value}
      choices={choices()}
      disabled={props.disabled}
      emptyLabel="None declared"
      onCommit={props.onCommit}
    />
  )
}
