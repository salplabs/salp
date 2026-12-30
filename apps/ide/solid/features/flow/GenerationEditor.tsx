import {
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onSettled,
  Show,
  untrack
} from 'solid-js'
import { Button, QuickPick, ToolbarButton, type QuickPickItem } from '@salpland/ui'
import type { GenerationPane } from '../../../app/features/flow/generationPane'
import { JsonForm } from '../../../app/features/json-form/jsonForm'
import { JsonFormSurface } from '../json-form/JsonFormSurface'
import type { FlowServices } from './contracts'

type Props = { pane: GenerationPane; services: FlowServices }

export function GenerationEditor(props: Props) {
  const { pane } = props
  let canvas!: HTMLDivElement
  let map!: HTMLDivElement
  const [mode, setMode] = createSignal<'overview' | 'target' | null>(
    pane.options.overview ? 'overview' : null
  )
  const [query, setQuery] = createSignal('')
  const close = () => {
    setMode(null)
    setQuery('')
  }
  const sections = createMemo(() => {
    const groups = new Map<string, QuickPickItem[]>()
    const needle = query().toLowerCase().trim()
    const pick = mode() === 'target'
    if (!mode()) return []
    for (const { path, card } of pane.overview.value) {
      const rule = card.type === 'feature_rules'
      if (
        pick &&
        (rule ||
          pane.network.definitions.get(card.title)?.length !== 1 ||
          path === pane.focus.value.path)
      )
        continue
      if (
        ![card.title, path, card.pass, card.type, ...(card.tags ?? [])]
          .join(' ')
          .toLowerCase()
          .includes(needle)
      )
        continue
      const group = rule ? (card.pass ?? 'Unspecified pass') : 'Features'
      const items = groups.get(group) ?? []
      items.push({
        id: path,
        label: card.title,
        detail: rule
          ? card.tags?.join(', ')
          : pane.network.definitions.get(card.title)?.length === 1
            ? card.type
            : path
      })
      groups.set(group, items)
    }
    return Array.from(groups, ([label, items]) => ({ id: label, label, items }))
  })
  onSettled(() => {
    canvas.prepend(pane.view.element)
    map.append(pane.minimap.element)
    pane.view.measure()
  })
  return (
    <div
      data-native-flow-editor
      class="flex h-full min-h-0 flex-col bg-[var(--salp-surface)] text-xs text-[var(--salp-text)]"
    >
      <div class="flex items-center gap-2 border-b border-[var(--salp-border)] p-2">
        <Button size="xs" onClick={() => setMode('overview')}>
          World generation
        </Button>
        <ToolbarButton
          size="xs"
          icon="scan"
          label="Show everything"
          onClick={() => pane.view.fit()}
        />
        <ToolbarButton
          size="xs"
          icon="refresh-cw"
          label="Refresh"
          disabled={pane.loading.value}
          onClick={() => void pane.refresh()}
        />
        <span class="min-w-0 flex-1 truncate">
          {pane.loading.value ? 'Reading pack…' : pane.focus.value.path}
        </span>
        <Button size="xs" onClick={() => pane.options.openRelated(pane.focus.now.path)}>
          Open source
        </Button>
      </div>
      <Show when={pane.invalid.value || pane.message.value || pane.layoutError.value}>
        <div role="status" class="px-3 py-1 text-[var(--salp-warning)]">
          {pane.invalid.value
            ? 'Check the JSON for syntax errors, duplicate keys or a missing definition.'
            : pane.message.value || pane.layoutError.value}
        </div>
      </Show>
      <div class="relative flex min-h-0 flex-1 overflow-hidden">
        <div
          ref={canvas}
          class="relative min-w-0 flex-1 overflow-hidden bg-[var(--salp-graph-canvas)]"
        >
          <div ref={map} class="absolute right-2 bottom-2 rounded-lg bg-[var(--salp-surface)]/90" />
        </div>
        <div class="flex min-h-0 w-[min(44%,24rem)] flex-col border-l border-[var(--salp-border)]">
          <Show when={pane.focus.value} keyed>
            {focus => (
              <GenerationInspector
                pane={pane}
                services={props.services}
                focus={focus}
                choose={() => setMode('target')}
              />
            )}
          </Show>
        </div>
        <Show when={mode()}>
          <div class="absolute top-2 left-2 z-20 flex max-h-[92%] w-[min(95%,30rem)] flex-col rounded-lg border border-[var(--salp-border)] bg-[var(--salp-surface)] shadow-lg">
            <div class="flex items-center justify-between p-2">
              {mode() === 'target' ? 'Choose a feature' : 'Rules by pass and features'}
              <ToolbarButton size="xs" label="Close" icon="x" onClick={close} />
            </div>
            <QuickPick
              class="min-h-0 flex-1"
              query={query()}
              onQueryChange={setQuery}
              label="Search pack"
              listLabel="Pack files"
              placeholder="Identifier, pass or biome tag…"
              sections={sections()}
              onEscape={close}
              emptyText={pane.loading.value ? 'Reading pack…' : 'No matching files'}
              onSelect={item => {
                const row = pane.focus.now.row
                if (mode() === 'target' && row) pane.change(row, item.label)
                else void pane.select(item.id)
                close()
              }}
            />
          </div>
        </Show>
      </div>
      <div class="border-t border-[var(--salp-border)] px-3 py-1">
        Double-click a card to edit its file. Drag a placement wire from the active file to another
        feature.
      </div>
    </div>
  )
}

function GenerationInspector(
  props: Props & { focus: GenerationPane['focus']['now']; choose(): void }
) {
  const { pane, focus } = props
  const { path, model, pointer, row } = focus
  const services = untrack(() => props.services)
  const server = () => {
    const current = pane.server.value
    return {
      ...current,
      uri: path === pane.options.filePath ? current.uri : current.client?.project.toFileUri(path)
    }
  }
  const json = new JsonForm(model.document, {
    ...services,
    identity: services.identity + path,
    filePath: path,
    root: pointer,
    outermost: '',
    codeOptions: () => ({ ...services.codeOptions?.(), lspUri: untrack(server).uri })
  })
  createEffect(server, value => json.schemas.connect(value))
  createEffect(
    () => pane.isReadonly.value || pane.invalid.value,
    value => json.setReadonly(value)
  )
  onCleanup(() => json.dispose())
  return (
    <>
      <div class="flex flex-wrap items-center gap-1 border-b border-[var(--salp-border)] p-2">
        <Button size="xs" onClick={() => void pane.select(path)}>
          Definition
        </Button>
        <ToolbarButton
          size="xs"
          label="Add"
          icon="plus"
          disabled={pane.isReadonly.value || pane.invalid.value}
          onClick={() => json.view.add(json.form.root)}
        />
        <Show when={row?.target}>
          <Button
            size="xs"
            disabled={pane.isReadonly.value || pane.invalid.value}
            onClick={() => props.choose()}
          >
            Change target
          </Button>
          <Show when={row?.list}>
            <ToolbarButton
              size="xs"
              icon="arrow-up"
              label="Move earlier"
              disabled={pane.isReadonly.value || !row?.list?.index}
              onClick={() => pane.change(row!, -1)}
            />
            <ToolbarButton
              size="xs"
              icon="arrow-down"
              label="Move later"
              disabled={pane.isReadonly.value}
              onClick={() => pane.change(row!, 1)}
            />
          </Show>
        </Show>
      </div>
      <JsonFormSurface json={json} label="World generation settings" class="flex-1 py-1" />
    </>
  )
}
