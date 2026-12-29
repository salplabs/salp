import { live } from '../live'
import type { CreationDependencies } from '../serviceContracts'
import type { CreationCommands, CreationSnapshot } from '../../windows/creationContracts'
import { windowModel } from './model'

export function useNativeCreation(page: CreationDependencies) {
  const { texture, structure, jigsaw, world, command, library } = page
  const state: CreationSnapshot = live({
    namespace: () => command.projectNamespace || library.workspace.project()?.name || null,
    texture: live({
      open: () => texture.open,
      target: () => texture.target,
      busy: () => texture.creating,
      error: () => texture.error
    }),
    structure: live({
      open: () => structure.open,
      directory: () => structure.directory,
      name: () => structure.name,
      busy: () => structure.creating,
      error: () => structure.error
    }),
    jigsaw: live({
      open: () => jigsaw.open,
      directory: () => jigsaw.directory,
      busy: () => jigsaw.creating,
      error: () => jigsaw.error
    }),
    world: live({
      open: () => world.open,
      directory: () => world.directory,
      target: () => world.target,
      busy: () => world.creating,
      error: () => world.error
    }),
    setup: live({
      open: () => texture.setupOpen,
      kind: () => texture.setupKind,
      path: () => texture.setupPath,
      width: () => texture.setupWidth,
      height: () => texture.setupHeight,
      busy: () => texture.creating,
      error: () => texture.error
    })
  })
  const commands: CreationCommands = {
    close(kind) {
      if (kind === 'setup') {
        if (!texture.creating) texture.setupOpen = false
      } else {
        const owner = page[kind]
        if (!owner.creating) owner.open = false
      }
    },
    texture: input => {
      if (!texture.creating && texture.open) void texture.create(input)
    },
    structure: input => {
      if (!structure.creating && structure.open) void structure.create(input)
    },
    jigsaw: input => {
      if (!jigsaw.creating && jigsaw.open) void jigsaw.create(input)
    },
    world: input => {
      if (!world.creating && world.open) void world.create(input)
    },
    textureSet: input => {
      if (!texture.creating && texture.setupOpen) void texture.createSet(input)
    },
    animation: input => {
      if (!texture.creating && texture.setupOpen) void texture.createAnimation(input)
    }
  }
  return windowModel(state, commands)
}
