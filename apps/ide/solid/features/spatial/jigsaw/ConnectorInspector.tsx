import { Show, untrack } from 'solid-js'
import { Button, classes, Icon, SegmentedControl } from '@salplabs/ui'
import type {
  FaceDirection,
  JigsawConnectorData,
  JigsawConnectorPatch
} from '@salplabs/ide-runtime/protocol'
import {
  shortIdentifier,
  templateLabel
} from '../../../../app/features/structure/jigsaw/jigsawModel'
import {
  JigsawCombobox,
  JigsawNote,
  JigsawNumber,
  JigsawSection,
  JigsawSelect,
  PoolField,
  TurnsIntoField
} from './JigsawFields'
import {
  checkMessage,
  connectorName,
  selectedConnector,
  type InspectorScope
} from './inspectorModel'

const FACINGS: { label: string; value: FaceDirection; icon: string }[] = [
  { label: 'North', value: 'north', icon: 'arrow-up' },
  { label: 'East', value: 'east', icon: 'arrow-right' },
  { label: 'South', value: 'south', icon: 'arrow-down' },
  { label: 'West', value: 'west', icon: 'arrow-left' },
  { label: 'Up', value: 'up', icon: 'arrow-up-to-line' },
  { label: 'Down', value: 'down', icon: 'arrow-down-to-line' }
]
export function ConnectorInspector(props: { scope: InspectorScope }) {
  const scope = untrack(() => props.scope),
    e = scope.editor
  const connector = () => selectedConnector(e)!
  const selection = () => {
    const current = e.selection[0]()
    return current?.kind === 'connector' ? current : null
  }
  const vertical = () => connector().facing === 'up' || connector().facing === 'down'
  const check = () => checkMessage(e.model()?.checkConnector(connector()))
  /** The piece's connectors that are set up differently from this one. */
  const others = () => {
    const own = connector().data
    return (e.model()?.templates.get(selection()?.template ?? '')?.connectors ?? [])
      .filter(({ data }) =>
        (['name', 'target', 'targetPool', 'finalState'] as const).some(
          field => data[field] !== own[field]
        )
      )
      .map(entry => entry.position)
  }
  const update = (patch: JigsawConnectorPatch, label: string) => {
    const current = connector(),
      selected = selection()
    if (
      !selected ||
      !Object.entries(patch).some(([key, value]) =>
        key === 'facing'
          ? current.facing !== value
          : key === 'rotation'
            ? current.rotation !== value
            : current.data[key as keyof JigsawConnectorData] !== value
      )
    )
      return
    scope.write(() => e.updateConnector(selected.template, selected.position, patch, label))
  }
  return (
    <>
      <div class="space-y-1.5 px-3 pb-2">
        <Button
          size="xs"
          variant="link"
          icon="box"
          onClick={() => {
            if (scope.isCurrent() && selection())
              e.select({ kind: 'template', path: selection()!.template })
          }}
        >
          {templateLabel(selection()?.template)} · {connector().position.join(', ')}
        </Button>
        <Show when={check().text}>
          <p class="flex items-start gap-1.5 text-2xs">
            <Icon
              size="sm"
              name={
                check().tone === 'success'
                  ? 'plug-zap'
                  : check().tone === 'default'
                    ? 'plug'
                    : 'triangle-alert'
              }
              class={classes({
                'text-[var(--salp-success)]': check().tone === 'success',
                'text-[var(--salp-warning)]': check().tone === 'warning',
                'text-[var(--salp-danger)]': check().tone === 'danger'
              })}
            />
            {check().text}
          </p>
        </Show>
      </div>
      <JigsawSection
        scope={scope}
        label="Next piece"
        icon="plug-zap"
        meta={shortIdentifier(connector().data.targetPool) || 'None'}
      >
        <PoolField
          scope={scope}
          label="Target pool"
          description="Pick the next piece from this pool. Leave empty to only receive pieces."
          placeholder="None (receive only)"
          clearable
          value={connector().data.targetPool}
          disabled={e.busy[0]()}
          onPick={value => {
            const offered = value ? (e.model()?.offeredNames(value) ?? []) : []
            const { target } = connector().data
            // A pool whose pieces share one name leaves nothing to choose.
            update(
              {
                targetPool: value,
                ...(offered.length === 1 && !offered.includes(target)
                  ? { target: offered[0]! }
                  : {})
              },
              'target pool'
            )
          }}
        />
        <JigsawCombobox
          clearable
          placeholder={`${e.namespace()}:door`}
          label="Target name"
          value={connector().data.target}
          options={
            connector().data.targetPool
              ? (e.model()?.offeredNames(connector().data.targetPool) ?? [])
              : []
          }
          description="The connector on the new piece that joins this one."
          disabled={e.busy[0]() || !connector().data.targetPool}
          onCommit={value => update({ target: connectorName(e, value) }, 'target name')}
        />
      </JigsawSection>
      <JigsawSection
        scope={scope}
        label="This connector"
        icon="plug"
        meta={shortIdentifier(connector().data.name) || 'Unnamed'}
      >
        <JigsawNote>
          Direction: the side of the piece this connector points out of. A new piece attaches on
          that side.
        </JigsawNote>
        <SegmentedControl
          label="Connector direction"
          value={connector().facing}
          options={FACINGS}
          disabled={e.busy[0]()}
          onValueChange={value => update({ facing: value }, 'connector direction')}
        />
        <Show when={vertical()}>
          <JigsawNote>
            Rotation turns an up/down connector around its axis. With an aligned joint, attached
            pieces follow it.
          </JigsawNote>
          <SegmentedControl
            label="Connector rotation"
            value={String(connector().rotation)}
            options={[0, 1, 2, 3].map(turn => ({ label: `${turn * 90}°`, value: String(turn) }))}
            disabled={e.busy[0]()}
            onValueChange={value => update({ rotation: Number(value) }, 'connector rotation')}
          />
        </Show>
        <JigsawCombobox
          clearable
          placeholder={`${e.namespace()}:door`}
          label="Name"
          value={connector().data.name}
          options={e.model()?.wantedNames() ?? []}
          description="Other connectors attach here when they target this name."
          disabled={e.busy[0]()}
          onCommit={value => update({ name: connectorName(e, value) }, 'connector name')}
        />
        <TurnsIntoField
          scope={scope}
          value={connector().data.finalState}
          disabled={e.busy[0]()}
          onCommit={value => update({ finalState: value }, 'turns into')}
        />
        <Show when={vertical()}>
          <JigsawSelect
            label="Joint"
            description="Rollable lets the attached piece rotate freely."
            value={connector().data.joint || 'rollable'}
            options={[
              { label: 'Rollable', value: 'rollable' },
              { label: 'Aligned', value: 'aligned' }
            ]}
            disabled={e.busy[0]()}
            onValueChange={value => {
              if (value) update({ joint: value }, 'joint')
            }}
          />
        </Show>
        <JigsawNumber
          label="Selection priority"
          value={connector().data.selectionPriority}
          description="Higher runs first"
          disabled={e.busy[0]()}
          onCommit={value => {
            if (value !== null) update({ selectionPriority: value }, 'selection priority')
          }}
        />
        <JigsawNumber
          label="Placement priority"
          value={connector().data.placementPriority}
          description="Higher is tried first"
          disabled={e.busy[0]()}
          onCommit={value => {
            if (value !== null) update({ placementPriority: value }, 'placement priority')
          }}
        />
      </JigsawSection>
      <div class="flex flex-wrap gap-1 p-3">
        <Show when={others().length}>
          <Button
            size="xs"
            variant="soft"
            icon="copy"
            disabled={e.busy[0]()}
            onClick={() => {
              const selected = selection()
              const { name, target, targetPool, finalState } = connector().data
              if (selected)
                scope.write(() =>
                  e.updateConnectors(
                    selected.template,
                    others(),
                    { name, target, targetPool, finalState },
                    'connectors'
                  )
                )
            }}
          >
            {`Copy to the other ${others().length === 1 ? 'connector' : others().length}`}
          </Button>
        </Show>
        <Button
          size="xs"
          variant="soft"
          icon="hammer"
          onClick={() => {
            const selected = selection()
            if (selected) scope.onOpen(selected.template)
          }}
        >
          Edit blocks
        </Button>
        <Show
          when={connector().data.targetPool && e.model()?.pools.has(connector().data.targetPool)}
        >
          <Button
            size="xs"
            variant="soft"
            icon="arrow-right"
            onClick={() => {
              if (scope.isCurrent())
                e.select({ kind: 'pool', identifier: connector().data.targetPool })
            }}
          >
            Target pool
          </Button>
        </Show>
      </div>
    </>
  )
}
