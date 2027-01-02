import { createMemo, For, onSettled, Show } from 'solid-js'
import {
  Button,
  Menu,
  Icon,
  MenuGroup,
  Spinner,
  Tooltip,
  type MenuItem,
  ToolbarButton,
  classes
} from '@salplabs/ui'
import type { WorkbenchCommands, WorkbenchState } from '../host'
import { CommandBarView } from '../commandBar/ui/CommandBarView'
import { ProjectIcon } from './ProjectIcon'
import { profileIcon } from '~/builds/buildProfiles'
import { shellStyles as s } from './shell.styles'

/**
 * What the profile picker offers: the profiles, what the active one connects
 * to (its world, folder, server or QR code), and the agent drafts to test there. Exporting, linting and
 * debugging stay in the menu bar and command palette.
 */
const inProfileMenu = (actionId: string) =>
  actionId.startsWith('work.profile.') ||
  actionId.startsWith('work.dedicatedServer.') ||
  actionId.startsWith('work.test.') ||
  [
    'work.editProfiles',
    'work.launch',
    'work.minecraftFolder',
    'work.connectMinecraft',
    'work.reloadMinecraft',
    'work.leaveMinecraftWorld',
    'work.minecraftSync.enable',
    'work.showQrCode'
  ].includes(actionId)

const SEARCH_WIDTH = 416
const SEARCH_MIN = 180
const SEARCH_ICON = 30

export function ShellTitlebar(props: {
  state: Pick<
    WorkbenchState,
    | 'build'
    | 'commandBar'
    | 'hasEditor'
    | 'libraryVisible'
    | 'hasProject'
    | 'menus'
    | 'navigation'
    | 'output'
    | 'platform'
    | 'project'
    | 'recentProjects'
    | 'restore'
    | 'runtimeKind'
    | 'shortcuts'
  >
  commands: Pick<
    WorkbenchCommands,
    'openMenu' | 'openRecentProject' | 'runAction' | 'toggleSidebarRegion' | 'windowControl'
  >
}) {
  const snapshot = () => props.state
  const commands = props.commands
  const menus = createMemo(() => snapshot().menus)
  const recentProjects = createMemo(() => snapshot().recentProjects)
  const native = () => snapshot().runtimeKind === 'tauri'
  // The project being restored names the switcher before it finishes opening.
  const projectName = () => snapshot().project?.name ?? snapshot().restore.project?.name
  const nativeMac = () => native() && snapshot().platform === 'mac'
  // A browser's Build downloads a file, so the profile connects to nothing here.
  const offersProfileAction = (id: string) =>
    inProfileMenu(id) && !(snapshot().build.exports && id === 'work.launch')
  const profileMenu = () =>
    ['Build', 'Run']
      .flatMap(label => menus().filter(group => group.label === label))
      .flatMap(group =>
        group
          .items()
          .map(section => section.filter(item => offersProfileAction(item.id)))
          .filter(section => section.length > 0)
      )
  const collapsedMenu = () => [
    menus().map(group => ({
      id: `menu:${group.id}`,
      label: group.label,
      children: group.items()
    }))
  ]
  const projectMenu = (): MenuItem[][] => [
    [
      {
        id: 'library',
        label: 'Library',
        icon: <Icon name="library" />,
        onSelect: () => commands.runAction('file.manageProjects')
      }
    ],
    ...(recentProjects().length
      ? [
          recentProjects().map(project => ({
            id: project.id,
            label: project.name,
            icon: <ProjectIcon project={project} />,
            onSelect: () => commands.openRecentProject(project.id)
          }))
        ]
      : []),
    [
      {
        id: 'open',
        label: 'Open Folder…',
        icon: <Icon name="folder-open" />,
        onSelect: () => commands.runAction('file.openFolder')
      }
    ]
  ]
  const buildLabel = createMemo(() => {
    const build = snapshot().build
    const label = !build.busy
      ? 'Build'
      : build.elapsedMs < 1000
        ? 'Building'
        : `${(build.elapsedMs / 1000).toFixed(1)}s`
    return build.tested ? `${label}: ${build.tested}` : label
  })
  const buildTitle = () =>
    snapshot().build.busy
      ? `Cancel build${snapshot().build.progress ? `: ${snapshot().build.progress}` : ''}`
      : snapshot().build.phase === 'success'
        ? 'Last build succeeded — build again'
        : snapshot().build.phase === 'error'
          ? 'Last build failed — build again'
          : snapshot().build.exports
            ? 'Build and download'
            : snapshot().build.tested
              ? `Build “${snapshot().build.tested}”, not kept in your project yet`
              : 'Build project'
  let header: HTMLElement | undefined,
    leading: HTMLDivElement | undefined,
    actions: HTMLDivElement | undefined
  // Equal side columns keep the search on the window's center line; it takes
  // only the width left after the wider side, and folds to an icon below a usable field.
  const fitSearch = () => {
    if (!header || !leading || !actions) return
    const style = getComputedStyle(header)
    const content =
      header.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
    const gap = parseFloat(style.columnGap) || 0
    const free = content - 2 * Math.max(leading.offsetWidth, actions.offsetWidth) - 2 * gap
    const width = Math.min(SEARCH_WIDTH, Math.floor(free))
    header.style.setProperty(
      '--salp-titlebar-search',
      `${width >= SEARCH_MIN ? width : SEARCH_ICON}px`
    )
  }
  onSettled(() => {
    const observer =
      typeof ResizeObserver === 'function' ? new ResizeObserver(fitSearch) : undefined
    for (const element of [header, leading, actions]) if (element) observer?.observe(element)
    if (!observer) fitSearch()
    return () => observer?.disconnect()
  })
  return (
    <header
      ref={header}
      class={s.titlebar}
      data-native={native() ? '' : undefined}
      data-tauri-drag-region={native() ? 'deep' : undefined}
    >
      <div ref={leading} class={s.titleLeading}>
        <Button
          variant="ghost"
          class={s.brand}
          aria-label="Show project library"
          leading={<img src="/pwa-192.png" alt="" width="18" height="18" class={s.brandImage} />}
          onClick={() => commands.runAction('file.manageProjects')}
        />
        <Icon name="slash" size={14} class={s.titleSlash} />
        <Menu
          groups={projectMenu()}
          ariaLabel={projectName() ? `Project ${projectName()}: switch project` : 'Switch project'}
          renderTrigger={attributes => (
            <Button
              {...attributes}
              variant="ghost"
              class={s.projectSwitcher}
              trailingIcon="chevrons-up-down"
              leading={
                <Show
                  when={snapshot().project}
                  fallback={
                    // As wide as the project's icon, which takes its place.
                    <span class={s.projectIconSpace}>
                      <Icon name={snapshot().restore.project ? 'folder' : 'library'} />
                    </span>
                  }
                >
                  {project => <ProjectIcon project={project()} />}
                </Show>
              }
              children={<span class={s.projectName}>{projectName() ?? 'Library'}</span>}
            />
          )}
        />
        <Show when={!nativeMac()}>
          <MenuGroup density="compact" class={s.menubar} ariaLabel="Application menus">
            <For each={menus()} keyed={menu => menu.id}>
              {menu => (
                <Menu
                  label={menu().label}
                  triggerClass={s.menuTrigger}
                  groups={menu().items()}
                  onOpenChange={open => {
                    if (open) commands.openMenu(menu().id)
                  }}
                />
              )}
            </For>
          </MenuGroup>
          <div class={s.collapsedMenu}>
            <Menu
              ariaLabel="Application menu"
              groups={collapsedMenu()}
              onOpenChange={open => {
                if (open) for (const menu of menus()) commands.openMenu(menu.id)
              }}
              renderTrigger={attributes => (
                <ToolbarButton
                  {...attributes}
                  icon="menu"
                  label="Application menu"
                  tooltip="Menu"
                />
              )}
            />
          </div>
        </Show>
      </div>
      <div class={s.titleCenter}>
        <CommandBarView
          bar={snapshot().commandBar}
          class={s.search}
          pill={{
            label: snapshot().libraryVisible
              ? 'Search projects and commands'
              : 'Search files and commands',
            placeholder: snapshot().libraryVisible
              ? 'Search projects…'
              : projectName()
                ? `Search ${projectName()}…`
                : 'Search files and commands…',
            shortcuts: snapshot().shortcuts.quickOpen,
            disabled: !snapshot().hasEditor && !snapshot().libraryVisible
          }}
        />
      </div>
      <div ref={actions} class={s.titleActions}>
        <Show when={snapshot().hasProject}>
          <div role="group" aria-label="Build" class={s.build}>
            <Menu
              ariaLabel="Profiles"
              groups={profileMenu()}
              placement="bottom-end"
              renderTrigger={attributes => (
                <Button
                  {...attributes}
                  variant="ghost"
                  size="sm"
                  class={s.buildProfile}
                  data-build-menu=""
                  aria-label={`Profile ${snapshot().build.profile}, change profile`}
                  leading={<Icon name={profileIcon(snapshot().build.profile)} size={14} />}
                  label={snapshot().build.profile}
                  trailingIcon="chevrons-up-down"
                />
              )}
            />
            <Tooltip
              content={buildTitle()}
              shortcuts={snapshot().build.busy ? [] : snapshot().shortcuts.build}
              placement="bottom"
              trigger={attributes => (
                <Button
                  {...attributes}
                  tone="primary"
                  variant="solid"
                  size="sm"
                  class={s.buildMain}
                  aria-label={
                    snapshot().build.busy
                      ? 'Cancel build'
                      : snapshot().build.tested
                        ? `Build ${snapshot().build.tested}`
                        : 'Build project'
                  }
                  label={buildLabel()}
                  leading={
                    <span class={s.buildIcon}>
                      <Show
                        when={snapshot().build.busy}
                        fallback={<Icon name="hammer" size={14} />}
                      >
                        <Spinner size="xs" class="group-hover/build-main:opacity-0" />
                        <Icon name="square" class={s.buildStop} size={11} />
                      </Show>
                      <Show when={['success', 'error'].includes(snapshot().build.phase)}>
                        <span class={s.buildResult} data-phase={snapshot().build.phase} />
                      </Show>
                    </span>
                  }
                  onClick={() =>
                    commands.runAction(snapshot().build.busy ? 'work.cancelBuild' : 'work.build')
                  }
                />
              )}
            />
            <Show when={snapshot().build.tested}>
              {title => (
                <ToolbarButton
                  icon="x"
                  label={`Stop testing ${title()} and build the project`}
                  tooltip="Stop testing"
                  size="xs"
                  variant="ghost"
                  onClick={() => commands.runAction('work.test.stop')}
                />
              )}
            </Show>
          </div>
          <div class={s.layoutToggles}>
            <ToolbarButton
              class={s.layoutToggle}
              icon="panel-left"
              label="Toggle Primary Sidebar"
              size="xs"
              variant="ghost"
              aria-pressed={snapshot().navigation.regions.left ? 'true' : 'false'}
              data-active={snapshot().navigation.regions.left ? '' : undefined}
              onClick={() => commands.toggleSidebarRegion('left')}
            />
            <ToolbarButton
              class={s.layoutToggle}
              icon="panel-right"
              label="Toggle Secondary Sidebar"
              size="xs"
              variant="ghost"
              aria-pressed={snapshot().navigation.regions.right ? 'true' : 'false'}
              data-active={snapshot().navigation.regions.right ? '' : undefined}
              onClick={() => commands.toggleSidebarRegion('right')}
            />
            <ToolbarButton
              class={s.layoutToggle}
              icon="panel-bottom"
              label="Toggle Bottom Panel"
              size="xs"
              variant="ghost"
              aria-pressed={snapshot().output.open ? 'true' : 'false'}
              data-active={snapshot().output.open ? '' : undefined}
              onClick={() => commands.runAction('work.toggleConsole')}
            />
          </div>
        </Show>
        <Show when={native() && !nativeMac()}>
          <div class={s.windowControls}>
            <ToolbarButton
              class={s.windowControl}
              icon="minus"
              label="Minimize window"
              size="xs"
              variant="ghost"
              onClick={() => commands.windowControl('minimize')}
            />
            <ToolbarButton
              class={s.windowControl}
              icon="square"
              label="Maximize window"
              size="xs"
              variant="ghost"
              onClick={() => commands.windowControl('maximize')}
            />
            <ToolbarButton
              class={classes(s.windowControl, s.windowClose)}
              icon="x"
              label="Close window"
              size="xs"
              variant="ghost"
              onClick={() => commands.windowControl('close')}
            />
          </div>
        </Show>
      </div>
    </header>
  )
}
