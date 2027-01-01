import {
  PARTICLE_SECTIONS,
  particleSettingPointer,
  type ParticleSectionDefinition
} from '@salplabs/editor-particle'
import { uniqueKey } from '@salplabs/json-source'
import { Badge, Button, InspectorSection, Menu, ToolbarButton, classes } from '@salplabs/ui'
import { Dynamic } from '@solidjs/web'
import { For, Show } from 'solid-js'
import { useParticle } from './ParticleContext'
import { ParticleCurve } from './ParticleCurve'
import { useValueProps } from './ParticleFields'
import { ParticleUsers } from './ParticleUsers'
import { PARTICLE_SECTION_BODIES } from './ParticleSections'

const CURVES = '/particle_effect/curves'

/**
 * The effect in the order a particle lives it. Every section says what it does
 * on its title line, so a closed Recipe reads as a description of the effect.
 */
export function ParticleRecipe() {
  const document = useParticle().studio.document
  return (
    <Show
      when={document.effect()}
      fallback={
        <p class="p-3 text-2xs text-[var(--salp-text-muted)]">
          The particle source cannot be read. Fix it in the source to edit it here.
        </p>
      }
    >
      <div role="group" aria-label="Particle recipe" class="min-h-0 flex-1 overflow-y-auto">
        <For each={PARTICLE_SECTIONS}>{section => <RecipeSection definition={section} />}</For>
        <CurvesSection />
        <ParticleUsers />
        <Show when={document.effect()?.unknownComponents.length}>
          <p class="px-3 py-2 text-3xs leading-4 text-[var(--salp-text-muted)]">
            {`Kept as they are: ${document
              .effect()!
              .unknownComponents.map(name => name.replace(/^minecraft:/, ''))
              .join(', ')}.`}
          </p>
        </Show>
      </div>
    </Show>
  )
}

function RecipeSection(props: { definition: ParticleSectionDefinition }) {
  const context = useParticle()
  const studio = context.studio
  const document = studio.document
  const id = props.definition.id
  const state = () => document.effect()?.sections.find(section => section.id === id)
  const problems = () => studio.problemsAt(id).filter(problem => problem.severity !== 'info')
  /** Problems with a value are shown at that value. */
  const general = () => problems().filter(problem => !problem.id.startsWith('field:'))
  const addable = () =>
    props.definition.settings.filter(
      setting => document.value(particleSettingPointer(setting)) === undefined
    )
  return (
    <InspectorSection
      label={props.definition.label}
      icon={props.definition.icon}
      meta={state()?.summary}
      density="dense"
      collapsible
      open={studio.openSections[id]}
      onOpenChange={open => studio.setSectionOpen(id, open)}
      actions={
        <>
          <Show when={problems().length}>
            <Badge
              shape="dot"
              tone={problems().some(problem => problem.severity === 'error') ? 'danger' : 'warning'}
              aria-label={`${problems().length} problem${problems().length === 1 ? '' : 's'}`}
            />
          </Show>
          <Show when={addable().length}>
            <Menu
              ariaLabel={`Add to ${props.definition.label.toLowerCase()}`}
              disabled={context.readOnly()}
              groups={[
                addable().map(setting => ({
                  id: setting.id,
                  label: setting.label,
                  onSelect: () =>
                    void document
                      .edit({ kind: 'addSetting', setting: setting.id })
                      .then(added => added && studio.setSectionOpen(id, true))
                }))
              ]}
              renderTrigger={attributes => (
                <ToolbarButton
                  {...attributes}
                  label={`Add to ${props.definition.label.toLowerCase()}`}
                  tooltip="Add"
                  icon="plus"
                  size="xs"
                />
              )}
            />
          </Show>
        </>
      }
    >
      <For each={general()} keyed={problem => problem.id}>
        {problem => (
          <p
            role={problem().severity === 'error' ? 'alert' : 'status'}
            class={classes(
              'text-2xs',
              problem().severity === 'error'
                ? 'text-[var(--salp-danger)]'
                : 'text-[var(--salp-warning)]'
            )}
          >
            {problem().message}
          </p>
        )}
      </For>
      <Dynamic component={PARTICLE_SECTION_BODIES[id]} />
    </InspectorSection>
  )
}

/** Named curves values can follow; most are written by Over life. */
function CurvesSection() {
  const context = useParticle()
  const studio = context.studio
  const document = studio.document
  const leaf = useValueProps(CURVES, 'Curves')
  const names = () => document.effect()?.curves.map(curve => curve.name) ?? []
  function add() {
    const key = uniqueKey(
      'variable.curve',
      candidate => document.curveKeys().includes(candidate),
      attempt => `_${attempt + 1}`
    )
    void document
      .write(`${CURVES}/${key}`, {
        type: 'linear',
        input: 'v.particle_age',
        horizontal_range: 'v.particle_lifetime',
        nodes: [0, 1]
      })
      .then(added => added && studio.curvesOpen[1](true))
  }
  return (
    <InspectorSection
      label="Curves"
      icon="spline"
      meta={names().join(', ') || 'None'}
      density="dense"
      collapsible
      open={studio.curvesOpen[0]()}
      onOpenChange={open => studio.curvesOpen[1](open)}
      actions={
        <ToolbarButton
          label="Add curve"
          tooltip="Add"
          icon="plus"
          size="xs"
          disabled={context.readOnly()}
          onClick={add}
        />
      }
    >
      <Show
        when={names().length}
        fallback={
          <p class="text-2xs text-[var(--salp-text-muted)]">
            A curve is a named value over time that any Molang field can use.
          </p>
        }
      >
        <ParticleCurve
          {...leaf}
          value={document.value(CURVES) ?? {}}
          onChange={value => void document.write(CURVES, value)}
        />
      </Show>
    </InspectorSection>
  )
}

/** Buttons beside the panel's title: other views and the source. */
export function ParticleRecipeActions() {
  const context = useParticle()
  const studio = context.studio
  const back = () => studio.view() !== 'recipe'
  return (
    <Show
      when={!back()}
      fallback={
        <Button
          label="Recipe"
          icon="arrow-left"
          size="xs"
          variant="ghost"
          onClick={() => studio.show('recipe')}
        />
      }
    >
      <Show when={studio.problemCount()}>
        {count => (
          <Button
            label={String(count())}
            aria-label={`${count()} problem${count() === 1 ? '' : 's'}`}
            icon="circle-alert"
            size="xs"
            variant="ghost"
            tone={
              studio.problems().some(problem => problem.severity === 'error') ? 'danger' : 'warning'
            }
            onClick={() => studio.show('problems')}
          />
        )}
      </Show>
      <ToolbarButton
        label="Start from a template"
        tooltip="Templates"
        icon="wand-sparkles"
        size="xs"
        disabled={context.readOnly()}
        onClick={() => studio.show('start')}
      />
      <ToolbarButton label="Open source" icon="file-code-2" size="xs" onClick={studio.openSource} />
    </Show>
  )
}
