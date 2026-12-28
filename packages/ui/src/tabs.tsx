import {
  children,
  createContext,
  createSignal,
  For,
  merge,
  omit,
  onSettled,
  useContext
} from 'solid-js'
import { Dynamic, type JSX } from '@solidjs/web'
import { Tabs as UiTabs, TabsIndicator, TabsList, TabsPanel, TabsTab } from '@ui-sdk/solid/tabs'
import { callEvent } from './events'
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
const AppearanceContext = createContext<Appearance | null>(null)
const RootContext = createContext<{ disabled: () => boolean } | null>(null)
export type TabsRootProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'onChange' | 'id'> & {
  id?: string
  value: string
  onValueChange: (value: string) => void
  orientation?: 'horizontal' | 'vertical'
  activationMode?: 'automatic' | 'manual'
  disabled?: boolean
}
/** ui-sdk's tabs. They report only user selections, so a controlled value may name a missing tab. */
export function TabsRoot(props: TabsRootProps) {
  const rest = omit(
    props,
    'value',
    'onValueChange',
    'orientation',
    'activationMode',
    'disabled',
    'children',
    'class',
    'style'
  )
  return (
    <RootContext value={{ disabled: () => !!props.disabled }}>
      <UiTabs
        {...rest}
        style={props.style || undefined}
        class={classes(t.root, props.class)}
        value={props.value}
        onValueChange={(value, details) => {
          if (props.disabled || value === null) return details.cancel()
          if (value !== props.value) props.onValueChange(value)
        }}
        orientation={props.orientation ?? 'horizontal'}
        activation={props.activationMode ?? 'automatic'}
      >
        {props.children}
      </UiTabs>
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
const NAVIGATION_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'])
export function TabList(props: TabListProps) {
  const rest = omit(
    props,
    'ariaLabel',
    'variant',
    'activeSurface',
    'size',
    'keyboardNavigation',
    'class',
    'children',
    'onKeyDown',
    'style'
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
  // The first measured position paints in place; only later selection changes glide.
  const [ready, setReady] = createSignal(false)
  onSettled(() => {
    if (typeof requestAnimationFrame !== 'function') return
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => setReady(true))
    })
    return () => cancelAnimationFrame(frame)
  })
  return (
    <AppearanceContext value={appearance}>
      <TabsList
        {...rest}
        style={props.style || undefined}
        aria-label={props.ariaLabel}
        data-variant={appearance.variant}
        data-size={appearance.size}
        onKeyDown={(event: KeyboardEvent & { currentTarget: HTMLDivElement }) => {
          callEvent(props.onKeyDown, event)
          // A workbench controller that owns the arrows keeps ui-sdk's navigation out.
          if (props.keyboardNavigation === false && NAVIGATION_KEYS.has(event.key))
            event.preventDefault()
        }}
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
        {appearance.variant === 'segmented' && (
          <TabsIndicator
            class={t.segmentedIndicator}
            data-ready={ready() || undefined}
            aria-hidden="true"
          />
        )}
        {props.children}
      </TabsList>
    </AppearanceContext>
  )
}

export type TabTriggerProps = Omit<JSX.HTMLAttributes<HTMLElement>, 'id'> & {
  id?: string
  value: string
  disabled?: boolean
  as?: 'button' | 'div'
  controlsId?: string
  /** Delay pointer selection until click when a drag controller owns pointer-down. */
  selectOnPointerDown?: boolean
}
// Both native tag variants share HTMLElement events and recursively composed refs.
const NativeTab = Dynamic as (
  props: JSX.HTMLAttributes<HTMLElement> & { component: 'button' | 'div'; type?: 'button' }
) => JSX.Element
function outsideOnly<E extends Event>(
  blocked: () => boolean,
  handler: JSX.EventHandlerUnion<HTMLElement, E> | undefined
): JSX.EventHandler<HTMLElement, E> | undefined {
  if (!handler) return undefined
  return event => {
    if (blocked()) return
    if (event.target instanceof Node && !event.currentTarget.contains(event.target)) return
    callEvent(handler, event)
  }
}
export function TabTrigger(props: TabTriggerProps) {
  const root = useContext(RootContext)
  const disabled = () => !!(props.disabled || root?.disabled())
  // Actions inside the tab read its availability, so they render within this context.
  return (
    <TabActionContext value={{ disabled }}>
      <TabTriggerContent {...props} disabled={disabled()} />
    </TabActionContext>
  )
}
function TabTriggerContent(props: TabTriggerProps) {
  const appearance = useContext(AppearanceContext)
  const label = children(() => props.children)
  const disabled = () => !!props.disabled
  const own = omit(
    props,
    'as',
    'value',
    'disabled',
    'controlsId',
    'selectOnPointerDown',
    'class',
    'children',
    'style'
  )
  // Solid bubbles events from portaled content, like a tab's popover, through its logical host.
  const rest = merge(own, {
    get onClick() {
      return outsideOnly(disabled, props.onClick)
    },
    get onDblClick() {
      return outsideOnly(disabled, props.onDblClick)
    },
    get onContextMenu() {
      return outsideOnly(disabled, props.onContextMenu)
    },
    get onKeyDown() {
      return outsideOnly(disabled, props.onKeyDown)
    }
  })
  return (
    <>
      <TabsTab
        {...(rest as Omit<typeof rest, 'onPointerDown' | 'onMouseDown' | 'ref'>)}
        ref={props.ref as JSX.HTMLAttributes<HTMLButtonElement>['ref']}
        style={props.style || undefined}
        value={props.value}
        disabled={disabled()}
        onPointerDown={(event: PointerEvent & { currentTarget: HTMLElement }) => {
          callEvent(props.onPointerDown, event)
          // A drag controller owns pointer-down; the click that follows still selects.
          if (props.selectOnPointerDown === false) event.preventDefault()
        }}
        onMouseDown={(event: MouseEvent & { currentTarget: HTMLElement }) => {
          callEvent(props.onMouseDown, event)
          if (props.selectOnPointerDown === false) event.preventDefault()
        }}
        data-active-surface={appearance?.variant === 'panel' ? appearance.activeSurface : undefined}
        class={classes(
          t.trigger,
          appearance?.variant === 'strip'
            ? t.stripTrigger
            : appearance?.variant === 'panel'
              ? t.panelTrigger
              : t.segmentedTrigger,
          appearance?.variant === 'panel' &&
            (appearance.activeSurface === 'surface'
              ? t.panelSurfaceTrigger
              : t.panelNeutralTrigger),
          appearance?.size === 'sm' && t.small,
          props.class
        )}
        render={attributes => (
          <NativeTab
            {...merge(attributes as JSX.HTMLAttributes<HTMLElement>, {
              // The tab's own press focuses and selects it, so it ignores portaled clicks too.
              get onClick() {
                return outsideOnly(
                  () => false,
                  (attributes as JSX.HTMLAttributes<HTMLElement>).onClick
                )
              },
              get 'aria-controls'() {
                return (
                  props.controlsId ??
                  (attributes as JSX.HTMLAttributes<HTMLElement>)['aria-controls']
                )
              }
            })}
            component={props.as ?? 'button'}
            type={props.as === 'div' ? undefined : 'button'}
          >
            {label()}
          </NativeTab>
        )}
      />
    </>
  )
}

export type TabPanelProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'id'> & {
  id?: string
  value: string
  keepMounted?: boolean
  padded?: boolean
}
export function TabPanel(props: TabPanelProps) {
  const rest = omit(props, 'value', 'keepMounted', 'padded', 'children', 'class', 'style')
  return (
    <TabsPanel
      {...rest}
      style={props.style || undefined}
      value={props.value}
      keepMounted={props.keepMounted}
      class={classes(t.panel, props.padded && t.panelPadded, props.class)}
    >
      {props.children}
    </TabsPanel>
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
