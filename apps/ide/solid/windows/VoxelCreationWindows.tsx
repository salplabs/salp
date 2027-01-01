import { createMemo, createSignal, For, Show } from 'solid-js'
import { Input, NumberField, Select } from '@salplabs/ui'
import { CreationWindow } from './CreationWindow'
import type { Creation } from './CreationWindows'
import { JIGSAW_NAME } from '~/utils/structurePaths'

type CreationProps<Kind extends 'structure' | 'jigsaw' | 'world'> = {
  dialog: Creation[Kind]
  request: NonNullable<ReturnType<Creation[Kind]['request']>>
}

export function StructureCreationWindow(props: CreationProps<'structure'>) {
  const [name, setName] = createSignal(() => props.request.name || 'untitled')
  const [size, setSize] = createSignal({ x: 8, y: 8, z: 8 })
  const [block, setBlock] = createSignal('minecraft:air')
  const error = createMemo(() => {
    if (!name().trim() || /[\\/]/.test(name()))
      return 'Choose a single file name without path separators.'
    if (Object.values(size()).some(value => !Number.isInteger(value) || value < 1 || value > 256))
      return 'Each dimension must be a whole number between 1 and 256.'
    if (size().x * size().y * size().z > 2_000_000)
      return 'This structure is too large for an interactive editor session.'
    return null
  })
  const create = () =>
    void props.dialog.create({
      directory: props.request.directory,
      name: `${name().trim()}.mcstructure`,
      size: size(),
      initialBlock: block().trim() || 'minecraft:air'
    })
  return (
    <CreationWindow
      dialog={props.dialog}
      title="Create a Minecraft structure"
      icon="box"
      description="Create a blank .mcstructure document in the selected structures folder."
      error={error()}
      create={create}
    >
      {/* Hidden if the name was already typed in the Explorer. */}
      <Show when={!props.request.name}>
        <Input
          label="File name"
          value={name()}
          onValueChange={value => setName(value.replace(/\.mcstructure$/i, ''))}
        />
      </Show>
      <p class="text-xs text-[var(--salp-text-muted)]">
        {[props.request.directory, `${name().trim() || 'untitled'}.mcstructure`]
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
    </CreationWindow>
  )
}

/** Only a name: where, how often and with which pieces is asked in the jigsaw editor. */
export function JigsawCreationWindow(props: CreationProps<'jigsaw'>) {
  let nameInput: HTMLInputElement | undefined
  const [name, setName] = createSignal('')
  const id = () => name().trim().toLowerCase().replace(/\s+/g, '_')
  const error = () =>
    !id() || JIGSAW_NAME.test(id()) ? null : 'Use letters, numbers and underscores.'
  const create = () => void props.dialog.create({ directory: props.request.directory, name: id() })
  return (
    <CreationWindow
      dialog={props.dialog}
      title="Create a jigsaw structure"
      icon="puzzle"
      description="Generates in worlds from pieces that connect at random, like a village."
      incomplete={!id()}
      initialFocus={() => nameInput}
      error={error()}
      create={create}
    >
      <Input
        label="Name"
        value={name()}
        onValueChange={setName}
        inputRef={element => {
          nameInput = element
        }}
        placeholder="ruined_tower"
        description={`Saved as ${props.request.directory}/${id() || '…'}.json`}
      />
    </CreationWindow>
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

export function WorldCreationWindow(props: CreationProps<'world'>) {
  const server = () => props.request.target === 'server'
  const [name, setName] = createSignal('Test World')
  const [generator, setGenerator] = createSignal<WorldGenerator>('superflat')
  const error = () => {
    const value = name().trim()
    return !value ||
      /^[.]{1,2}$/.test(value) ||
      /[\\/]/.test(value) ||
      [...value].some(character => character.charCodeAt(0) < 32)
      ? 'Choose a single folder name without path separators.'
      : null
  }
  const create = () =>
    void props.dialog.create({
      directory: props.request.directory,
      name: name().trim(),
      generator: generator()
    })
  return (
    <CreationWindow
      dialog={props.dialog}
      title={server() ? 'Create a server world' : 'Create a project world'}
      icon={server() ? 'server' : 'globe'}
      description={
        server()
          ? 'Create a new test world on the dedicated server.'
          : 'Create a new test world in the project.'
      }
      error={error()}
      create={create}
    >
      <Input
        label="World name"
        value={name()}
        onValueChange={setName}
        description={
          server()
            ? 'Saved in the dedicated server’s worlds folder.'
            : `Saved in ${props.request.directory}/${name().trim() || '…'}`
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
    </CreationWindow>
  )
}
