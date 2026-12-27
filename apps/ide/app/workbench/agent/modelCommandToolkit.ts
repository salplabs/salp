import type {
  AnimationKeyCommand,
  ModelVectorCommand,
  ParticleCommand
} from '@salpland/agent-host/modelCommands'
export type ModelCommandToolkit = {
  id: 'model-commands'
  model(
    source: string,
    identifier: string,
    commands: readonly ModelVectorCommand[]
  ): Promise<string>
  animation(
    source: string,
    identifier: string,
    commands: readonly AnimationKeyCommand[],
    path: string,
    read: (path: string) => Promise<string | null>
  ): Promise<string>
  particle(source: string, commands: readonly ParticleCommand[]): Promise<string>
}
