import { For, Show } from 'solid-js'
import { ActionCard, Button, Icon } from '@salplabs/ui'
import type { ProjectHubCapabilities } from '@salplabs/ide-runtime/protocol'

const features: { icon: string; title: string; text: string; nativeText?: string }[] = [
  {
    icon: 'boxes',
    title: 'One workspace',
    text: 'Behavior and resource packs together, under source control.'
  },
  {
    icon: 'eye',
    title: 'Live previews',
    text: 'Models, particles, and structures update as you edit.'
  },
  {
    icon: 'hammer',
    title: 'Build ready',
    text: 'Validate and package when your idea is ready to ship.',
    // A browser can't reach Minecraft.
    nativeText: 'Your world in Minecraft reloads as you build.'
  }
]
export function LibraryWelcome(props: {
  hub: ProjectHubCapabilities
  busy: boolean
  preparing: boolean
  canCreate: boolean
  onCreate(): void
  onOpen(): void
  onImport(): void
  onLink(): void
}) {
  return (
    <section
      class="mx-auto flex max-w-2xl flex-col items-center pt-4 text-center md:pt-10"
      data-testid="library-content"
    >
      <img src="/pwa-192.png" width="64" height="64" alt="Salp" class="size-16 object-contain" />
      <h1 class="mt-6 text-3xl leading-tight font-semibold tracking-tight text-balance text-[var(--salp-text-highlighted)] sm:text-4xl">
        Build something worth opening in Minecraft.
      </h1>
      <p class="mt-4 max-w-md text-sm leading-6 text-balance text-[var(--salp-text-muted)] sm:text-base sm:leading-7">
        Keep every pack, file, and build of your add-on in one focused workspace.
      </p>
      <div class="mt-10 grid w-full gap-3 text-start sm:grid-cols-[1.2fr_1fr]">
        <ActionCard
          data-testid="hub-create"
          class="sm:p-5"
          emphasis="primary"
          icon="plus"
          title="Create a new project"
          description="Start with empty packs that are ready to build."
          disabled={!props.canCreate}
          loading={props.preparing}
          onClick={() => props.onCreate()}
        />
        <div class="grid gap-3">
          <ActionCard
            data-testid="hub-open"
            icon="folder-open"
            title="Open an existing project"
            description="Pick a project folder on this device."
            disabled={props.busy || !(props.hub.canOpenFolder || props.hub.canUseNative)}
            onClick={() => props.onOpen()}
          />
          <Show when={props.hub.canLinkLibrary}>
            <ActionCard
              data-testid="hub-link"
              icon="folder-tree"
              title="Link a projects folder"
              description="List every project inside automatically."
              disabled={props.busy}
              onClick={() => props.onLink()}
            />
          </Show>
        </div>
      </div>
      <Button
        data-testid="hub-import"
        class="mt-4"
        size="sm"
        variant="ghost"
        icon="file-input"
        disabled={props.busy}
        onClick={props.onImport}
      >
        Open files or import project
      </Button>
      <ul class="mt-12 grid w-full gap-5 border-t border-[var(--salp-divider-color)] pt-8 text-start sm:grid-cols-3">
        <For each={features}>
          {feature => (
            <li class="flex gap-3">
              <Icon
                name={feature.icon}
                size={16}
                class="mt-0.5 shrink-0 text-[var(--salp-accent)]"
              />
              <div>
                <p class="text-sm font-medium text-[var(--salp-text-highlighted)]">
                  {feature.title}
                </p>
                <p class="mt-1 text-xs leading-5 text-[var(--salp-text-muted)]">
                  {props.hub.canUseNative && feature.nativeText ? feature.nativeText : feature.text}
                </p>
              </div>
            </li>
          )}
        </For>
      </ul>
    </section>
  )
}
