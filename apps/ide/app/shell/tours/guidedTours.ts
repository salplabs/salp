/** The guided tours, as the Help menu lists them. `guidedTourSteps.ts` has what they say. */

export type GuidedTourId =
  | 'get-started'
  | 'first-mob'
  | 'model-studio'
  | 'texture-studio'
  | 'particle-studio'
  | 'flow-studio'

type GuidedTourDefinition = {
  id: GuidedTourId
  title: string
  description: string
  icon: string
  /** Help › Guided Tours lists getting-started tours above studio tours. */
  group: 'start' | 'studio'
  requiresProject: boolean
}

export const GUIDED_TOURS: readonly GuidedTourDefinition[] = [
  {
    id: 'get-started',
    title: 'Get Started',
    description: 'Open, import or create a project.',
    icon: 'i-lucide-compass',
    group: 'start',
    requiresProject: false
  },
  {
    id: 'first-mob',
    title: 'Your First Mob',
    description: 'Create a mob, build it and play it in Minecraft.',
    icon: 'i-lucide-rabbit',
    group: 'start',
    requiresProject: true
  },
  {
    id: 'model-studio',
    title: 'Model Studio',
    description: 'Shape, texture and play a model.',
    icon: 'i-lucide-box',
    group: 'studio',
    requiresProject: true
  },
  {
    id: 'texture-studio',
    title: 'Texture Studio',
    description: 'Paint, layer and animate a texture.',
    icon: 'i-lucide-paintbrush',
    group: 'studio',
    requiresProject: true
  },
  {
    id: 'particle-studio',
    title: 'Particle Studio',
    description: 'Build a particle effect from a recipe.',
    icon: 'i-lucide-sparkles',
    group: 'studio',
    requiresProject: true
  },
  {
    id: 'flow-studio',
    title: 'Flow Studio',
    description: 'Edit an entity’s behavior as a graph.',
    icon: 'i-lucide-workflow',
    group: 'studio',
    requiresProject: true
  }
]
