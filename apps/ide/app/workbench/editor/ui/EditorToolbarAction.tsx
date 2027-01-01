import { createMemo, Show } from 'solid-js'
import {
  Badge,
  Button,
  Menu,
  ToggleButton,
  Tooltip,
  type ButtonProps,
  mergeOverlayTriggerProps
} from '@salplabs/ui'
import {
  actionIsAvailable,
  actionMenuEntries,
  invokeAction,
  resolveActionBadge,
  resolveActionValue,
  type ActionContext,
  type IdeAction
} from '~/shell/actions/actions'
import { keybindParts, resolveKeybind, trackKeybinds } from '~/shell/actions/keybinds'
import { menuSectionsFromEntries } from '~/shell/menus/contextMenu'
import { menuGroups } from '~/shell/menus/menuItems'
import { actionTone } from '~/shell/actions/actionTone'

/** An action as a button, or as a menu of its submenu. */
export function EditorToolbarAction(props: {
  action: IdeAction
  /** With its title beside the icon. */
  expanded?: boolean
  context: ActionContext
}) {
  const title = () => resolveActionValue(props.action.title, '')
  const active = () => resolveActionValue<boolean | undefined>(props.action.active, undefined)
  const pressed = () =>
    props.action.control === 'toggle' && resolveActionValue(props.action.pressed, false)
  const badge = () => resolveActionBadge(props.action)
  const shortcuts = () => {
    trackKeybinds()
    const keybind = resolveKeybind(props.action)
    return keybind ? keybindParts(keybind) : []
  }
  const submenu = () => {
    if (!props.action.submenu) return []
    const [item] = actionMenuEntries(
      [{ id: 'toolbar', actions: [props.action] }],
      props.context,
      'tabBar'
    )
    return item?.type === 'submenu' ? item.entries : []
  }
  const hasMenu = createMemo(() => submenu().length > 0)
  const run = () => void invokeAction(props.action, props.context)
  const control: ButtonProps = {
    size: 'xs',
    variant: 'ghost',
    get tone() {
      return actionTone(props.action.color)
    },
    get active() {
      return active()
    },
    get icon() {
      return resolveActionValue(props.action.icon, undefined)
    },
    get disabled() {
      return !actionIsAvailable(props.action, props.context)
    },
    get 'aria-label'() {
      return title()
    },
    get label() {
      return props.expanded ? title() : undefined
    },
    get 'data-editor-action'() {
      return props.action.id
    },
    get square() {
      return !props.expanded && badge() === undefined
    },
    get trailing() {
      return badge() !== undefined ? (
        <Badge
          label={badge()}
          tone={actionTone(resolveActionValue(props.action.badgeColor, props.action.color))}
          size="xs"
          variant="soft"
          data-action-badge
        />
      ) : undefined
    }
  }
  return (
    <Show
      when={hasMenu()}
      fallback={
        <Tooltip
          content={title()}
          shortcuts={shortcuts()}
          disabled={props.expanded && !shortcuts().length}
          trigger={attributes => (
            <Show
              when={props.action.control === 'toggle'}
              fallback={<Button {...mergeOverlayTriggerProps(attributes, control)} onClick={run} />}
            >
              <ToggleButton
                {...mergeOverlayTriggerProps(attributes, control)}
                activeAppearance="primary"
                tone={pressed() ? 'primary' : 'default'}
                pressed={pressed()}
                onPressedChange={run}
              />
            </Show>
          )}
        />
      }
    >
      <Menu
        groups={menuGroups(menuSectionsFromEntries(submenu(), props.context))}
        ariaLabel={title()}
        renderTrigger={attributes => (
          <Tooltip
            content={title()}
            shortcuts={shortcuts()}
            disabled={props.expanded && !shortcuts().length}
            trigger={hint => (
              <Button
                {...mergeOverlayTriggerProps(hint, mergeOverlayTriggerProps(attributes, control))}
                active={props.action.control === 'toggle' ? pressed() : active()}
                trailingIcon={props.expanded ? 'chevron-down' : undefined}
              />
            )}
          />
        )}
      />
    </Show>
  )
}
