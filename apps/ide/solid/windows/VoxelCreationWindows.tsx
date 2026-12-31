import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import { Input, NumberField, Select, Window } from '@salplabs/ui'
import type { CreationDependencies } from '../runtime/serviceContracts'
import { CreationActions } from './CreationActions'
import { JIGSAW_NAME } from '../../app/utils/structurePaths'

export function StructureCreationWindow(props: { dialog: CreationDependencies['structure'] }) {
  const [name, setName] = createSignal('untitled')
  const [size, setSize] = createSignal({ x: 8, y: 8, z: 8 })
  const [block, setBlock] = createSignal('minecraft:air')
  createEffect(
    createMemo(() => props.dialog.open),
    open => {
      if (open) {
        setName(props.dialog.name || 'untitled')
        setSize({ x: 8, y: 8, z: 8 })
        setBlock('minecraft:air')
      }
    }
  )
  const error = createMemo(() => {
    if (!name().trim() || /[\\/]/.test(name()))
      return 'Choose a single file name without path separators.'
    if (Object.values(size()).some(value => !Number.isInteger(value) || value < 1 || value > 256))
      return 'Each dimension must be a whole number between 1 and 256.'
    if (size().x * size().y * size().z > 2_000_000)
      return 'This structure is too large for an interactive editor session.'
    return null
  })
  const submit = () => {
    if (props.dialog.open && !props.dialog.creating && !error())
      void props.dialog.create({
        directory: props.dialog.directory,
        name: `${name().trim()}.mcstructure`,
        size: size(),
        initialBlock: block().trim() || 'minecraft:air'
      })
  }
  return (
    <Window
      title="Create a Minecraft structure"
      icon="box"
      description="Create a blank .mcstructure document in the selected structures folder."
      open={props.dialog.open}
      busy={props.dialog.creating}
      onPrimary={submit}
      primaryDisabled={!!error()}
      onOpenChange={open => {
        if (!open) props.dialog.open = false
      }}
    >
      <form
        class="space-y-4"
        onSubmit={event => {
          event.preventDefault()
          submit()
        }}
      >
        {/* A name already typed in the Explorer is not asked for again. */}
        <Show when={!props.dialog.name}>
          <Input
            label="File name"
            value={name()}
            onValueChange={value => setName(value.replace(/\.mcstructure$/i, ''))}
          />
        </Show>
        <p class="text-xs text-[var(--salp-text-muted)]">
          {[props.dialog.directory, `${name().trim() || 'untitled'}.mcstructure`]
            .filter(Boolean)
            .join('/')}
        </p>
        <div class="grid grid-cols-3 gap-3">
          <For each={['x', 'y', 'z'] as const}>
            {axis => (
              <NumberField
                label={{ x: 'Width', y: 'Height', z: 'Depth' }[axis]}
                value={size()[axis]}
                min={1}
                max={256}
                onValueChange={value => setSize(current => ({ ...current, [axis]: value ?? 0 }))}
              />
            )}
          </For>
        </div>
        <Input
          label="Initial block"
          value={block()}
          onValueChange={setBlock}
          description="Use a block identifier, or minecraft:air for an empty structure."
        />
        <CreationActions
          busy={props.dialog.creating}
          error={props.dialog.error || error()}
          disabled={!!error()}
          onCancel={() => (props.dialog.open = false)}
        />
      </form>
    </Window>
  )
}

/** Only a name: where, how often and with which pieces is asked in the jigsaw editor. */
export function JigsawCreationWindow(props: { dialog: CreationDependencies['jigsaw'] }) {
  let nameInput: HTMLInputElement | undefined
  const [name, setName] = createSignal('')
  createEffect(
    createMemo(() => props.dialog.open),
    open => {
      if (open) setName('')
    }
  )
  const id = () => name().trim().toLowerCase().replace(/\s+/g, '_')
  const error = () =>
    !id() || JIGSAW_NAME.test(id()) ? null : 'Use letters, numbers and underscores.'
  const submit = () => {
    if (props.dialog.open && !props.dialog.creating && id() && !error())
      void props.dialog.create({ directory: props.dialog.directory, name: id() })
  }
  return (
    <Window
      title="Create a jigsaw structure"
      icon="puzzle"
      description="Generates in worlds from pieces that connect at random, like a village."
      open={props.dialog.open}
      busy={props.dialog.creating}
      onPrimary={submit}
      primaryDisabled={!id() || !!error()}
      initialFocus={() => nameInput}
      onOpenChange={open => {
        if (!open) props.dialog.open = false
      }}
    >
      <form
        class="space-y-4"
        onSubmit={event => {
          event.preventDefault()
          submit()
        }}
      >
        <Input
          label="Name"
          value={name()}
          onValueChange={setName}
          inputRef={element => {
            nameInput = element
          }}
          placeholder="ruined_tower"
          description={`Saved as ${props.dialog.directory}/${id() || '…'}.json`}
        />
        <CreationActions
          busy={props.dialog.creating}
          error={props.dialog.error || error()}
          disabled={!id() || !!error()}
          onCancel={() => (props.dialog.open = false)}
        />
      </form>
    </Window>
  )
}
const FLAT_GENERATOR = {
  value: 'superflat',
  label: 'Flat',
  description: 'A classic superflat test world'
}
const VOID_GENERATOR = {
  value: 'void',
  label: 'Void',
  description: 'Empty, for builds and structure tests'
}
const PROJECT_GENERATORS = [FLAT_GENERATOR, VOID_GENERATOR]
const SERVER_GENERATORS = [
  FLAT_GENERATOR,
  { value: 'normal', label: 'Normal', description: 'Generated terrain from a random seed' },
  VOID_GENERATOR
]
type WorldGenerator = 'void' | 'superflat' | 'normal'

export function WorldCreationWindow(props: { dialog: CreationDependencies['world'] }) {
  const server = () => props.dialog.target === 'server'
  const [name, setName] = createSignal('Test World')
  const [generator, setGenerator] = createSignal<WorldGenerator>('superflat')
  createEffect(
    createMemo(() => props.dialog.open),
    open => {
      if (open) {
        setName('Test World')
        setGenerator('superflat')
      }
    }
  )
  const error = () => {
    const value = name().trim()
    return !value ||
      /^[.]{1,2}$/.test(value) ||
      /[\\/]/.test(value) ||
      [...value].some(character => character.charCodeAt(0) < 32)
      ? 'Choose a single folder name without path separators.'
      : null
  }
  const submit = () => {
    if (props.dialog.open && !props.dialog.creating && !error())
      void props.dialog.create({
        directory: props.dialog.directory,
        name: name().trim(),
        generator: generator()
      })
  }
  return (
    <Window
      open={props.dialog.open}
      busy={props.dialog.creating}
      onPrimary={submit}
      primaryDisabled={!!error()}
      title={server() ? 'Create a server world' : 'Create a project world'}
      icon={server() ? 'server' : 'globe'}
      description={
        server()
          ? 'Create a new test world on the dedicated server.'
          : 'Create a new test world in the project.'
      }
      onOpenChange={open => {
        if (!open) props.dialog.open = false
      }}
    >
      <form
        class="space-y-4"
        onSubmit={event => {
          event.preventDefault()
          submit()
        }}
      >
        <Input
          label="World name"
          value={name()}
          onValueChange={setName}
          description={
            server()
              ? 'Saved in the dedicated server’s worlds folder.'
              : `Saved in ${props.dialog.directory}/${name().trim() || '…'}`
          }
        />
        <Select
          label="Generator"
          value={generator()}
          options={server() ? SERVER_GENERATORS : PROJECT_GENERATORS}
          onValueChange={value => {
            if (value === 'void' || value === 'superflat' || (value === 'normal' && server()))
              setGenerator(value)
          }}
        />
        <CreationActions
          busy={props.dialog.creating}
          error={props.dialog.error || error()}
          disabled={!!error()}
          onCancel={() => (props.dialog.open = false)}
        />
      </form>
    </Window>
  )
}
