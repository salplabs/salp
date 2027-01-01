import { children, Show, untrack } from 'solid-js'
import { Badge } from '../primitives'
import { ToolbarButton } from '../toolbar'
import { SectionHeader } from '../section'
import { HOVER_SCOPE_CLASS, HoverActions, HoverScope } from '../hover-actions'
import { editorPanelCanCollapse, editorPanelToggleIcon, type EditorPanelDescriptor } from './model'
import type { EditorPanelHostProps } from './types'
import { classes } from '../classes'
/** Resolve feature slots once under their owner, then reuse them across layout changes.
 * Chrome stays "free" like the code editor: center surfaces have no header, side panels get a light title row
 * whose feature actions and collapse/close controls appear together while the panel is hovered or focused. */
export function EditorPanelSurface(
  props: EditorPanelHostProps & {
    descriptor: EditorPanelDescriptor
  }
) {
  // A new label or badge makes a new descriptor; the content keeps its state through it.
  const content = children(() => props.renderPanel(untrack(() => props.descriptor)))
  const header = children(() => props.renderHeaderContent?.(props.descriptor))
  const badge = children(() => props.renderHeaderBadge?.(props.descriptor))
  const actions = children(() => props.renderHeaderActions?.(props.descriptor))
  const title = children(() => props.renderHeaderTitle?.(props.descriptor))
  const canCollapse = () => editorPanelCanCollapse(props.descriptor)
  const center = () => props.descriptor.placement === 'center'
  // The flexible inline panel (e.g. the Visual editor's form) is the stage like a center viewport.
  const stage = () => center() || props.descriptor.flexible === true
  const chrome = () => canCollapse() || props.descriptor.closable === true
  const showHeader = () =>
    !center() || !!header() || !!badge() || !!actions() || props.descriptor.badge !== undefined
  const panelChrome = () => (
    <>
      <Show when={chrome()}>
        <span class="flex items-center">
          <Show when={canCollapse()}>
            <ToolbarButton
              icon={editorPanelToggleIcon(props.descriptor.placement, true)}
              label={`Collapse ${props.descriptor.label} panel`}
              tooltip="Collapse"
              size="xs"
              class="max-md:hidden"
              onClick={() => props.commands.setCollapsed(props.descriptor.id, true)}
            />
          </Show>
          <Show when={props.descriptor.closable}>
            <ToolbarButton
              icon="x"
              label={`Close ${props.descriptor.label} panel`}
              tooltip="Close"
              size="xs"
              onClick={() => props.commands.setOpen(props.descriptor.id, false)}
            />
          </Show>
        </span>
      </Show>
    </>
  )
  // Every panel, the stage included, is its own card in the host's tray: gutters separate them, not lines or tints.
  return (
    <section
      class={classes(
        'salp-editor-panel-surface relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[10px] border border-[var(--salp-island-border,var(--salp-border))] bg-[var(--salp-surface)] [[data-mobile]_&]:rounded-none [[data-mobile]_&]:border-0',
        HOVER_SCOPE_CLASS
      )}
      data-stage={stage() ? '' : undefined}
      aria-label={props.descriptor.label}
      data-pane={props.descriptor.id}
    >
      <HoverScope>
        <Show when={!center() && title()}>
          <div class="relative flex min-h-12 shrink-0 items-center gap-1.5 py-2 ps-2.5 pe-1.5">
            {title()}
            {header()}
            {badge()}
            <HoverActions class="gap-0.5">
              {actions()}
              {panelChrome()}
            </HoverActions>
          </div>
        </Show>
        <Show when={showHeader() && (center() || !title())}>
          <SectionHeader
            title={
              <span
                class={
                  center() ? 'sr-only' : 'text-2xs font-semibold text-[var(--salp-text-toned)]'
                }
              >
                {props.descriptor.label}
              </span>
            }
            extra={
              <>
                {header()}
                {badge()}
                <Show when={props.descriptor.badge !== undefined}>
                  <Badge label={props.descriptor.badge} size="xs" />
                </Show>
              </>
            }
            class="relative h-8 shrink-0 ps-3 pe-1.5"
            headerActions={
              <>
                {actions()}
                {panelChrome()}
              </>
            }
          />
        </Show>
      </HoverScope>
      {/* A panel scrolls unless its content does that itself, such as a list below a fixed search. */}
      <div
        class={classes(
          'relative flex min-h-0 min-w-0 flex-1 flex-col',
          !center() && 'overflow-y-auto'
        )}
      >
        {content()}
      </div>
    </section>
  )
}
