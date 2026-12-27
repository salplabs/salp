import {
  createEffect,
  createMemo,
  createSignal,
  onSettled,
  Show,
  snapshot,
  untrack
} from 'solid-js'
import { Button, Menu, MenuToolbar, MorphPopover, type OverlayTrigger } from '@salpland/ui'
import { useEditorServices } from './useEditorServices'
import type {
  EditorFeatureMenu as MenuSnapshot,
  EditorGroupServices,
  EditorMenuItem
} from './contracts'
import { editorMenuItems } from './menuItems'
import {
  featureFileChoices,
  featureMenuActionSignature,
  groupPanelChoices,
  type FeatureFileChoice
} from './featureMenuModel'
import { GroupPanelBody } from './GroupPanelBody'
import { FeatureFileList } from './FeatureFileList'
import { FeatureMenuHeader } from './FeatureMenuHeader'

type Props = {
  menu: MenuSnapshot | null
  tabId: string
  group?: boolean
  browse?: boolean
  services: EditorGroupServices | undefined
  renderTrigger: OverlayTrigger
}

/** Presentation owns navigation only; the retained session owns files, tabs and mutations. */
export function EditorFeatureMenu(props: Props) {
  const { current: commands, value: owner } = useEditorServices(() => props.services)
  const incoming = createMemo(() =>
    props.menu?.tabId === props.tabId && props.menu.group === !!props.group ? props.menu : null
  )
  type Retained = {
    menu: MenuSnapshot
    owner: EditorGroupServices | undefined
    tabId: string
    group: boolean
  }
  const [retained, setRetained] = createSignal<Retained | null>(null)
  const menu = createMemo(() => {
    const current = incoming()
    const previous = retained()
    return (
      current ??
      (previous &&
      previous.owner === owner() &&
      previous.tabId === props.tabId &&
      previous.group === !!props.group
        ? previous.menu
        : null)
    )
  })
  const remember = () =>
    untrack(() => {
      const current = incoming()
      if (current)
        setRetained({
          menu: snapshot(current),
          owner: commands(),
          tabId: props.tabId,
          group: !!props.group
        })
    })
  // The bridge retires its live menu on close. Keep its last immutable presentation
  // until focus and both morph surfaces finish, scoped to the exact service owner.
  createEffect(
    () => ({
      current: incoming(),
      owner: owner(),
      tabId: props.tabId,
      group: !!props.group,
      loading: incoming()?.loading,
      filesLoading: incoming()?.filesLoading,
      error: incoming()?.error,
      filesError: incoming()?.filesError,
      selected: incoming()?.selectedGroupId,
      query: incoming()?.query,
      files: incoming()?.fileItems.length,
      sections: incoming()
        ?.sections.map(section => section.members.length)
        .join(',')
    }),
    next => {
      const previous = untrack(retained)
      if (
        previous &&
        (previous.owner !== next.owner ||
          previous.tabId !== next.tabId ||
          previous.group !== next.group)
      )
        setRetained(null)
      if (next.current) remember()
    }
  )
  const open = createMemo(() => !!incoming()?.open)
  const [query, setQuery] = createSignal('')
  const [picked, setPicked] = createSignal(false)
  let input: HTMLInputElement | undefined
  let latestActions: EditorMenuItem[][] = []
  let pending:
    | {
        id: string
        signature: string
        tabId: string
        group: boolean
        service: EditorGroupServices | undefined
      }
    | undefined
  let disposed = false
  createEffect(open, value => {
    if (value) {
      setQuery('')
      setPicked(false)
    }
  })
  onSettled(() => () => {
    disposed = true
    pending = undefined
  })
  createEffect(
    () => incoming()?.actions,
    actions => {
      if (actions) latestActions = actions
    }
  )
  const setOpen = (value: boolean) => {
    if (value) {
      pending = undefined
      commands()?.openMenu(props.tabId, props.group)
    } else if (open()) {
      remember()
      commands()?.setMenuOpen(false)
    }
  }
  const queueAction = (id: string) => {
    remember()
    latestActions = menu()?.actions ?? []
    const signature = featureMenuActionSignature(latestActions, id)
    if (!signature) return
    pending = { id, signature, tabId: props.tabId, group: !!props.group, service: commands() }
    commands()?.setMenuOpen(false)
  }
  const afterClose = () =>
    untrack(() => {
      const action = pending
      pending = undefined
      const allowed =
        !disposed &&
        action &&
        !props.menu?.open &&
        action.service === commands() &&
        action.tabId === props.tabId &&
        action.group === !!props.group &&
        featureMenuActionSignature(incoming()?.actions ?? latestActions, action.id) ===
          action.signature
      setRetained(null)
      if (allowed && !disposed) action.service?.runMenu(action.id)
    })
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
    commands()?.feature('changeGroup')
    input?.focus({ preventScroll: true })
  }
  const select = (choice: FeatureFileChoice) => {
    if (choice.kind === 'feature') {
      setPicked(true)
      setQuery('')
      commands()?.feature('selectGroup', choice.targetId)
    } else if (choice.member) {
      remember()
      commands()?.feature(
        'selectFile',
        choice.member.path,
        choice.member.tabId ?? choice.member.openedTabId
      )
    }
  }
  const add = (choice: FeatureFileChoice) => {
    if (!choice.member) return
    // A regular group gains the file in the background; a feature opens its connected file.
    if (adding()) commands()?.feature('addFile', choice.member.path)
    else select(choice)
  }
  // Capture the original owner and descriptor before closing; afterClose alone dispatches the guarded ticket.
  return (
    <Show
      when={props.browse !== false}
      fallback={
        <Menu
          open={open()}
          onOpenChange={setOpen}
          groups={editorMenuItems(menu()?.actions ?? [])}
          ariaLabel="Tab actions"
          renderTrigger={props.renderTrigger}
          deferSelection={false}
          onSelect={queueAction}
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
            groups={editorMenuItems(menu()?.actions ?? [])}
            onSelect={queueAction}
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
                    icons={menu()?.fileIcons ?? {}}
                    onQueryChange={setQuery}
                    onSelect={select}
                    actionOwner={owner()}
                    onFocus={() => {}}
                    onAdd={() => {}}
                    requestIcon={path => commands()?.feature('requestFileIcon', path)}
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
                  icons={menu()?.fileIcons ?? {}}
                  canRemove={panel().members.length > 1}
                  onQueryChange={value =>
                    adding() ? commands()?.feature('query', value) : setQuery(value)
                  }
                  onSwitch={select}
                  onRemove={member => {
                    if (member.member?.tabId)
                      commands()?.feature('detachFile', undefined, member.member.tabId)
                  }}
                  onAdd={add}
                  onAddAs={(choice, editorType) => {
                    if (choice.member)
                      commands()?.feature('addFile', choice.member.path, editorType)
                  }}
                  stage={`${menu()?.mode}:${menu()?.selectedGroupId}`}
                  actionOwner={owner()}
                  onFocusOpen={choice => {
                    if (choice.member)
                      commands()?.feature(
                        'focusFile',
                        choice.member.path,
                        choice.member.tabId ?? choice.member.openedTabId
                      )
                  }}
                  requestIcon={path => commands()?.feature('requestFileIcon', path)}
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
                onClick={() => commands()?.feature('retry')}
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
