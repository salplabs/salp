import type {
  TextureCreateDraft,
  TextureCreateInput,
  ExistingTextureSetMapSelection
} from '~/shared/assets/textureCreation'
import type { WindowModel } from './contracts'

export type CreationSnapshot = {
  namespace: string | null
  texture: { open: boolean; target: TextureCreateDraft; busy: boolean; error: string | null }
  structure: { open: boolean; directory: string; name: string; busy: boolean; error: string | null }
  jigsaw: { open: boolean; directory: string; busy: boolean; error: string | null }
  world: {
    open: boolean
    directory: string
    target: 'project' | 'server'
    busy: boolean
    error: string | null
  }
  setup: {
    open: boolean
    kind: 'animation' | 'texture-set'
    path: string
    width: number
    height: number
    busy: boolean
    error: string | null
  }
}
export type CreationCommands = {
  close(kind: 'texture' | 'structure' | 'jigsaw' | 'world' | 'setup'): void
  texture(input: TextureCreateInput): void
  structure(input: {
    directory: string
    name: string
    size: { x: number; y: number; z: number }
    initialBlock: string
  }): void
  jigsaw(input: { directory: string; name: string }): void
  world(input: {
    directory: string
    name: string
    generator: 'void' | 'superflat' | 'normal'
  }): void
  textureSet(input: ExistingTextureSetMapSelection): void
  animation(input: { frameCount: number; ticksPerFrame: number }): void
}
export type CreationModel = WindowModel<CreationSnapshot, CreationCommands>
