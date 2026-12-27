import { action, createMemo, createSignal, Show } from 'solid-js'
import {
  Badge,
  Button,
  IssueList,
  LoadingState,
  Input,
  OutlineNav,
  OutlineSection,
  Select,
  Tree,
  TreeRow
} from '@salpland/ui'
import {
  cssColor,
  poolColor,
  selectionKey,
  shortIdentifier,
  type JigsawSelection
} from '../../../../app/features/structure/jigsaw/jigsawModel'
import type { JigsawEditor } from '../../../../app/features/structure/jigsaw/createJigsawEditor'
import { RARITY_PRESETS, toIdentifier } from '../../../../app/features/structure/jigsaw/jigsawSetup'
import { share } from '../../../../app/features/structure/jigsaw/poolAliases'
import { RaritySelect } from './JigsawStart'
import { elementIcon, elementLabel } from './inspectorModel'

type Row = {
  id: string
  label: string
  hint?: string
  icon: string
  depth: number
  selection: JigsawSelection
  color?: string
  /** Quiet facts at the end of the row. */
  facts: string[]
  start?: boolean
  problem?: string
  missing?: boolean
}

/** What keeps the structure from generating as set up, with fixes. */
export function JigsawProblems(props: { editor: JigsawEditor; onInspect(): void }) {
  const e = props.editor
  return (
    <div class="p-3">
      <IssueList
        ariaLabel="Jigsaw problems"
        items={e.issues().map((issue, index) => ({
          id: `${index}:${issue.message}`,
          severity: issue.severity,
          message: issue.message,
          onSelect: () => {
            e.select(issue.select)
            props.onInspect()
          },
          actionLabel: issue.fix?.label,
          actionIcon: issue.fix ? 'wand-sparkles' : undefined,
          actionDisabled: e.busy[0](),
          onAction: issue.fix
            ? () => {
                void e.applyFix(issue.fix!)
                // The new pool is selected and still needs pieces.
                if (issue.fix!.kind === 'create-pool') props.onInspect()
              }
            : undefined
        }))}
      />
    </div>
  )
}

const RootKind = (props: { children: string }) => (
  <span class="shrink-0 text-3xs text-[var(--salp-text-dimmed)]">{props.children}</span>
)

/** Everything the structure is made of. Picking something shows it in the inspector. */
export function JigsawOutline(props: {
  editor: JigsawEditor
  readonly: boolean
  onInspect(): void
}) {
  const e = props.editor
  const [other, setOther] = createSignal(false),
    [creating, setCreating] = createSignal(false),
    [draft, setDraft] = createSignal(''),
    [rarity, setRarity] = createSignal('uncommon')
  const [focused, setFocused] = createSignal<string | null>(null)
  const [collapsed, setCollapsed] = createSignal(new Set<string>())
  const choose = (selection: JigsawSelection) => {
    e.select(selection)
    props.onInspect()
  }
  const usedPools = () => e.structure()?.pools ?? []
  const others = () =>
    e.model()?.graph.pools.filter(pool => !usedPools().includes(pool.identifier)) ?? []
  /** A selected pool is listed even while nothing uses it, as a new one is. */
  const selectedOther = createMemo(() => {
    const selection = e.selection[0]()
    const identifier =
      selection?.kind === 'pool'
        ? selection.identifier
        : selection?.kind === 'element'
          ? selection.pool
          : null
    return others().find(pool => pool.identifier === identifier)?.identifier
  })
  /** How many pools the toggle adds. */
  const hidden = () => others().length - (selectedOther() ? 1 : 0)
  const rows = createMemo(() => {
    const rows: Row[] = [],
      model = e.model()
    if (!model) return rows
    for (const identifier of [
      ...usedPools(),
      ...(other()
        ? others().map(pool => pool.identifier)
        : [selectedOther()].filter(id => id !== undefined))
    ]) {
      const pool = model.pools.get(identifier)
      const start = model
        .resolvePoolIdentifiers(e.structure()?.startPool ?? '')
        .includes(identifier)
      rows.push({
        id: `pool:${identifier}`,
        label: identifier,
        icon: pool ? 'boxes' : 'circle-help',
        depth: 0,
        selection: { kind: 'pool', identifier },
        color: cssColor(poolColor(identifier)),
        facts: [],
        start,
        problem: pool ? undefined : 'Missing pool',
        missing: !pool
      })
      if (!pool || collapsed().has(identifier)) continue
      for (const element of pool.elements) {
        const template = element.structurePath
          ? model.templates.get(element.structurePath)
          : undefined
        const broken = (template?.connectors ?? []).filter(connector => {
          const { status } = model.checkConnector(connector)
          return status === 'missing-pool' || status === 'no-match'
        }).length
        const placed = e
          .pieces()
          .filter(piece => piece.pool === identifier && piece.element === element.index).length
        rows.push({
          id: `element:${identifier}:${element.index}`,
          label: elementLabel(element),
          hint: element.structurePath ?? undefined,
          icon: elementIcon(element),
          depth: 1,
          selection: { kind: 'element', pool: identifier, index: element.index },
          color: cssColor(poolColor(identifier)),
          facts: [...(placed ? [`×${placed}`] : []), `${share(element.weight, pool.elements)}%`],
          problem:
            element.structurePath && !template
              ? 'Missing structure file'
              : broken
                ? `${broken} connector${broken === 1 ? '' : 's'} cannot connect`
                : undefined
        })
      }
    }
    return rows
  })
  const createPool = action(function* () {
    const identifier = toIdentifier(draft(), e.namespace())
    if (!identifier) return
    const path: string | undefined = yield e.createPool(identifier)
    if (path) {
      setCreating(false)
      setDraft('')
      props.onInspect()
    }
  })
  const locked = () => props.readonly || e.busy[0]()
  const place = async () => {
    const preset = RARITY_PRESETS.find(entry => entry.id === rarity())
    if (preset && (await e.placeInWorld(preset))) props.onInspect()
  }
  const expand = (row: Row, open: boolean) => {
    if (row.selection.kind !== 'pool') return
    const id = row.selection.identifier
    setCollapsed(previous => {
      const next = new Set(previous)
      if (open) next.delete(id)
      else next.add(id)
      return next
    })
  }
  const roots = () => {
    const structure = e.structure()
    return [
      ...(structure
        ? [
            {
              id: selectionKey({ kind: 'structure', path: structure.path }),
              label: shortIdentifier(structure.identifier),
              icon: 'puzzle',
              iconTone: 'muted' as const,
              trailing: <RootKind>structure</RootKind>,
              selection: { kind: 'structure', path: structure.path } as const
            }
          ]
        : []),
      ...e.structureSets().map(set => ({
        id: selectionKey({ kind: 'set', path: set.path }),
        label: shortIdentifier(set.identifier),
        icon: 'map',
        iconTone: 'muted' as const,
        trailing: <RootKind>where it spawns</RootKind>,
        selection: { kind: 'set', path: set.path } as const
      }))
    ]
  }
  return (
    <Show when={e.model()} fallback={<LoadingState label="Reading jigsaw pieces" />}>
      <div class="flex min-h-0 flex-1 flex-col gap-3 pb-2">
        <div class="shrink-0 space-y-2 px-2">
          <OutlineNav
            ariaLabel="Structure and where it spawns"
            groups={[{ id: 'roots', items: roots() }]}
            value={e.selectionKey() || null}
            onValueChange={id => {
              const root = roots().find(entry => entry.id === id)
              if (root) choose(root.selection)
            }}
          />
          <Show when={!e.structureSets().length}>
            <div class="space-y-1.5 px-2">
              <p class="text-3xs leading-4 text-[var(--salp-text-muted)]">
                Worlds do not generate this structure yet. Only the /place command builds it.
              </p>
              <div class="flex items-center gap-1.5">
                <RaritySelect value={rarity()} onValueChange={setRarity} disabled={locked()} />
                <Button size="xs" tone="primary" disabled={locked()} onClick={() => void place()}>
                  Place
                </Button>
              </div>
            </div>
          </Show>
          <Show when={!e.structure() && e.structureSet()}>
            {set => (
              <div class="px-2">
                <Show
                  when={e.model()!.graph.structures.length}
                  fallback={
                    <p class="text-3xs leading-4 text-[var(--salp-text-muted)]">
                      This pack has no jigsaw structure yet. Create one from the Explorer, then add
                      it here.
                    </p>
                  }
                >
                  <Select
                    size="xs"
                    ariaLabel="Structure to generate"
                    placeholder="Choose a structure…"
                    value={null}
                    options={e.model()!.graph.structures.map(entry => ({
                      label: entry.identifier,
                      value: entry.identifier
                    }))}
                    disabled={locked()}
                    onValueChange={value => {
                      if (value) void e.addSetEntry(set().path, value)
                    }}
                  />
                </Show>
              </div>
            )}
          </Show>
        </div>
        <OutlineSection
          label="Pools and pieces"
          class="flex min-h-0 flex-1 flex-col px-2"
          action={{
            label: 'New pool',
            tooltip: 'New pool',
            disabled: locked(),
            onSelect: () => setCreating(value => !value)
          }}
        >
          <Show when={creating()}>
            <form
              class="flex gap-1.5 pb-1.5"
              onSubmit={event => {
                event.preventDefault()
                void createPool()
              }}
            >
              <Input
                ariaLabel="New pool identifier"
                value={draft()}
                onValueChange={setDraft}
                size="xs"
                class="min-w-0 flex-1"
                placeholder={`${e.namespace()}:halls`}
              />
              <Button size="xs" type="submit" disabled={!draft().trim() || e.busy[0]()}>
                Create
              </Button>
            </form>
          </Show>
          <Show
            when={rows().length}
            fallback={
              <p class="px-2 text-3xs leading-4 text-[var(--salp-text-muted)]">
                No pools yet. A pool holds the pieces a structure is drawn from.
              </p>
            }
          >
            <div class="-mx-2 flex min-h-0 flex-1 flex-col">
              <Tree
                items={rows()}
                itemKey={row => row.id}
                label="Jigsaw pools and pieces"
                rowLevel={row => row.depth + 1}
                rowExpanded={row =>
                  row.selection.kind === 'pool'
                    ? !collapsed().has(row.selection.identifier)
                    : undefined
                }
                focused={focused()}
                onFocusedChange={setFocused}
                selection={rows()
                  .filter(row => selectionKey(row.selection) === e.selectionKey())
                  .map(row => row.id)}
                onSelectionChange={keys => {
                  const row = rows().find(row => row.id === keys[0])
                  if (row) choose(row.selection)
                }}
                onOpen={row => choose(row.selection)}
                onExpand={row => expand(row, true)}
                onCollapse={row => expand(row, false)}
                typeAheadLabel={row => shortIdentifier(row.label)}
                rowTooltip={item => item.hint ?? item.label}
                renderRow={context => (
                  <TreeRow
                    label={context.item.label}
                    depth={context.item.depth}
                    icon={context.item.icon}
                    iconColor={context.item.color}
                    selected={context.selected}
                    focused={context.focused}
                    expanded={
                      context.item.selection.kind === 'pool'
                        ? !collapsed().has(context.item.selection.identifier)
                        : undefined
                    }
                    onPointerEnter={() => e.hover(context.item.selection)}
                    onPointerLeave={() => e.hover(null)}
                    decorations={
                      <>
                        <Show when={context.item.problem}>
                          {problem => <Badge shape="dot" tone="danger" aria-label={problem()} />}
                        </Show>
                        <Show when={context.item.start}>
                          <Badge label="start" size="xs" />
                        </Show>
                        <Show when={context.item.facts.length}>
                          <span class="text-3xs tabular-nums text-[var(--salp-text-dimmed)]">
                            {context.item.facts.join(' · ')}
                          </span>
                        </Show>
                        <Show when={context.item.missing}>
                          <Button
                            size="xs"
                            variant="soft"
                            tone="danger"
                            disabled={locked()}
                            onClick={event => {
                              event.stopPropagation()
                              void e
                                .createPool(context.item.label)
                                .then(path => path && props.onInspect())
                            }}
                          >
                            Create
                          </Button>
                        </Show>
                      </>
                    }
                  >
                    <span class="min-w-0 truncate">{shortIdentifier(context.item.label)}</span>
                  </TreeRow>
                )}
              />
            </div>
          </Show>
          <Show when={hidden()}>
            <Button
              size="xs"
              variant="ghost"
              class="shrink-0 self-start"
              icon={other() ? 'chevron-down' : 'chevron-right'}
              onClick={() => setOther(value => !value)}
            >
              {`${hidden()} other pool${hidden() === 1 ? '' : 's'} in this pack`}
            </Button>
          </Show>
        </OutlineSection>
      </div>
    </Show>
  )
}
