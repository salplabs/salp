import { Show } from 'solid-js'
import { Icon, OutlineNav, OutlineSection, ToolbarButton } from '@salplabs/ui'
import { blockVisuals } from '@salplabs/editor-model'
import { moveDescriptionItem } from '../entityDescriptionEdits'
import { type NewPartKind } from '../modelSetup'
import { createEntityParts } from './entityParts'
import { ModelBlockVisuals } from './ModelBlockVisuals'
import { ModelOutliner } from './ModelOutliner'
import { ModelPartsSetup } from './ModelPartsSetup'
import type { SetupCardState } from './ModelSetup'
import { type InspectorHeading } from './ModelInspectorHeading'
import { createPartActions } from './partActions'
import { createPartMenus } from './partMenus'
import { addMenu, createPartRows, timelinePlays } from './partRows'
import {
  revealInspector,
  showPart,
  shownPart,
  splitPartId,
  type PartsSelection
} from './partsSelection'
import type { ModelController, ModelPreviewController } from './useModelRuntime'

/**
 * Everything the model is made of, in one list: its shape (bones and cubes),
 * its look (textures and render rules), its motion (clips) and its
 * behaviour (controllers). Picking an item points the inspector and the dock
 * at it; what can be done to it is in the inspector's heading.
 */
export function ModelParts(props: {
  api: ModelController
  preview: ModelPreviewController
  selection: PartsSelection
  heading: InspectorHeading
  openFile: (path: string, openerId: string) => void
  /** The setup or link card Parts shows above the model, if any. */
  setup?: SetupCardState
}) {
  const exposed = () => props.preview.exposed
  const entity = createEntityParts(props)
  const parts = createPartActions(props)
  const rows = createPartRows(props, { entity, parts })
  const itemMenu = createPartMenus(props, { entity, select })

  const current = () => shownPart(props, !!entity.description())
  function select(id: string) {
    revealInspector(props.api)
    const [kind, value] = splitPartId(id)
    if (kind === 'clip') return void props.heading.pickClip(value)
    showPart(props, kind, value)
    if (kind !== 'bv') return
    // The stage draws the look picked: placed, as an item or embedded.
    const visual = blockVisuals(exposed().blockDocument()).find(entry => entry.id === value)
    if (visual) void exposed().setBlockVisual(visual.kind)
  }
  /** Point Parts at a part the entity just gained. */
  const showLinked = (kind: NewPartKind, id: string) => {
    if (kind === 'animation') void props.heading.pickClip(id)
    else showPart(props, kind === 'renderController' ? 'rc' : 'ac', id)
  }

  const timelinePlaying = () =>
    props.api.animationPlayback.playingAnimationIds.filter(id => timelinePlays(props.api, id))
  const reorderControllers = (moved: { from: number; to: number }) =>
    void exposed()
      .editEntity(text => moveDescriptionItem(text, ['render_controllers'], moved.from, moved.to))
      .then(props.selection.tell)

  return (
    <aside aria-label="Parts" class="flex min-h-0 min-w-0 flex-1 flex-col">
      <div class="min-h-0 flex-1 overflow-y-auto">
        <ModelPartsSetup
          api={props.api}
          preview={props.preview}
          setup={props.setup}
          openFile={props.openFile}
          onLinked={showLinked}
        />
        <div
          class="flex min-w-0 flex-col"
          onPointerDown={event => {
            if (props.api.studioFocus() !== 'motion') props.api.setStudioFocus('model')
            if ((event.target as Element).closest('[data-outliner-key]')) revealInspector(props.api)
          }}
        >
          <ModelOutliner api={props.api} />
        </div>
        <div class="space-y-3 border-t border-[var(--salp-divider-color)] p-1.5">
          <Show when={rows.lookGroups().length}>
            <OutlineNav
              ariaLabel="Look"
              groups={rows.lookGroups()}
              value={current()}
              onValueChange={select}
              itemMenu={itemMenu}
            />
          </Show>
          <ModelBlockVisuals
            preview={props.preview}
            value={current()}
            onValueChange={select}
            tell={props.selection.tell}
          />
          <Show when={entity.controllerEntries().length || parts.canEdit()}>
            <OutlineSection
              label="Render controllers"
              action={
                parts.canEdit()
                  ? addMenu('Add render controller', parts.partItems('renderController'))
                  : undefined
              }
            >
              <OutlineNav
                ariaLabel="Render controllers in draw order"
                groups={rows.drawOrder()}
                value={current()}
                onValueChange={select}
                onReorder={reorderControllers}
                reorderLocked={!exposed().canWriteProject() || !entity.orderable()}
                itemMenu={itemMenu}
              />
            </OutlineSection>
          </Show>
          <Show when={timelinePlaying().length || exposed().activeClips().length}>
            <div class="flex min-w-0 items-center gap-1.5 rounded-md bg-[var(--salp-accent)]/8 px-2 py-1 text-2xs text-[var(--salp-text-muted)]">
              <Icon name="play" size="xs" class="shrink-0 text-[var(--salp-accent)]" />
              <span class="min-w-0 flex-1 truncate">
                {timelinePlaying().length
                  ? `${timelinePlaying().length} playing in the timeline`
                  : `${exposed().activeClips().length} running in Play — stop it in the Play bar`}
              </span>
              <Show when={timelinePlaying().length}>
                <ToolbarButton
                  label="Stop every clip the timeline plays"
                  tooltip="Stop all"
                  icon="square"
                  size="xs"
                  onClick={() =>
                    props.api.animationPlayback.stopAnimationClip(...timelinePlaying())
                  }
                />
              </Show>
            </div>
          </Show>
          <OutlineNav
            ariaLabel="Motion and behaviour"
            groups={rows.motionGroups()}
            value={current()}
            onValueChange={select}
            itemMenu={itemMenu}
          />
        </div>
      </div>
    </aside>
  )
}
