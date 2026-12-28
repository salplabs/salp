import { For, Show, untrack } from 'solid-js'
import { Button, classes, Icon } from '@salpland/ui'
import {
  shortIdentifier,
  structureLocation
} from '../../../../app/features/structure/jigsaw/jigsawModel'
import { ConnectorSetup } from './ConnectorSetup'
import { JigsawNote, JigsawNumber, JigsawSection, JigsawSelect } from './JigsawFields'
import {
  checkMessage,
  selectedElement,
  selectedPool,
  selectedTemplate,
  templateItems,
  type InspectorScope
} from './inspectorModel'

export function PieceInspector(props: { scope: InspectorScope }) {
  const scope = untrack(() => props.scope),
    e = scope.editor
  const pool = () => selectedPool(e),
    element = () => selectedElement(e),
    template = () => selectedTemplate(e)
  const path = () => e.selectionTemplate(e.selection[0]())
  const percent = () =>
    pool() && element() ? Math.round((e.model()?.share(pool()!, element()!) ?? 0) * 100) : 0
  const update = (field: string[], value: unknown, label: string) => {
    if (pool() && element())
      scope.write(() => e.updateElement(pool()!.identifier, element()!.index, field, value, label))
  }
  const connectorIcon = (status: string) =>
    status === 'ok' ? 'plug-zap' : status === 'receiver' ? 'plug' : 'unplug'
  return (
    <>
      <Show when={path()}>
        {value => (
          <div class="px-3 pt-1 pb-2">
            <Button
              size="sm"
              variant="soft"
              icon="hammer"
              class="w-full"
              onClick={() => scope.onOpen(value())}
            >
              Edit blocks
            </Button>
          </div>
        )}
      </Show>
      <Show when={template()?.connectors.length ? template()! : null}>
        {current => <ConnectorSetup scope={scope} template={current()} />}
      </Show>
      <Show when={element() && pool()}>
        <JigsawSection
          scope={scope}
          label="In its pool"
          icon="boxes"
          meta={`${shortIdentifier(pool()!.identifier)}, ${percent()}% of draws`}
        >
          <JigsawNumber
            label="Weight"
            value={element()!.weight}
            min={0}
            disabled={e.busy[0]()}
            onCommit={value => {
              if (value !== null) update(['weight'], Math.max(0, value), 'piece weight')
            }}
          />
          <Show when={element()!.kind === 'single'}>
            <JigsawSelect
              label="Structure file"
              value={element()?.structurePath ?? null}
              options={templateItems(e)}
              disabled={e.busy[0]()}
              onValueChange={value => {
                if (value)
                  update(
                    ['element', 'location'],
                    structureLocation(value, e.model()!.behaviorPackRoot),
                    'structure file'
                  )
              }}
            />
            <JigsawSelect
              label="Projection"
              description="Terrain matching bends the piece to the ground, like village paths."
              value={element()?.terrainMatching ? 'terrain_matching' : 'rigid'}
              options={[
                { label: 'Rigid', value: 'rigid' },
                { label: 'Terrain matching', value: 'terrain_matching' }
              ]}
              disabled={e.busy[0]()}
              onValueChange={value => {
                if (value) update(['element', 'projection'], value, 'projection')
              }}
            />
            <JigsawSelect
              label="Processors"
              description="Randomly replace blocks, for example to add moss or cracks."
              placeholder="None"
              clearable
              value={element()?.processors ?? null}
              options={(e.model()?.graph.processors ?? []).map(list => ({
                label: list.identifier,
                value: list.identifier
              }))}
              disabled={e.busy[0]()}
              onValueChange={value =>
                update(['element', 'processors'], value || undefined, 'processors')
              }
            />
          </Show>
          <Button
            size="xs"
            variant="soft"
            tone="danger"
            icon="trash-2"
            disabled={e.busy[0]()}
            onClick={() => scope.write(() => e.removeElement(pool()!.identifier, element()!.index))}
          >
            Remove from pool
          </Button>
        </JigsawSection>
      </Show>
      <Show when={template()}>
        <JigsawSection
          scope={scope}
          label="Connectors"
          icon="plug"
          meta={String(template()!.connectors.length)}
        >
          <Show
            when={template()!.connectors.length}
            fallback={
              <JigsawNote>
                No jigsaw blocks yet. Choose Edit blocks and put a Jigsaw block into every opening.
                Then come back to connect them.
              </JigsawNote>
            }
          >
            <For each={template()!.connectors} keyed={entry => entry.position.join(',')}>
              {entry => (
                <button
                  type="button"
                  class="flex w-full cursor-pointer items-center gap-2 rounded-md px-1 py-1 text-left hover:bg-[var(--salp-state-hover)]"
                  onClick={() => {
                    if (scope.isCurrent() && path())
                      e.select({ kind: 'connector', template: path()!, position: entry().position })
                  }}
                >
                  <Icon
                    name={connectorIcon(e.model()!.checkConnector(entry()).status)}
                    class={classes({
                      'text-[var(--salp-success)]':
                        checkMessage(e.model()!.checkConnector(entry())).tone === 'success',
                      'text-[var(--salp-warning)]':
                        checkMessage(e.model()!.checkConnector(entry())).tone === 'warning',
                      'text-[var(--salp-danger)]':
                        checkMessage(e.model()!.checkConnector(entry())).tone === 'danger'
                    })}
                  />
                  <span class="min-w-0 flex-1">
                    <span class="block truncate">{entry().data.name || 'Unnamed'}</span>
                    <span class="block truncate text-3xs text-[var(--salp-text-muted)]">
                      {entry().facing[0]!.toUpperCase() + entry().facing.slice(1)}
                      <Show when={entry().data.targetPool}>
                        {` → ${entry().data.target || '?'} in ${shortIdentifier(entry().data.targetPool)}`}
                      </Show>
                    </span>
                  </span>
                </button>
              )}
            </For>
          </Show>
        </JigsawSection>
      </Show>
    </>
  )
}
