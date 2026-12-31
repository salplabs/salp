import { createEffect, createMemo, createSignal, For, Show, untrack } from 'solid-js'
import {
  Alert,
  Button,
  Checkbox,
  ChoiceCards,
  Collapsible,
  FilePicker,
  Input,
  Select,
  Spinner,
  Switch,
  Textarea,
  Window,
  type WindowHandle
} from '@salplabs/ui'
import type { LibraryDependencies } from '../runtime/serviceContracts'
import type { CreateProjectResult, LibraryCreateRequest } from '../../app/utils/libraryTypes'
import {
  availableStarterFiles,
  destinationKey,
  isPng,
  namespaceError,
  newProjectValues,
  projectDestinationOptions,
  projectNameError,
  projectNamespace,
  projectScaffold,
  readNewProjectPreferences,
  takenProjectNames,
  withCatalogDefaults,
  writeNewProjectPreferences,
  type NewProjectValues
} from '../../app/utils/newProject'

/** Pack icons are small squares; larger files are almost certainly the wrong image. */
const MAX_ICON_BYTES = 1024 * 1024

/**
 * One page: name, what it contains and where it lives; everything else is
 * optional. The window stays open while the project is created and closes
 * once it opened; a failure is shown here with the draft intact.
 */
export function NewProjectWindow(props: {
  workspace: LibraryDependencies['library']['workspace']
  open: boolean
  onClose(): void
  onCreate(request: LibraryCreateRequest): Promise<CreateProjectResult>
  onLink(): void
  onAfterClose?(): void
}) {
  let window: WindowHandle | undefined
  const catalog = () => props.workspace.scaffoldCatalog()
  const blank = newProjectValues(null)
  const [values, setValues] = createSignal<NewProjectValues>(blank)
  const [initial, setInitial] = createSignal<NewProjectValues>(blank)
  const [initialDestination, setInitialDestination] = createSignal<string | null>(null)
  const [destination, setDestination] = createSignal<string | null>(null)
  const [submitted, setSubmitted] = createSignal(false)
  const [creating, setCreating] = createSignal(false)
  const [createError, setCreateError] = createSignal<string | null>(null)
  const [readingIcon, setReadingIcon] = createSignal(false)
  const [iconError, setIconError] = createSignal<string | null>(null)
  const [moreOpen, setMoreOpen] = createSignal(false)
  const update = (patch: Partial<NewProjectValues>) => {
    setCreateError(null)
    setValues(current => ({ ...current, ...patch }))
  }
  let attempt = 0
  let iconRequest = 0

  createEffect(
    createMemo(() => props.open),
    open => {
      attempt++
      iconRequest++
      setReadingIcon(false)
      if (!open) return
      const saved = readNewProjectPreferences()
      const fresh = untrack(() => newProjectValues(catalog(), saved.author ?? ''))
      setValues(fresh)
      setInitial(fresh)
      setSubmitted(false)
      setCreating(false)
      setCreateError(null)
      setIconError(null)
      setMoreOpen(false)
      setDestination(null)
      setInitialDestination(
        saved.destination
          ? destinationKey({ value: saved.destination, libraryId: saved.libraryId })
          : null
      )
    }
  )
  // A catalog that arrives after opening fills the type and version, keeping edits.
  createEffect(createMemo(catalog), loaded =>
    untrack(() => {
      if (!loaded) return
      setValues(current => withCatalogDefaults(current, loaded))
      setInitial(current => withCatalogDefaults(current, loaded))
    })
  )

  const destinations = createMemo(() =>
    projectDestinationOptions(props.workspace.hub(), props.workspace.libraries())
  )
  const defaultDestination = createMemo(
    () =>
      destinations().find(option => destinationKey(option) === initialDestination()) ??
      destinations()[0] ??
      null
  )
  const selectedDestination = createMemo(
    () =>
      destinations().find(option => destinationKey(option) === destination()) ??
      defaultDestination()
  )
  const reserved = () => catalog()?.reservedNamespaces ?? []
  const nameError = createMemo(() =>
    projectNameError(
      values().name,
      takenProjectNames(props.workspace.catalogProjects(), selectedDestination())
    )
  )
  const derivedNamespace = () => projectNamespace(values().name)
  const namespace = () => values().namespace || derivedNamespace()
  /** An explicit namespace is checked in More options; a derived one under the name. */
  const namespaceProblem = createMemo(() => namespaceError(values().namespace, reserved()))
  const derivedProblem = createMemo(() =>
    values().namespace ? null : namespaceError(derivedNamespace(), reserved())
  )
  const starterFiles = createMemo(() =>
    catalog() ? availableStarterFiles(catalog()!, values()) : []
  )
  const dirty = () =>
    readingIcon() ||
    selectedDestination() !== defaultDestination() ||
    JSON.stringify({ ...values(), icon: !!values().icon }) !==
      JSON.stringify({ ...initial(), icon: !!initial().icon })
  const blocked = () =>
    !catalog()
      ? 'Loading project options…'
      : !selectedDestination()
        ? 'Choose where to store the project.'
        : null
  const canCreate = () =>
    !nameError() &&
    !derivedProblem() &&
    !namespaceProblem() &&
    !blocked() &&
    !readingIcon() &&
    !creating() &&
    !props.workspace.loading()

  async function submit() {
    setSubmitted(true)
    if (namespaceProblem()) setMoreOpen(true)
    const place = selectedDestination()
    const loaded = catalog()
    if (!canCreate() || !place || !loaded) return
    const scaffold = projectScaffold(loaded, values())
    if (!scaffold) return
    writeNewProjectPreferences({
      author: scaffold.author || undefined,
      destination: place.value,
      libraryId: place.libraryId
    })
    const request = ++attempt
    setCreating(true)
    setCreateError(null)
    let result: CreateProjectResult
    try {
      result = await props.onCreate({
        ...scaffold,
        destination: place.value,
        libraryId: place.libraryId
      })
    } catch (cause) {
      result = { kind: 'failed', message: cause instanceof Error ? cause.message : String(cause) }
    }
    if (request !== attempt) return
    setCreating(false)
    if (result.kind === 'created') props.onClose()
    else if (result.kind === 'failed') setCreateError(result.message)
  }

  function cancelIconRead(error: string | null) {
    iconRequest++
    setReadingIcon(false)
    setIconError(error)
  }

  async function chooseIcon(file: File) {
    const request = ++iconRequest
    setReadingIcon(true)
    setIconError(null)
    try {
      const bytes = new Uint8Array(await file.arrayBuffer())
      if (request !== iconRequest || !props.open) return
      if (!isPng(bytes)) {
        setIconError(`${file.name} is not a PNG image.`)
        return
      }
      update({ icon: { name: file.name, bytes } })
    } catch {
      if (request === iconRequest && props.open) setIconError(`Could not read ${file.name}.`)
    } finally {
      if (request === iconRequest) setReadingIcon(false)
    }
  }

  const toggle = (list: readonly string[], id: string, on: boolean) =>
    on ? [...new Set([...list, id])] : list.filter(entry => entry !== id)

  return (
    <Window
      windowRef={handle => {
        window = handle
      }}
      open={props.open}
      onOpenChange={open => {
        if (!open) props.onClose()
      }}
      onAfterClose={props.onAfterClose}
      title="New project"
      icon="folder-plus"
      description="Name your project and pick what it contains."
      size="lg"
      busy={creating() || props.workspace.loading()}
      dirty={dirty()}
      onPrimary={() => void submit()}
      primaryDisabled={!canCreate()}
      footer={
        <div class="flex w-full flex-wrap items-center justify-end gap-2">
          <Show when={submitted() && (namespaceProblem() || blocked())}>
            <p role="status" class="me-auto text-xs text-[var(--salp-text-muted)]">
              {namespaceProblem() ? 'Check the namespace in More options.' : blocked()}
            </p>
          </Show>
          <Button
            variant="ghost"
            disabled={creating() || props.workspace.loading()}
            onClick={() => window?.requestClose()}
          >
            Cancel
          </Button>
          <Button
            tone="primary"
            icon="folder-plus"
            loading={creating() || props.workspace.loading()}
            loadingLabel="Creating…"
            disabled={!catalog() || readingIcon() || (submitted() && !canCreate())}
            onClick={() => void submit()}
          >
            Create project
          </Button>
        </div>
      }
    >
      <Show
        when={catalog()}
        fallback={
          <p
            role="status"
            class="flex items-center justify-center gap-2 py-16 text-sm text-[var(--salp-text-muted)]"
          >
            <Spinner size="sm" />
            Loading project options…
          </p>
        }
      >
        {loaded => (
          <fieldset
            class="m-0 min-w-0 space-y-5 border-0 p-0"
            disabled={creating()}
            data-new-project
          >
            <Show when={createError()}>
              {message => (
                <Alert tone="danger" title="Could not create the project" description={message()} />
              )}
            </Show>
            <Input
              label="Project name"
              required
              placeholder="My Bedrock add-on"
              value={values().name}
              description={
                namespace() && !derivedProblem() ? (
                  <>
                    Identifiers start with <span class="font-mono">{namespace()}:</span>
                  </>
                ) : undefined
              }
              error={
                submitted() || values().name
                  ? (nameError() ??
                    (derivedProblem()
                      ? `${derivedProblem()} Rename the project or set a namespace in More options.`
                      : undefined))
                  : undefined
              }
              onValueChange={name => update({ name })}
            />
            <section class="space-y-2">
              <h2 class="text-sm font-medium">What are you making?</h2>
              <ChoiceCards
                ariaLabel="Project type"
                columns={3}
                options={loaded().projectTypes.map(type => ({
                  value: type.id,
                  label: type.label,
                  description: type.description,
                  icon: type.icon
                }))}
                value={values().type}
                onValueChange={type => update({ type })}
                disabled={props.workspace.loading()}
              />
            </section>
            <section class="space-y-2">
              <h2 class="text-sm font-medium">Where should it live?</h2>
              <ChoiceCards
                ariaLabel="Project storage"
                options={destinations().map(option => ({
                  value: destinationKey(option),
                  label: option.label,
                  description: option.description,
                  icon: option.icon
                }))}
                value={selectedDestination() ? destinationKey(selectedDestination()!) : null}
                onValueChange={setDestination}
                disabled={props.workspace.loading()}
              />
              <Show when={!destinations().length}>
                <Alert
                  tone="warning"
                  title="No project storage is available"
                  description="Use a browser with local storage support or open Salp in the desktop app."
                />
              </Show>
              <Show when={props.workspace.hub().canLinkLibrary}>
                <Button
                  variant="ghost"
                  size="sm"
                  icon="link"
                  disabled={props.workspace.loading()}
                  onClick={() => window?.requestDiscard(props.onLink)}
                >
                  Link another projects folder
                </Button>
              </Show>
            </section>
            <Collapsible
              label="More options"
              description="Namespace, author, version, experiments and starter files"
              variant="card"
              density="compact"
              open={moreOpen()}
              onOpenChange={setMoreOpen}
            >
              <div class="grid gap-3 sm:grid-cols-2">
                <Input
                  label="Namespace"
                  description="Prefix for every identifier, like my_addon:ruby_sword."
                  placeholder={derivedNamespace() || 'my_addon'}
                  value={values().namespace}
                  error={namespaceProblem() ?? undefined}
                  onValueChange={value => update({ namespace: value.trim() })}
                />
                <Input
                  label="Author"
                  placeholder="Your name or studio"
                  value={values().author}
                  onValueChange={author => update({ author })}
                />
                <Textarea
                  class="sm:col-span-2"
                  label="Description"
                  placeholder="A short description of your add-on."
                  value={values().description}
                  onValueChange={description => update({ description })}
                />
                <Show when={loaded().targetVersions.length}>
                  <Select
                    label="Target version"
                    description="Minecraft version used for validation and manifests."
                    options={[...loaded().targetVersions]
                      .reverse()
                      .map(value => ({ value, label: value }))}
                    value={values().targetVersion}
                    onValueChange={targetVersion => targetVersion && update({ targetVersion })}
                  />
                </Show>
                <div class="flex flex-col gap-1 text-sm">
                  <span>Pack icon</span>
                  <div class="flex flex-wrap items-center gap-2">
                    <FilePicker
                      label={values().icon ? 'Replace icon…' : 'Choose icon…'}
                      aria-label="Pack icon"
                      icon="image"
                      variant="outline"
                      accept={['image/png', '.png']}
                      maxSize={MAX_ICON_BYTES}
                      droppable
                      onFile={file => void chooseIcon(file)}
                      onReject={cancelIconRead}
                    />
                    <Show when={values().icon}>
                      {icon => (
                        <>
                          <span class="min-w-0 truncate text-xs">{icon().name}</span>
                          <Button
                            size="xs"
                            variant="ghost"
                            icon="x"
                            aria-label="Remove pack icon"
                            onClick={() => {
                              cancelIconRead(null)
                              update({ icon: null })
                            }}
                          />
                        </>
                      )}
                    </Show>
                  </div>
                  <Show
                    when={iconError()}
                    fallback={
                      <span class="text-xs text-[var(--salp-text-muted)]">
                        {readingIcon() ? 'Reading icon…' : 'Square PNG, copied into every pack.'}
                      </span>
                    }
                  >
                    {message => (
                      <span role="alert" class="text-xs text-[var(--salp-danger)]">
                        {message()}
                      </span>
                    )}
                  </Show>
                </div>
              </div>
              <Show when={loaded().experimentalGameplay.length}>
                <fieldset class="mt-4 space-y-2">
                  <legend class="text-sm font-medium">Experiments</legend>
                  <div class="grid gap-2 sm:grid-cols-2">
                    <For each={loaded().experimentalGameplay}>
                      {flag => (
                        <Checkbox
                          label={flag.label}
                          description={flag.description}
                          checked={values().experiments.includes(flag.id)}
                          onCheckedChange={on =>
                            update({ experiments: toggle(values().experiments, flag.id, on) })
                          }
                        />
                      )}
                    </For>
                  </div>
                </fieldset>
              </Show>
              <Show when={starterFiles().length}>
                <fieldset class="mt-4 space-y-2">
                  <legend class="text-sm font-medium">Starter files</legend>
                  <p class="text-xs text-[var(--salp-text-muted)]">
                    Shared files many features add entries to. Entities, blocks and items come later
                    through Create Feature.
                  </p>
                  <div class="grid gap-2 sm:grid-cols-2">
                    <For each={starterFiles()}>
                      {file => (
                        <Checkbox
                          label={file.label}
                          description={`${loaded().packTypes.find(pack => pack.id === file.packType)?.path ?? file.packType}/${file.path}`}
                          checked={values().files.includes(file.id)}
                          onCheckedChange={on =>
                            update({ files: toggle(values().files, file.id, on) })
                          }
                        />
                      )}
                    </For>
                  </div>
                </fieldset>
              </Show>
              <div class="mt-4 space-y-2">
                <Switch
                  label="Write names directly into manifests"
                  description="Skips pack.name and pack.description translation keys."
                  checked={values().addManifestMetadata}
                  onCheckedChange={addManifestMetadata => update({ addManifestMetadata })}
                />
                <Switch
                  label="Bedrock Dedicated Server project"
                  description="Exposes server-only script modules in the project index."
                  checked={values().bdsProject}
                  onCheckedChange={bdsProject => update({ bdsProject })}
                />
              </div>
            </Collapsible>
          </fieldset>
        )}
      </Show>
    </Window>
  )
}
