export type ControllerSide = 'client' | 'server'

export function controllerSide(fileType?: string | null): ControllerSide | undefined {
  if (fileType === 'clientAnimationController') return 'client'
  if (fileType === 'animationController') return 'server'
}
