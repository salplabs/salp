import type { CreationDependencies } from '../serviceContracts'
import type { CreationCommands, CreationSnapshot } from '../../windows/creationContracts'
import { windowModel } from './model'

export function useNativeCreation(page: CreationDependencies) {
  const { texture, structure, jigsaw, world, command, library } = page
  const state: CreationSnapshot = {
    get namespace() {
      return command.projectNamespace || library.workspace.project()?.name || null
    },
    texture: {
      get open() {
        return texture.open
      },
      get target() {
        return texture.target
      },
      get busy() {
        return texture.creating
      },
      get error() {
        return texture.error
      }
    },
    structure: {
      get open() {
        return structure.open
      },
      get directory() {
        return structure.directory
      },
      get name() {
        return structure.name
      },
      get busy() {
        return structure.creating
      },
      get error() {
        return structure.error
      }
    },
    jigsaw: {
      get open() {
        return jigsaw.open
      },
      get directory() {
        return jigsaw.directory
      },
      get busy() {
        return jigsaw.creating
      },
      get error() {
        return jigsaw.error
      }
    },
    world: {
      get open() {
        return world.open
      },
      get directory() {
        return world.directory
      },
      get target() {
        return world.target
      },
      get busy() {
        return world.creating
      },
      get error() {
        return world.error
      }
    },
    setup: {
      get open() {
        return texture.setupOpen
      },
      get kind() {
        return texture.setupKind
      },
      get path() {
        return texture.setupPath
      },
      get width() {
        return texture.setupWidth
      },
      get height() {
        return texture.setupHeight
      },
      get busy() {
        return texture.creating
      },
      get error() {
        return texture.error
      }
    }
  }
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
