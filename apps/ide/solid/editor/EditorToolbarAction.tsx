import { Show } from 'solid-js'
import {
  Badge,
  Button,
  Menu,
  ToggleButton,
  Tooltip,
  type ButtonProps,
  mergeOverlayTriggerProps
} from '@salpland/ui'
import type { EditorGroupServices, EditorToolbarEntry } from './contracts'
import { editorMenuItems } from './menuItems'
import { useEditorServices } from './useEditorServices'
import { actionTone } from './actionTone'

export function EditorToolbarAction(props: {
  entry: EditorToolbarEntry
  services: EditorGroupServices | undefined
}) {
  const { current: commands } = useEditorServices(() => props.services)
  const tone = () => actionTone(props.entry.tone)
  const control: ButtonProps = {
    size: 'xs',
    variant: 'ghost',
    get tone() {
      return tone()
    },
    get active() {
      return props.entry.active
    },
    get icon() {
      return props.entry.icon
    },
    get disabled() {
      return props.entry.disabled
    },
    get 'aria-label'() {
      return props.entry.title
    },
    get label() {
      return props.entry.expanded ? props.entry.title : undefined
    },
    get 'data-editor-action'() {
      return props.entry.id
    },
    get trailing() {
      return props.entry.badge !== undefined ? (
        <Badge
          label={props.entry.badge}
          tone={actionTone(props.entry.badgeTone ?? props.entry.tone)}
          size="xs"
          variant="soft"
          data-action-badge
        />
      ) : undefined
    }
  }
  return (
    <Show
      when={props.entry.menu?.length}
      fallback={
        <Tooltip
          content={props.entry.title}
          shortcuts={props.entry.shortcuts}
          disabled={props.entry.expanded && !props.entry.shortcuts?.length}
          trigger={attributes => (
            <Show
              when={props.entry.control === 'toggle'}
              fallback={
                <Button
                  {...mergeOverlayTriggerProps(attributes, control)}
                  onClick={() => commands()?.runAction(props.entry.id)}
                />
              }
            >
              <ToggleButton
                {...mergeOverlayTriggerProps(attributes, control)}
                activeAppearance="primary"
                tone={props.entry.pressed ? 'primary' : 'default'}
                pressed={!!props.entry.pressed}
                onPressedChange={() => commands()?.runAction(props.entry.id)}
              />
            </Show>
          )}
        />
      }
    >
      <Menu
        groups={editorMenuItems(props.entry.menu ?? [])}
        onSelect={id => commands()?.runMenu(id)}
        ariaLabel={props.entry.title}
        renderTrigger={attributes => (
          <Tooltip
            content={props.entry.title}
            shortcuts={props.entry.shortcuts}
            disabled={props.entry.expanded && !props.entry.shortcuts?.length}
            trigger={hint => (
              <Button
                {...mergeOverlayTriggerProps(hint, mergeOverlayTriggerProps(attributes, control))}
                active={props.entry.control === 'toggle' ? props.entry.pressed : props.entry.active}
                trailingIcon={props.entry.expanded ? 'chevron-down' : undefined}
              />
            )}
          />
        )}
      />
    </Show>
  )
}
