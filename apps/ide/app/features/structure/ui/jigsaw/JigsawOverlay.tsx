import { createMemo, Show, For } from 'solid-js'
import { Alert, Button, ViewportNotice } from '@salplabs/ui'
import { CONNECTOR_COLORS } from '../../jigsaw/jigsawScene'
import { cssColor, type JigsawSelection } from '../../jigsaw/jigsawModel'
import type { VoxelStudioSource } from '~/features/voxel-studio/engine/studioSource'
import type { JigsawRuntime } from './createJigsawRuntime'

type NextStep = {
  tone?: 'info' | 'warning'
  title: string
  description: string
  action: string
  run(): void
}
export function JigsawOverlay(props: {
  runtime: JigsawRuntime
  source: Pick<VoxelStudioSource, 'revision' | 'loading' | 'usedBlocks'>
  openPath(path: string): void
}) {
  const j = props.runtime
  const inspect = (selection: JigsawSelection) => {
    j.editor.select(selection)
    j.reveal()
  }
  /** Why nothing is shown yet, told as the next thing to do. */
  const nextStep = createMemo<NextStep | null>(() => {
    const e = j.editor
    const error = e.assembly()?.error
    const buildPiece = (path: string): NextStep => ({
      title: 'The first piece is empty',
      description: 'Build it, and put a jigsaw block wherever another piece should attach.',
      action: 'Edit blocks',
      run: () => props.openPath(path)
    })
    if (!error) {
      const [only, more] = e.pieces()
      void props.source.revision()
      return only &&
        !more &&
        !props.source.loading() &&
        props.source.usedBlocks().every(block => block.name.endsWith(':air'))
        ? buildPiece(only.path)
        : null
    }
    const model = e.model(),
      structure = e.structure(),
      set = e.structureSet()
    if (e.undefinedKind())
      return {
        title: e.undefinedKind() === 'set' ? 'An empty structure set' : 'An empty jigsaw structure',
        description: 'Answer a few questions to set it up.',
        action: 'Set up',
        run: j.reveal
      }
    if (set && !structure)
      return {
        title: 'Nothing to generate yet',
        description: 'Add a jigsaw structure to this set.',
        action: 'Add a structure',
        run: () => inspect({ kind: 'set', path: set.path })
      }
    const start = structure?.startPool
    const pool = start ? model?.pools.get(start) : undefined
    if (structure && !model?.resolvePoolIdentifiers(start ?? '').some(id => model.pools.has(id)))
      return {
        title: 'No start pool yet',
        description: 'The first piece is drawn from the start pool.',
        action: 'Choose a pool',
        run: () => inspect({ kind: 'structure', path: structure.path })
      }
    if (pool && !pool.elements.length)
      return {
        title: 'Add the first piece',
        description: 'Every copy of the structure starts with a piece from this pool.',
        action: 'Add a piece',
        run: () => inspect({ kind: 'pool', identifier: pool.identifier })
      }
    const blank = pool?.elements.find(element => element.structurePath)?.structurePath
    if (blank && /no renderable blocks/i.test(error)) return buildPiece(blank)
    return {
      tone: 'warning',
      title: 'Nothing to assemble yet',
      description: error,
      action: 'Show problems',
      run: () => j.showProblems(true)
    }
  })
  return (
    <>
      <Show when={nextStep()}>
        {step => (
          <div class="pointer-events-auto absolute left-1/2 top-1/3 z-20 w-[min(26rem,calc(100%-2rem))] -translate-x-1/2">
            <Alert
              tone={step().tone ?? 'info'}
              icon="puzzle"
              title={step().title}
              description={step().description}
              actions={
                <Button size="xs" variant="soft" onClick={step().run}>
                  {step().action}
                </Button>
              }
            />
          </div>
        )}
      </Show>
    </>
  )
}

/**
 * What the connector colors mean, or the part under the pointer; stacked over
 * the controls. The pointer passes through, so covering a piece never ends its hover.
 */
export function JigsawLegend(props: { runtime: JigsawRuntime }) {
  const j = props.runtime
  return (
    <Show
      when={j.hoverInfo()}
      fallback={
        <Show when={j.view.connectors && j.editor.connectors().length}>
          <div class="pointer-events-none! max-w-full">
            <ViewportNotice class="pointer-events-none!">
              <span class="flex flex-wrap items-center gap-x-3 gap-y-0.5">
                <For each={Object.entries(CONNECTOR_COLORS)}>
                  {entry => (
                    <span class="flex items-center gap-1">
                      <span class="size-2 rounded-sm" style={{ background: cssColor(entry[1]) }} />
                      {entry[0] === 'unused' ? 'receiver' : entry[0]}
                    </span>
                  )}
                </For>
                <span class="text-[var(--salp-text-muted)]">
                  Double-click a piece to edit its blocks
                </span>
              </span>
            </ViewportNotice>
          </div>
        </Show>
      }
    >
      {info => (
        <div class="pointer-events-none! max-w-xs">
          <ViewportNotice class="pointer-events-none!">
            <p class="flex items-center gap-1.5 font-medium text-[var(--salp-text-highlighted)]">
              <span
                class="size-2.5 shrink-0 rounded-sm"
                style={{ background: cssColor(info().color) }}
              />
              <span class="truncate">{info().title}</span>
            </p>
            <p class="text-[var(--salp-text-muted)]">{info().detail}</p>
          </ViewportNotice>
        </div>
      )}
    </Show>
  )
}
