import { Icon, Input, NodeMap, OutlineNav, type NodeMapEdge, type NodeMapNode } from '@salpland/ui'
import { createMemo, Show } from 'solid-js'
import {
  displayDialogueText,
  transitionsForButton,
  transitionsForCommands
} from '../../../app/features/dialogue/model'
import type { DialogueController } from './DialogueChoices'

export function DialogueScenes(props: { api: DialogueController; readOnly?: boolean }) {
  const api = props.api
  const issues = createMemo(() => {
    const counts = new Map<number, number>()
    for (const diagnostic of api.diagnostics())
      if (diagnostic.sceneIndex !== undefined)
        counts.set(diagnostic.sceneIndex, (counts.get(diagnostic.sceneIndex) ?? 0) + 1)
    return counts
  })
  const items = createMemo(() =>
    api.filteredScenes().map(entry => ({
      id: String(entry.index),
      label: entry.scene.scene_tag || 'Untitled scene',
      count: entry.scene.buttons?.length ? `${entry.scene.buttons.length}` : undefined,
      invalid: !!issues().get(entry.index),
      description: `${entry.scene.buttons?.length ?? 0} choices`,
      leading: (
        <span class="flex shrink-0 items-center gap-1">
          <Show when={!props.readOnly}>
            <Icon
              name="grip-vertical"
              size="xs"
              class="cursor-grab text-[var(--salp-text-dimmed)] opacity-0 group-hover/outline:opacity-100"
            />
          </Show>
          <span class="flex size-5 items-center justify-center rounded bg-[var(--salp-surface-muted)] font-mono text-3xs font-semibold text-[var(--salp-accent)]">
            {entry.index + 1}
          </span>
        </span>
      )
    }))
  )
  return (
    <div class="flex min-h-0 flex-1 flex-col">
      <div class="shrink-0 p-2">
        <Input
          ariaLabel="Find a scene"
          placeholder="Find a scene…"
          size="sm"
          leading={<Icon name="search" size="sm" />}
          value={api.sceneQuery[0]()}
          onValueChange={value => {
            api.sceneQuery[1](value)
          }}
          clearable
        />
      </div>
      <div class="min-h-0 flex-1 overflow-auto px-1.5 pb-2">
        <Show
          when={items().length}
          fallback={
            <p class="p-4 text-center text-xs text-[var(--salp-text-muted)]">
              {api.scenes().length ? 'No matching scenes.' : 'No scenes yet.'}
            </p>
          }
        >
          <OutlineNav
            ariaLabel="Scenes"
            groups={[{ id: 'scenes', items: items() }]}
            value={String(api.selectedSceneIndex[0]())}
            onValueChange={id => {
              api.selectedSceneIndex[1](Number(id))
            }}
            // The list may be filtered, so a scene lands where the one it dropped on was.
            onReorder={moved => {
              const target = items()[moved.to]
              if (target) api.reorderScenes(Number(moved.key), Number(target.id))
            }}
            reorderLocked={props.readOnly}
          />
        </Show>
      </div>
    </div>
  )
}

/** Scenes as nodes and every scene link (choices and lifecycle commands) as an edge. */
export function DialogueMap(props: { api: DialogueController }) {
  const api = props.api
  const graph = createMemo(() => {
    const scenes = api.scenes(),
      tags = new Set(scenes.map(scene => scene.scene_tag))
    const nodes: NodeMapNode[] = scenes.map((scene, index) => ({
      id: `scene:${scene.scene_tag || index}`,
      label: scene.scene_tag || 'Untitled scene',
      detail: displayDialogueText(scene.text, 'No dialogue text').replace(/§./g, '').slice(0, 80),
      icon: index === 0 ? 'flag' : 'message-square',
      badge: scene.buttons?.length
        ? `${scene.buttons.length} choice${scene.buttons.length === 1 ? '' : 's'}`
        : undefined
    }))
    const edges: NodeMapEdge[] = [],
      missing = new Set<string>()
    scenes.forEach((scene, index) => {
      const from = `scene:${scene.scene_tag || index}`
      const link = (target: string, label: string, key: string) => {
        if (!tags.has(target)) missing.add(target)
        edges.push({
          id: `${from}:${key}`,
          from,
          to: tags.has(target) ? `scene:${target}` : `missing:${target}`,
          label,
          tone: tags.has(target) ? undefined : 'danger'
        })
      }
      scene.buttons?.forEach((button, buttonIndex) =>
        transitionsForButton(button).forEach(transition =>
          link(
            transition.target,
            displayDialogueText(button.name, `Choice ${buttonIndex + 1}`).replace(/§./g, ''),
            `b${buttonIndex}:${transition.commandIndex}`
          )
        )
      )
      transitionsForCommands(scene.on_open_commands).forEach(transition =>
        link(transition.target, 'on open', `open:${transition.commandIndex}`)
      )
      transitionsForCommands(scene.on_close_commands).forEach(transition =>
        link(transition.target, 'on close', `close:${transition.commandIndex}`)
      )
    })
    for (const tag of missing)
      nodes.push({
        id: `missing:${tag}`,
        label: tag,
        detail: 'Missing scene',
        icon: 'circle-alert',
        tone: 'danger'
      })
    return { nodes, edges }
  })
  const selected = () => {
    const scene = api.selectedScene()
    return scene ? `scene:${scene.scene_tag || api.selectedSceneIndex[0]()}` : null
  }
  return (
    <NodeMap
      class="flex-1"
      ariaLabel="Scene map"
      emptyText="Add a scene to see how choices connect."
      nodes={graph().nodes}
      edges={graph().edges}
      selected={selected()}
      onSelect={id => {
        if (!id.startsWith('scene:')) return
        const tag = id.slice('scene:'.length)
        const index = api.scenes().findIndex((scene, at) => (scene.scene_tag || String(at)) === tag)
        if (index >= 0) api.selectedSceneIndex[1](index)
      }}
    />
  )
}
