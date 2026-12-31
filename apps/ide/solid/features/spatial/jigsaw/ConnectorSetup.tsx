import { createMemo, createSignal, Show, untrack } from 'solid-js'
import { Button } from '@salplabs/ui'
import {
  JigsawCombobox,
  JigsawNote,
  JigsawSection,
  PoolField,
  TurnsIntoField
} from './JigsawFields'
import { connectorName, selectedPool, type InspectorScope } from './inspectorModel'
import type { JigsawGraphTemplate } from '@salplabs/ide-runtime/protocol'

/**
 * All connectors of a piece at once. Most pieces join the same way on every
 * side: one pool to continue with, and one name every connector shares.
 */
export function ConnectorSetup(props: { scope: InspectorScope; template: JigsawGraphTemplate }) {
  const scope = untrack(() => props.scope),
    e = scope.editor
  const count = () => props.template.connectors.length
  const unset = () =>
    props.template.connectors.filter(
      connector => e.model()?.checkConnector(connector).status === 'unset'
    ).length
  const defaults = createMemo(() => {
    const found = e.model()!.connectorDefaults(props.template)
    const own = props.template.connectors.find(connector => connector.data.targetPool)
    const inside = selectedPool(e)?.identifier
    const startPool = e.structure()?.startPool
    return {
      // A piece usually continues with its own pool; the start piece needs another one.
      pool: own?.data.targetPool ?? (inside && inside !== startPool ? inside : ''),
      name: found.name || `${e.namespace()}:door`,
      finalState: found.finalState || 'minecraft:air'
    }
  })
  const [pool, setPool] = createSignal<string | null>(null)
  const [name, setName] = createSignal<string | null>(null)
  const [finalState, setFinalState] = createSignal<string | null>(null)
  const values = () => ({
    pool: pool() ?? defaults().pool,
    name: name() ?? defaults().name,
    finalState: finalState() ?? defaults().finalState
  })
  const apply = () => {
    const { pool, name, finalState } = values()
    scope.write(() =>
      e.updateConnectors(
        props.template.path,
        props.template.connectors.map(connector => connector.position),
        { name, targetPool: pool, target: pool ? name : '', finalState },
        'connectors'
      )
    )
  }
  return (
    <JigsawSection
      scope={scope}
      label={count() === 1 ? 'Set up the connector' : `Set up all ${count()} connectors`}
      icon="wand-sparkles"
      defaultOpen={untrack(unset) > 0}
      description="Pieces join where two connectors have the same name."
    >
      <PoolField
        scope={scope}
        label="Continue with"
        value={values().pool}
        description={
          values().pool
            ? 'The next piece comes from this pool.'
            : 'Nothing: this piece is an end. Choose a pool to grow further.'
        }
        clearable
        disabled={e.busy[0]()}
        onPick={setPool}
      />
      <JigsawCombobox
        label="Connector name"
        value={values().name}
        options={[...new Set([...(e.model()?.wantedNames() ?? []), values().name])]}
        disabled={e.busy[0]()}
        onCommit={value => setName(connectorName(e, value) || null)}
      />
      <TurnsIntoField
        scope={scope}
        value={values().finalState}
        disabled={e.busy[0]()}
        onCommit={setFinalState}
      />
      <Button
        size="sm"
        tone={unset() ? 'primary' : undefined}
        class="w-full"
        disabled={e.busy[0]()}
        onClick={apply}
      >
        {count() === 1 ? 'Apply' : `Apply to all ${count()}`}
      </Button>
      <Show when={unset() && unset() < count()}>
        <JigsawNote>
          {`${count() - unset()} already set up; applying changes those too.`}
        </JigsawNote>
      </Show>
    </JigsawSection>
  )
}
