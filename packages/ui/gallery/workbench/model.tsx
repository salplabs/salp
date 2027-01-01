import { createContext, createMemo, createSignal, useContext } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Icon, useToast, type CommandItem, type MenuItem } from '@salplabs/ui'

function createWorkbenchModel() {
  const [name, setName] = createSignal('Forest expansion')
  const [identifier, setIdentifier] = createSignal('forest_block')
  const [description, setDescription] = createSignal(
    'A new place to get lost. Custom terrain, creatures, and a little atmosphere.'
  )
  const [checked, setChecked] = createSignal(true)
  const [autosave, setAutosave] = createSignal(true)
  const [number, setNumber] = createSignal<number | null>(64)
  const [scale, setScale] = createSignal(60)
  const [choice, setChoice] = createSignal<string | null>('entity')
  const [query, setQuery] = createSignal('')
  const [tags, setTags] = createSignal(['minecraft', 'overworld'])
  const [tagQuery, setTagQuery] = createSignal('')
  const [color, setColor] = createSignal('#f97316')
  const [dialog, setDialog] = createSignal(false)
  const [popover, setPopover] = createSignal(false)
  const [optionsOpen, setOptionsOpen] = createSignal(false)
  const [command, setCommand] = createSignal(false)
  const [commandQuery, setCommandQuery] = createSignal('')
  const [tab, setTab] = createSignal('overview')
  const [expanded, setExpanded] = createSignal(false)
  const [messages, setMessages] = createSignal([
    {
      id: '1',
      role: 'user' as 'user' | 'assistant',
      content: 'Add a little atmosphere to the forest.'
    },
    {
      id: '2',
      role: 'assistant' as 'user' | 'assistant',
      content: 'I can start with a subtle fog layer and a warmer ambient light.'
    }
  ])
  const toast = useToast()
  const notify = (title: string) =>
    toast.add({ title, description: 'Your workspace is ready to keep going.', tone: 'success' })
  const options = [
    {
      value: 'entity',
      label: 'Entity',
      description: 'Behavior, appearance, and animation',
      icon: <Icon name="box" />
    },
    {
      value: 'block',
      label: 'Block',
      description: 'Custom blocks and materials',
      icon: <Icon name="layers" />
    },
    {
      value: 'item',
      label: 'Item',
      description: 'Items and equipment',
      icon: <Icon name="puzzle" />
    },
    {
      value: 'disabled',
      label: 'World template',
      description: 'Unavailable for this project',
      disabled: true
    }
  ]
  const groups = createMemo<MenuItem[][]>(() => [
    [
      { id: 'open', label: 'Open folder', iconName: 'folder-open', shortcuts: ['⌘', 'O'] },
      { id: 'save', label: 'Save all', iconName: 'save', shortcuts: ['⌘', 'S'] }
    ],
    [
      {
        id: 'view',
        label: 'Open view',
        iconName: 'panel',
        children: [
          [
            { id: 'explorer', label: 'Explorer' },
            { id: 'terminal', label: 'Terminal' }
          ]
        ]
      },
      {
        id: 'autosave',
        label: 'Auto-save',
        checked: autosave(),
        onCheckedChange: setAutosave,
        closeOnSelect: false
      }
    ],
    [
      {
        id: 'disabled',
        label: 'Publish project',
        description: 'Connect a destination to publish',
        disabled: true
      },
      { id: 'delete', label: 'Remove from workspace', iconName: 'trash', danger: true }
    ]
  ])
  const commands: CommandItem[] = Array.from({ length: 1000 }, (_, index) => ({
    id: String(index),
    label: `Command ${String(index + 1).padStart(4, '0')}`,
    description: 'Workspace action',
    icon: index % 2 ? 'file-code' : 'command',
    shortcut: '↵'
  }))
  const filtered = createMemo(() =>
    commands.filter(item => item.label.toLowerCase().includes(commandQuery().toLowerCase()))
  )

  return {
    name,
    setName,
    identifier,
    setIdentifier,
    description,
    setDescription,
    checked,
    setChecked,
    autosave,
    setAutosave,
    number,
    setNumber,
    scale,
    setScale,
    choice,
    setChoice,
    query,
    setQuery,
    tags,
    setTags,
    tagQuery,
    setTagQuery,
    color,
    setColor,
    dialog,
    setDialog,
    popover,
    setPopover,
    optionsOpen,
    setOptionsOpen,
    command,
    setCommand,
    commandQuery,
    setCommandQuery,
    tab,
    setTab,
    expanded,
    setExpanded,
    messages,
    setMessages,
    toast,
    notify,
    options,
    groups,
    filtered
  }
}
type WorkbenchModel = ReturnType<typeof createWorkbenchModel>
const Context = createContext<WorkbenchModel>()
export function WorkbenchModelProvider(props: { children: JSX.Element }) {
  return <Context value={createWorkbenchModel()}>{props.children}</Context>
}
export const useWorkbenchModel = () => useContext(Context)
