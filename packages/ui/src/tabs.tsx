import {
  createContext,
  createSignal,
  createUniqueId,
  For,
  omit,
  onSettled,
  Show,
  useContext
} from 'solid-js'
import type { JSX } from '@solidjs/web'
import { callEvent } from './events'
import { createKeySet, type KeySet } from './key-set'
import { applyRest, ownProps } from './rest'
import { TabActionContext } from './tab-chrome'
import { tabStyles as t } from './tabs.styles'
import { classes } from './classes'
export { TabLabel, TabAction, TabStatus } from './tab-chrome'
export { TabStrip, type TabStripProps } from './tab-strip'
export { TabGroupHeader, type TabGroupHeaderProps } from './tab-group-header'

export type TabsVariant = 'segmented' | 'strip' | 'panel'
export type PanelTabActiveSurface = 'neutral' | 'surface'
type Appearance = {
  readonly variant: TabsVariant
  readonly size: 'sm' | 'md'
  readonly activeSurface: PanelTabActiveSurface
}
const AppearanceContext = createContext<Appearance>({
  variant: 'segmented',
  size: 'md',
  activeSurface: 'neutral'
})
type Tab = { element: HTMLElement; value: () => string; disabled: () => boolean }
type Panel = { value: () => string; mounted: () => boolean }
type Root = {
  selected: KeySet
  disabled: () => boolean
  vertical: () => boolean
  select: (tab: Pick<Tab, 'value' | 'disabled'>) => void
  /** Focuses a tab, and selects it too when the arrows do that. */
  visit: (element: HTMLElement) => void
  /** The tab that Tab reaches while the value names none of them. */
  entry: KeySet
  addTab: (tab: Tab) => () => void
  addPanel: (panel: Panel) => () => void
  /** The panel of a tab, while it is on the page. */
  panelId: (value: string) => string | undefined
  id: (part: 'tab' | 'panel', value: string) => string
}
const RootContext = createContext<Root>()
export type TabsRootProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'onChange' | 'id'> & {
  id?: string
  value: string
  onValueChange: (value: string) => void
  orientation?: 'horizontal' | 'vertical'
  activationMode?: 'automatic' | 'manual'
  disabled?: boolean
}
/** Reports only what people select, so a controlled value may name a missing tab. */
export function TabsRoot(props: TabsRootProps) {
  const rest = omit(
    props,
    'value',
    'onValueChange',
    'orientation',
    'activationMode',
    'disabled',
    'children',
    'class'
  )
  const id = createUniqueId()
  const [tabs, setTabs] = createSignal<readonly Tab[]>([])
  const [panels, setPanels] = createSignal<readonly Panel[]>([])
  const select: Root['select'] = tab => {
    if (!tab.disabled() && tab.value() !== props.value) props.onValueChange(tab.value())
  }
  const root: Root = {
    selected: createKeySet(() => [props.value]),
    disabled: () => !!props.disabled,
    vertical: () => props.orientation === 'vertical',
    select,
    visit(element) {
      element.focus()
      const tab = props.activationMode !== 'manual' && tabs().find(tab => tab.element === element)
      if (tab) select(tab)
    },
    entry: createKeySet(() => {
      const { value } = props
      if (tabs().some(tab => tab.value() === value)) return []
      const entry = tabs().find(tab => !tab.disabled()) ?? tabs()[0]
      return entry ? [entry.value()] : []
    }),
    addTab(tab) {
      setTabs(tabs => [...tabs, tab])
      return () => setTabs(tabs => tabs.filter(other => other !== tab))
    },
    addPanel(panel) {
      setPanels(panels => [...panels, panel])
      return () => setPanels(panels => panels.filter(other => other !== panel))
    },
    panelId: value =>
      panels().some(panel => panel.value() === value && panel.mounted())
        ? root.id('panel', value)
        : undefined,
    id: (part, value) => `${id}-${part}-${encodeURIComponent(value)}`
  }
  return (
    <RootContext value={root}>
      <div {...rest} class={classes(t.root, props.class)}>
        {props.children}
      </div>
    </RootContext>
  )
}

export type TabListProps = JSX.HTMLAttributes<HTMLDivElement> & {
  ariaLabel: string
  variant?: TabsVariant
  /** Panel selection uses neutral elevation by default, or the theme surface (white in light mode). */
  activeSurface?: PanelTabActiveSurface
  size?: 'sm' | 'md'
  /** Canonical workbench controllers can own arrows without a second keyboard owner. */
  keyboardNavigation?: boolean
}
export function TabList(props: TabListProps) {
  const root = useContext(RootContext)
  const rest = omit(
    props,
    'ariaLabel',
    'variant',
    'activeSurface',
    'size',
    'keyboardNavigation',
    'class',
    'children',
    'onKeyDown'
  )
  const appearance: Appearance = {
    get variant() {
      return props.variant ?? 'segmented'
    },
    get size() {
      return props.size ?? 'md'
    },
    get activeSurface() {
      return props.activeSurface ?? 'neutral'
    }
  }
  const navigate = (event: KeyboardEvent & { currentTarget: HTMLDivElement }) => {
    callEvent(props.onKeyDown, event)
    if (props.keyboardNavigation === false || event.defaultPrevented) return
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const list = event.currentTarget
    const tabs = [...list.querySelectorAll<HTMLElement>('[role="tab"]')]
    const from = tabs.indexOf(event.target as HTMLElement)
    if (from < 0) return
    const vertical = root.vertical()
    let to: number
    if (event.key === 'Home') to = 0
    else if (event.key === 'End') to = tabs.length - 1
    else if (event.key === (vertical ? 'ArrowDown' : 'ArrowRight')) to = from + 1
    else if (event.key === (vertical ? 'ArrowUp' : 'ArrowLeft')) to = from - 1
    else return
    if (event.key.startsWith('Arrow') && !vertical && getComputedStyle(list).direction === 'rtl')
      to = from * 2 - to
    event.preventDefault()
    root.visit(tabs.at(to % tabs.length)!)
  }
  return (
    <AppearanceContext value={appearance}>
      <div
        {...rest}
        role="tablist"
        aria-label={props.ariaLabel}
        aria-orientation={root.vertical() ? 'vertical' : undefined}
        data-orientation={root.vertical() ? 'vertical' : 'horizontal'}
        data-variant={appearance.variant}
        data-size={appearance.size}
        onKeyDown={navigate}
        class={classes(
          t.list,
          appearance.variant === 'strip'
            ? t.stripList
            : appearance.variant === 'panel'
              ? t.panelList
              : t.segmentedList,
          props.class
        )}
      >
        {props.children}
      </div>
    </AppearanceContext>
  )
}

export type TabTriggerProps = Omit<JSX.HTMLAttributes<HTMLElement>, 'id'> & {
  id?: string
  value: string
  disabled?: boolean
  controlsId?: string
  /** Delay pointer selection until click when a drag controller owns pointer-down. */
  selectOnPointerDown?: boolean
}
const TRIGGER_PROPS = ownProps(
  'id',
  'value',
  'disabled',
  'controlsId',
  'selectOnPointerDown',
  'class',
  'children',
  'onClick',
  'onDblClick',
  'onContextMenu',
  'onKeyDown',
  'onPointerDown',
  'onMouseDown'
)
// Solid bubbles events from portaled content, like a tab's popover, through its logical host.
const isInside = (event: Event & { currentTarget: HTMLElement }) =>
  !(event.target instanceof Node) || event.currentTarget.contains(event.target)

/** An element of its own instead of a button, because it can hold buttons. */
export function TabTrigger(props: TabTriggerProps) {
  const root = useContext(RootContext)
  const appearance = useContext(AppearanceContext)
  const value = () => props.value
  const disabled = () => !!props.disabled || root.disabled()
  const selected = () => !!root.selected[props.value]
  let element!: HTMLDivElement
  function forward<E extends Event>(
    handler: JSX.EventHandlerUnion<HTMLElement, E> | undefined,
    event: E & { currentTarget: HTMLElement }
  ) {
    if (disabled() || !isInside(event)) return false
    callEvent(handler, event)
    return !event.defaultPrevented
  }
  onSettled(() => root.addTab({ element, value, disabled }))
  const tab = () => {
    element = (
      <div
        role="tab"
        id={props.id ?? root.id('tab', props.value)}
        tabindex={selected() || root.entry[props.value] ? 0 : -1}
        aria-selected={selected() ? 'true' : 'false'}
        aria-disabled={disabled() ? 'true' : undefined}
        aria-controls={props.controlsId ?? root.panelId(props.value)}
        data-selected={selected() ? '' : undefined}
        data-disabled={disabled() ? '' : undefined}
        data-active-surface={appearance.variant === 'panel' ? appearance.activeSurface : undefined}
        class={classes(
          t.trigger,
          appearance.variant === 'strip'
            ? t.stripTrigger
            : appearance.variant === 'panel'
              ? t.panelTrigger
              : t.segmentedTrigger,
          appearance.variant === 'panel' &&
            (appearance.activeSurface === 'surface'
              ? t.panelSurfaceTrigger
              : t.panelNeutralTrigger),
          appearance.size === 'sm' && t.small,
          props.class
        )}
        onPointerDown={event => {
          callEvent(props.onPointerDown, event)
          if (props.selectOnPointerDown === false) event.preventDefault()
        }}
        onMouseDown={event => {
          callEvent(props.onMouseDown, event)
          if (props.selectOnPointerDown === false) event.preventDefault()
          else if (
            event.button === 0 &&
            !event.ctrlKey &&
            !event.defaultPrevented &&
            isInside(event)
          )
            root.select({ value, disabled })
        }}
        onClick={event => {
          if (!forward(props.onClick, event)) return
          element.focus()
          root.select({ value, disabled })
        }}
        onDblClick={event => forward(props.onDblClick, event)}
        onContextMenu={event => forward(props.onContextMenu, event)}
        onKeyDown={event => {
          if (!forward(props.onKeyDown, event) || event.target !== element) return
          if (event.key !== 'Enter' && event.key !== ' ') return
          event.preventDefault()
          if (!event.repeat) element.click()
        }}
      >
        {props.children}
      </div>
    ) as HTMLDivElement
    applyRest(element, props, TRIGGER_PROPS)
    return element
  }
  return <TabActionContext value={{ disabled }}>{tab()}</TabActionContext>
}

export type TabPanelProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'id'> & {
  value: string
  keepMounted?: boolean
  padded?: boolean
}
export function TabPanel(props: TabPanelProps) {
  const root = useContext(RootContext)
  const rest = omit(props, 'value', 'keepMounted', 'padded', 'children', 'class')
  const selected = () => !!root.selected[props.value]
  const mounted = () => props.keepMounted || selected()
  onSettled(() => root.addPanel({ value: () => props.value, mounted }))
  return (
    <Show when={mounted()}>
      <div
        {...rest}
        role="tabpanel"
        id={root.id('panel', props.value)}
        aria-labelledby={root.id('tab', props.value)}
        tabindex={0}
        hidden={!selected()}
        class={classes(t.panel, props.padded && t.panelPadded, props.class)}
      >
        {props.children}
      </div>
    </Show>
  )
}

export type TabItem = {
  id: string
  label: JSX.Element
  disabled?: boolean
  content: () => JSX.Element
}
export type TabsProps = {
  value: string
  onValueChange: (value: string) => void
  items: readonly TabItem[]
  ariaLabel: string
  orientation?: 'horizontal' | 'vertical'
  activationMode?: 'automatic' | 'manual'
  keepMounted?: boolean
  variant?: TabsVariant
  /** Panel selection uses neutral elevation by default, or the theme surface (white in light mode). */
  activeSurface?: PanelTabActiveSurface
  size?: 'sm' | 'md'
  class?: string
}
/** Convenience composition; the public parts also support externally owned panel outlets. */
export function Tabs(props: TabsProps) {
  return (
    <TabsRoot
      class={props.class}
      value={props.value}
      onValueChange={props.onValueChange}
      orientation={props.orientation}
      activationMode={props.activationMode}
    >
      <TabList
        ariaLabel={props.ariaLabel}
        variant={props.variant}
        activeSurface={props.activeSurface}
        size={props.size}
      >
        <For each={props.items}>
          {item => (
            <TabTrigger value={item.id} disabled={item.disabled}>
              {item.label}
            </TabTrigger>
          )}
        </For>
      </TabList>
      <For each={props.items}>
        {item => (
          <TabPanel value={item.id} keepMounted={props.keepMounted} padded>
            {item.content()}
          </TabPanel>
        )}
      </For>
    </TabsRoot>
  )
}
