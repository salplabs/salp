import {
  PARTICLE_CURVE_GRAPH_BOTTOM,
  PARTICLE_CURVE_GRAPH_TOP,
  particleCurveGraphAxisY,
  particleCurveGraphY,
  particleValueIdentity
} from '@salpland/editor-particle'
import { Button, Input, Select, ToolbarButton } from '@salpland/ui'
import { For, Show, untrack } from 'solid-js'
import { createParticleCurveController } from '../../../app/features/particle/runtime/createParticleCurveController'
import { useParticle } from './ParticleContext'
import { ParticleExpression } from './ParticleExpression'
import { ParticleObjectValue, type ValueProps } from './ParticleObjectValue'

const GRID = `M 0 ${PARTICLE_CURVE_GRAPH_TOP} V ${PARTICLE_CURVE_GRAPH_BOTTOM} M 0 ${particleCurveGraphAxisY(1)} H 100 M 0 ${particleCurveGraphAxisY(-1)} H 100 M 25 ${PARTICLE_CURVE_GRAPH_TOP} V ${PARTICLE_CURVE_GRAPH_BOTTOM} M 50 ${PARTICLE_CURVE_GRAPH_TOP} V ${PARTICLE_CURVE_GRAPH_BOTTOM} M 75 ${PARTICLE_CURVE_GRAPH_TOP} V ${PARTICLE_CURVE_GRAPH_BOTTOM}`

export function ParticleCurve(props: ValueProps) {
  const context = useParticle()
  const input = new Proxy({} as Parameters<typeof createParticleCurveController>[0], {
    get(_target, key) {
      return key === 'modelValue'
        ? props.value
        : key === 'fieldKey'
          ? props.identity
          : (props.filePath ?? '')
    }
  })
  const c = untrack(() =>
    createParticleCurveController(input, (event, value) => {
      if (props.readOnly) return
      if (event === 'commit') props.onChange(value)
      else if (event === 'gesture-start') context.studio.document.beginGesture()
      else context.studio.document.endGesture()
    })
  )
  return (
    <div class="space-y-2">
      <For each={c.curves()} keyed={entry => entry.name}>
        {(curve, index) => (
          <section
            aria-label={`Curve ${curve().name}`}
            data-particle-curve={curve().name}
            class="space-y-2 rounded-lg border border-[var(--salp-border)] bg-[var(--salp-surface-muted)]/25 p-2"
          >
            <div class="flex items-center gap-1">
              <Input
                ariaLabel="Curve name"
                size="xs"
                class="min-w-0 flex-1 font-mono"
                value={curve().name}
                readOnly={props.readOnly}
                inputProps={{
                  onBlur: event => c.rename(index(), event.currentTarget.value, curve().name),
                  onKeyDown: event => {
                    if (event.key === 'Enter') event.currentTarget.blur()
                  }
                }}
                onValueChange={() => {}}
              />
              <Select
                ariaLabel="Curve type"
                size="xs"
                class="w-32 shrink-0"
                value={String(curve().value.type ?? 'linear')}
                options={c.curveTypeOptions}
                disabled={props.readOnly}
                onValueChange={value => value && c.update(index(), { type: value }, curve().name)}
              />
              <ToolbarButton
                label={`Remove curve ${curve().name}`}
                tooltip="Remove curve"
                icon="trash-2"
                size="xs"
                disabled={props.readOnly}
                onClick={() => c.remove(index(), curve().name)}
              />
            </div>
            <div class="grid grid-cols-2 gap-1.5">
              <ParticleExpression
                {...props}
                label="Input"
                identity={`${props.identity}/${curve().name}:input`}
                value={curve().value.input ?? 'variable.particle_age / variable.particle_lifetime'}
                onChange={value => c.update(index(), { input: value }, curve().name)}
              />
              <Show when={curve().value.type !== 'bezier_chain'}>
                <ParticleExpression
                  {...props}
                  label="Horizontal range"
                  identity={`${props.identity}/${curve().name}:range`}
                  value={curve().value.horizontal_range ?? 1}
                  onChange={value => c.update(index(), { horizontal_range: value }, curve().name)}
                />
              </Show>
            </div>
            <div class="rounded-md border border-[var(--salp-border)] bg-[var(--salp-surface)] p-1">
              <svg
                class="h-32 w-full touch-none overflow-visible outline-none"
                viewBox="0 0 100 100"
                preserveAspectRatio="none"
                aria-label={`Curve ${curve().name} graph`}
              >
                <path
                  d={GRID}
                  fill="none"
                  stroke="var(--salp-border)"
                  stroke-width="1"
                  vector-effect="non-scaling-stroke"
                  stroke-dasharray="2 3"
                />
                <line
                  x1="0"
                  x2="100"
                  y1={particleCurveGraphAxisY(0)}
                  y2={particleCurveGraphAxisY(0)}
                  stroke="var(--salp-border-accented)"
                  vector-effect="non-scaling-stroke"
                />
                <polyline
                  points={c.curvePoints(curve().value)}
                  fill="none"
                  stroke="var(--salp-accent)"
                  stroke-width="2"
                  stroke-linejoin="round"
                  vector-effect="non-scaling-stroke"
                />
                <For each={c.nodes(curve().value)} keyed={false}>
                  {(node, at) => (
                    <>
                      <For each={c.chainHandles(node(), c.curveExtent(curve().value))}>
                        {handle => (
                          <>
                            <line
                              x1={c.nodeX(node(), at, c.nodes(curve().value).length)}
                              y1={particleCurveGraphY(
                                c.nodeNumber(node()),
                                c.curveExtent(curve().value)
                              )}
                              x2={handle.x}
                              y2={handle.y}
                              stroke="var(--salp-accent)"
                              stroke-opacity="0.5"
                              stroke-dasharray="2 1"
                              vector-effect="non-scaling-stroke"
                            />
                            <circle
                              tabindex="0"
                              role="button"
                              aria-label={`${handle.side} slope handle of node ${at + 1}`}
                              class="cursor-move fill-[var(--salp-surface)] stroke-[var(--salp-accent)] outline-none"
                              cx={handle.x}
                              cy={handle.y}
                              r="1.6"
                              vector-effect="non-scaling-stroke"
                              onPointerDown={event => {
                                if (!props.readOnly)
                                  c.startHandleDrag(index(), at, handle.side, event)
                              }}
                            />
                          </>
                        )}
                      </For>
                      <circle
                        tabindex="0"
                        role="button"
                        aria-label={`Curve ${curve().name} node ${at + 1}: ${c.nodeNumber(node())}`}
                        class="cursor-ns-resize fill-[var(--salp-accent)] stroke-[var(--salp-surface)] outline-none focus:stroke-[var(--salp-text-highlighted)]"
                        cx={c.nodeX(node(), at, c.nodes(curve().value).length)}
                        cy={particleCurveGraphY(c.nodeNumber(node()), c.curveExtent(curve().value))}
                        r="2.4"
                        stroke-width="1"
                        vector-effect="non-scaling-stroke"
                        onPointerDown={event => {
                          if (!props.readOnly) c.startNodeDrag(index(), at, event)
                        }}
                        onKeyDown={event => {
                          if (!props.readOnly) c.onNodeKeydown(event, index(), at)
                        }}
                      />
                    </>
                  )}
                </For>
              </svg>
              <div
                class="flex justify-between px-0.5 font-mono text-4xs text-[var(--salp-text-dimmed)]"
                aria-hidden="true"
              >
                <span>0</span>
                <span>{`input → ${String(curve().value.horizontal_range ?? 1)}`}</span>
              </div>
            </div>
            <div class="space-y-1">
              <For each={c.nodes(curve().value)} keyed={false}>
                {(node, at) => (
                  <div class="flex min-w-0 items-start gap-1">
                    <span class="mt-1.5 w-5 shrink-0 text-center font-mono text-3xs text-[var(--salp-text-muted)]">
                      {at}
                    </span>
                    <div class="min-w-0 flex-1">
                      <Show
                        when={typeof node() === 'number' || typeof node() === 'string'}
                        fallback={
                          <ParticleObjectValue
                            {...props}
                            label={`Node ${at + 1}`}
                            identity={`${props.identity}/${curve().name}/${at}`}
                            value={node()}
                            onChange={value =>
                              c.updateNodeValue(
                                index(),
                                at,
                                value,
                                curve().name,
                                particleValueIdentity(node())
                              )
                            }
                          />
                        }
                      >
                        <ParticleExpression
                          {...props}
                          label={`Node ${at + 1}`}
                          identity={`${props.identity}/${curve().name}/${at}`}
                          value={node()}
                          onChange={value =>
                            c.updateNodeValue(
                              index(),
                              at,
                              value,
                              curve().name,
                              particleValueIdentity(node())
                            )
                          }
                        />
                      </Show>
                    </div>
                    <ToolbarButton
                      label={`Remove curve node ${at + 1}`}
                      tooltip="Remove node"
                      icon="x"
                      size="xs"
                      disabled={props.readOnly || c.nodes(curve().value).length <= 2}
                      onClick={() =>
                        c.removeNode(index(), at, curve().name, particleValueIdentity(node()))
                      }
                    />
                  </div>
                )}
              </For>
              <Button
                label="Add node"
                icon="plus"
                size="xs"
                variant="ghost"
                disabled={props.readOnly}
                onClick={() => c.addNode(index())}
              />
            </div>
          </section>
        )}
      </For>
      <Button
        label="Add curve"
        icon="plus"
        size="xs"
        variant="soft"
        disabled={props.readOnly}
        onClick={c.add}
      />
    </div>
  )
}
