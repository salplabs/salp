import { Button, Menu, MenuGroup, type MenuItem } from '@salplabs/ui'

/** The gallery uses the same connected buttons as the application titlebar. */
export function WorkbenchMenuExample(props: {
  groups: readonly (readonly MenuItem[])[]
  onSelect: (id: string) => void
}) {
  return (
    <MenuGroup ariaLabel="Example menus" class="gap-2">
      <Menu
        label="File menu"
        groups={props.groups}
        onSelect={props.onSelect}
        renderTrigger={attributes => (
          <Button {...attributes} variant="outline" icon="folder" trailingIcon="chevron-down">
            File menu
          </Button>
        )}
      />
      <Menu
        label="Edit menu"
        groups={[
          [
            { id: 'undo', label: 'Undo', iconName: 'undo', shortcuts: ['⌘', 'Z'] },
            { id: 'redo', label: 'Redo', iconName: 'redo', shortcuts: ['⌘', '⇧', 'Z'] }
          ]
        ]}
        onSelect={props.onSelect}
        renderTrigger={attributes => (
          <Button {...attributes} variant="outline" trailingIcon="chevron-down">
            Edit menu
          </Button>
        )}
      />
    </MenuGroup>
  )
}
