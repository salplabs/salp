import { createEffect, createMemo, createSignal, onSettled, Show, untrack } from 'solid-js'
import {
  Button,
  Menu,
  MenuToolbar,
  MorphPopover,
  resolveMenuAction,
  type MenuItem,
  type OverlayTrigger
} from '@salplabs/ui'
import type { FeatureMenu, FeatureMenuContent } from '../runtime/editor/featureMenu'
import { featureFileChoices, groupPanelChoices, type FeatureFileChoice } from './featureMenuModel'
import { GroupPanelBody } from './GroupPanelBody'
import { FeatureFileList } from './FeatureFileList'
import { FeatureMenuHeader } from './FeatureMenuHeader'

/** The panel or menu of one tab, or of its tab group. The group has a single menu for all of them. */
export function EditorFeatureMenu(props: {
  menu: FeatureMenu | null
  tabId: string
  group?: boolean
  /** The tab has connected files, so it gets the panel. Others only have actions. */
  browse?: boolean
  renderTrigger: OverlayTrigger
}) {
  const incoming = createMemo(() => {
    const shown = props.menu?.shown()
    return shown?.tabId === props.tabId && shown.group === !!props.group ? shown : null
  })
  // The menu is gone as soon as it closes, so its last content stays for the way out.
  const [menu, setMenu] = createSignal<FeatureMenuContent | null>(
    previous => incoming() ?? (previous?.tabId === props.tabId ? previous : null)
  )
  const open = createMemo(() => !!incoming()?.open)
  const [query, setQuery] = createSignal('')
  const [picked, setPicked] = createSignal(false)
  let input: HTMLInputElement | undefined
  let pending: string[] | undefined
  createEffect(open, value => {
    if (value) {
      setQuery('')
      setPicked(false)
    }
  })
  onSettled(() => () => {
    pending = undefined
  })
  const setOpen = (value: boolean) => {
    if (value) {
      pending = undefined
      props.menu?.show(props.tabId, props.group)
    } else if (open()) props.menu?.close()
  }
  const afterClose = () =>
    untrack(() => {
      const action = pending && resolveMenuAction(menu()?.actions ?? [], pending)
      pending = undefined
      if (!incoming()) setMenu(null)
      if (action && !open()) action.onSelect?.()
    })
  /** The panel closes before an action of its bar runs, as a menu does. */
  const deferred = (groups: NonNullable<MenuItem['children']>, path: string[] = []): MenuItem[][] =>
    groups.map(group =>
      group.map(item => ({
        ...item,
        children: item.children && deferred(item.children, [...path, item.id]),
        onSelect: () => {
          pending = [...path, item.id]
          setOpen(false)
        }
      }))
    )
  const toolbarActions = createMemo(() => deferred(menu()?.actions ?? []))
  const adding = createMemo(() => menu()?.mode === 'add-files')
  // Hold the pill until the list it opens into has landed, so the panel grows once.
  const loadingPill = createMemo(() => (adding() ? !!menu()?.filesLoading : !!menu()?.loading))
  const choosing = createMemo(
    () =>
      !adding() &&
      ((!menu()?.selectedGroupId && (menu()?.groups.length ?? 0) > 1) ||
        (menu()?.mode === 'features' && !menu()?.selectedGroupId && !picked()))
  )
  const search = createMemo(() => (adding() ? (menu()?.query ?? '') : query()))
  const selectedGroup = createMemo(
    () =>
      menu()?.groups.find(group => group.id === menu()?.selectedGroupId) ??
      (menu()?.groups.length === 1 ? menu()?.groups[0] : undefined)
  )
  const canBack = createMemo(
    () =>
      !adding() && !choosing() && ((menu()?.groups.length ?? 0) > 1 || menu()?.mode === 'features')
  )
  const choices = createMemo(() => (choosing() ? featureFileChoices(menu(), search()) : []))
  const panel = createMemo(() => groupPanelChoices(menu(), search()))
  const fileCount = () => `${panel().members.length} file${panel().members.length === 1 ? '' : 's'}`
  const back = () => {
    setQuery('')
    setPicked(false)
    props.menu?.chooseGroup()
    input?.focus({ preventScroll: true })
  }
  const select = (choice: FeatureFileChoice) => {
    if (choice.kind === 'feature') {
      setPicked(true)
      setQuery('')
      if (choice.targetId) props.menu?.selectGroup(choice.targetId)
    } else if (choice.member) {
      props.menu?.selectFile(choice.member.path, choice.member.tabId ?? choice.member.openedTabId)
    }
  }
  const add = (choice: FeatureFileChoice) => {
    if (!choice.member) return
    // A regular group gains the file in the background; a feature opens its connected file.
    if (adding()) props.menu?.addFile(choice.member.path)
    else select(choice)
  }
  return (
    <Show
      when={props.browse !== false}
      fallback={
        <Menu
          open={open()}
          onOpenChange={setOpen}
          groups={menu()?.actions ?? []}
          ariaLabel="Tab actions"
          renderTrigger={props.renderTrigger}
          onAfterClose={afterClose}
        />
      }
    >
      <MorphPopover
        open={open()}
        onOpenChange={setOpen}
        ariaLabel={props.group ? 'Tab group files and actions' : 'Connected files and actions'}
        placement="bottom-start"
        class="max-w-[calc(100vw-1rem)]"
        initialFocus={() => input}
        renderTrigger={props.renderTrigger}
        onAfterClose={afterClose}
        loading={loadingPill()}
        foldOnClose={false}
        maxHeight="var(--morph-limit)"
        surfaceClass="[--morph-limit:min(31rem,var(--available-height,calc(100dvh-1rem)))] max-sm:[--morph-limit:min(57dvh,calc(var(--available-height,100dvh)*0.65))]"
        header={
          <FeatureMenuHeader
            title={
              choosing() ? 'Choose a feature' : (selectedGroup()?.label ?? menu()?.title ?? '')
            }
            icon={adding() ? 'layers' : (selectedGroup()?.icon ?? menu()?.icon ?? 'files')}
            color={adding() ? undefined : (selectedGroup()?.color ?? menu()?.color)}
            subheader={choosing() || !panel().members.length ? '' : fileCount()}
            loading={loadingPill()}
            loadingLabel={adding() ? 'Finding project files…' : 'Finding connected files…'}
            backLabel={canBack() ? 'Choose a different feature' : undefined}
            onBack={back}
            onClose={() => setOpen(false)}
          />
        }
      >
        <Show when={!choosing() && menu()?.actions.some(group => group.length)}>
          <MenuToolbar
            class="shrink-0 border-t border-[var(--salp-divider-color)] px-2 py-1"
            ariaLabel={props.group || adding() ? 'Group actions' : 'Tab actions'}
            groups={toolbarActions()}
          />
        </Show>
        <div
          data-feature-menu-body=""
          class="flex min-h-0 flex-1 flex-col gap-2 border-t border-[var(--salp-divider-color)] p-2.5"
        >
          <Show
            when={menu()?.error || menu()?.filesError}
            fallback={
              <Show
                when={!choosing()}
                fallback={
                  <FeatureFileList
                    items={choices()}
                    query={search()}
                    stage={`${menu()?.mode}:${menu()?.selectedGroupId}:${choosing()}`}
                    label="Find a feature"
                    adding={false}
                    loading={!!menu()?.loading}
                    onQueryChange={setQuery}
                    onSelect={select}
                    onFocus={() => {}}
                    onAdd={() => {}}
                    inputRef={element => {
                      input = element
                    }}
                    emptyLabel={search() ? 'No matching features' : 'No features found'}
                  />
                }
              >
                <GroupPanelBody
                  members={panel().members}
                  candidates={panel().candidates}
                  searchLabel={adding() ? 'Find a project file' : 'Find a connected file'}
                  query={search()}
                  loading={!!(menu()?.loading || menu()?.filesLoading)}
                  icon={path => props.menu?.icon(path)}
                  editors={file => props.menu?.editors(file) ?? []}
                  canRemove={panel().members.length > 1}
                  onQueryChange={value =>
                    adding() ? props.menu?.setQuery(value) : setQuery(value)
                  }
                  onSwitch={select}
                  onRemove={member => {
                    if (member.member?.tabId) props.menu?.detachFile(member.member.tabId)
                  }}
                  onAdd={add}
                  onAddAs={(choice, editorType) => {
                    if (choice.member) props.menu?.addFile(choice.member.path, editorType)
                  }}
                  stage={`${menu()?.mode}:${menu()?.selectedGroupId}`}
                  onFocusOpen={choice => {
                    const tabId = choice.member?.tabId ?? choice.member?.openedTabId
                    if (choice.member && tabId) props.menu?.focusFile(choice.member.path, tabId)
                  }}
                  inputRef={element => {
                    input = element
                  }}
                />
              </Show>
            }
          >
            <div
              role="alert"
              class="flex flex-col items-start gap-2 py-2 text-xs text-[var(--salp-text-muted)]"
            >
              <span>{menu()?.error || menu()?.filesError}</span>
              <Button
                icon="refresh-cw"
                size="xs"
                variant="ghost"
                onClick={() => props.menu?.retry()}
              >
                Try again
              </Button>
            </div>
          </Show>
        </div>
        <Show when={menu()?.status && !adding()}>
          <footer class="shrink-0 border-t border-[var(--salp-divider-color)] px-3 py-2">
            <p role="status" class="text-3xs text-[var(--salp-text-dimmed)]">
              {menu()?.status}
            </p>
          </footer>
        </Show>
      </MorphPopover>
    </Show>
  )
}
