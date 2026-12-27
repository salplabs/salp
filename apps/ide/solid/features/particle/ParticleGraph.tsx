import { Button, NumberScrubField, SegmentedControl, Select } from '@salpland/ui'
import { Show, untrack } from 'solid-js'
import { createCurveGraph } from '../../../app/features/shared/curveGraph/createCurveGraph'
import { CurveGraphView } from '../studio/CurveGraphView'
import { useParticle } from './ParticleContext'

const percent = (share: number) => `${Number((share * 100).toFixed(1))}%`

/** One value from birth to death as a large curve, like Model Studio's graph editor. */
export function ParticleGraph() {
  const context = useParticle()
  const curves = context.studio.curves
  const view = untrack(() => createCurveGraph(curves.graph))
  const note = () => {
    const shared = curves.shared()
    if (shared > 0 && !curves.target()?.pointers.length)
      return `${shared} ${shared === 1 ? 'formula reads' : 'formulas read'} this curve.`
    if (shared > 0)
      return `${shared} other ${shared === 1 ? 'value follows' : 'values follow'} this curve and change with it.`
    if (curves.curve() && curves.curve()!.type !== 'bezier')
      return 'These keys are evenly spaced. Choose Bézier to place them freely; adding a key does it for you.'
    return 'Double-click to add a key · Delete removes it · drag a handle to bend the curve'
  }
  return (
    <div class="flex min-h-0 flex-1 flex-col gap-1 p-2">
      <div class="flex flex-wrap items-center gap-1.5 text-2xs">
        <Show when={curves.target()}>
          {target => (
            <Select
              ariaLabel="Value"
              size="xs"
              value={target().id}
              options={curves.targets().map(entry => ({ value: entry.id, label: entry.label }))}
              onValueChange={id => id && curves.select(id)}
            />
          )}
        </Show>
        <Show when={curves.curve()}>
          {curve => (
            <div class="shrink-0">
              <SegmentedControl
                label="Curve type"
                value={curve().type}
                options={[
                  { value: 'linear', label: 'Linear' },
                  { value: 'smooth', label: 'Smooth' },
                  { value: 'bezier', label: 'Bézier' }
                ]}
                disabled={context.readOnly()}
                onValueChange={curves.setType}
              />
            </div>
          )}
        </Show>
        <Show when={curves.selected()}>
          {pick => (
            <>
              <NumberScrubField
                ariaLabel="Key position"
                class="w-20"
                value={Number((pick().key.time * 100).toFixed(1))}
                min={0}
                max={100}
                step={1}
                unit="%"
                readOnly={
                  context.readOnly() || curves.graph.fixedTime?.(curves.graph.keys[pick().index]!)
                }
                onValueChange={value =>
                  curves.commitKey({ from: pick().key.time, to: value / 100 })
                }
              />
              <NumberScrubField
                ariaLabel="Key value"
                class="w-24"
                value={Number(pick().key.value.toFixed(3))}
                step={0.05}
                readOnly={context.readOnly()}
                onValueChange={value =>
                  curves.commitKey({ from: pick().key.time, to: pick().key.time, value })
                }
              />
              <Show when={curves.curve()?.type === 'bezier'}>
                <Button
                  label={curves.linked(pick().key) ? 'Unlink handles' : 'Link handles'}
                  size="xs"
                  variant="ghost"
                  disabled={context.readOnly()}
                  onClick={() => curves.setLinked(!curves.linked(pick().key))}
                />
              </Show>
            </>
          )}
        </Show>
      </div>
      <CurveGraphView
        graph={curves.graph}
        view={view}
        ariaLabel={`${curves.target()?.label ?? 'Value'} over life`}
        formatTime={percent}
        empty={
          curves.curve() ? undefined : (
            <div class="grid h-full place-content-center justify-items-center gap-2 p-3 text-center text-xs text-[var(--salp-text-muted)]">
              <Show
                when={curves.target()}
                fallback={
                  <>
                    <p>Nothing changes over a particle's life yet.</p>
                    <Button
                      label="Change size over life"
                      size="xs"
                      variant="soft"
                      disabled={context.readOnly()}
                      onClick={() => void curves.sizeOverLife()}
                    />
                  </>
                }
              >
                <p>This curve uses Molang or jumps at a key. Edit it under Curves in the Recipe.</p>
              </Show>
            </div>
          )
        }
      />
      <Show when={curves.curve()}>
        <p class="text-3xs text-[var(--salp-text-dimmed)]">{note()}</p>
      </Show>
    </div>
  )
}
