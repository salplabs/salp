/**
 * Guided tours as plain data. The Help menu lists them and the Solid shell renders the
 * active one; neither needs the other to describe a tour.
 */

export type TourOs = 'mac' | 'windows' | 'linux' | 'other'

/** What the tour can say about this machine. Unknown parts fall back to general advice. */
export type TourEnvironment = {
  desktop: boolean
  os: TourOs
  hasProject: boolean
  /** Where this computer's development builds land in Minecraft. */
  minecraft: {
    edition: 'stable' | 'preview'
    /** `missing` and `off` both fall back to the project's `target/packs` folder. */
    state: 'ready' | 'missing' | 'off'
    /** The `com.mojang` folder builds go to, while `ready`. */
    comMojang: string | null
  }
  /** How a local Bedrock Dedicated Server runs here; `unknown` until its status is read. */
  server: 'native' | 'virtual-machine' | 'unsupported' | 'unknown'
  serverNote: string | null
  buildShortcut: string | null
}

export type TourCommand =
  | { kind: 'action'; id: string }
  | { kind: 'build' }
  | { kind: 'quickOpen' }
  | { kind: 'library' }
  /** Shows a sidebar pane, leaving it open when it already is. */
  | { kind: 'pane'; id: 'worlds' }

export type TourBlock = { kind: 'text'; text: string } | { kind: 'note'; text: string }

export type TourStepSpec = {
  id: string
  title: string
  blocks: TourBlock[]
  /** A CSS selector for the element the step points at; the step shows centred without one. */
  target?: string
  placement?: 'top' | 'bottom' | 'left' | 'right' | 'bottom-start' | 'right-start' | 'left-start'
  actions?: {
    id: string
    label: string
    icon?: string
    primary?: boolean
    /** After the command runs: move on, end the tour, or stay on the step (the default). */
    then?: 'next' | 'finish'
    command: TourCommand
  }[]
}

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
  steps(env: TourEnvironment): TourStepSpec[]
}

const text = (value: string): TourBlock => ({ kind: 'text', text: value })
const note = (value: string): TourBlock => ({ kind: 'note', text: value })

const EDITION = { stable: 'Minecraft', preview: 'Minecraft Preview' } as const

function minecraftSyncStep(env: TourEnvironment, serverSupported: boolean): TourStepSpec {
  const { edition, state, comMojang } = env.minecraft
  const label = EDITION[edition]
  const status =
    state === 'ready'
      ? note(
          `This computer builds into ${label} at \`${comMojang}\`. Change it under **Run › Minecraft Folder…**.`
        )
      : state === 'missing'
        ? note(
            `Salp has not found ${label} on this computer, so builds go to the project’s \`target/packs\` folder. Launch Minecraft once, or choose the \`com.mojang\` folder of the launcher you play with.`
          )
        : note(
            `Building into ${label} is off on this computer, so builds go to the project’s \`target/packs\` folder.`
          )
  const fix: NonNullable<TourStepSpec['actions']> =
    state === 'missing'
      ? [
          {
            id: 'choose-folder',
            label: 'Choose Folder…',
            icon: 'folder-search',
            command: { kind: 'action', id: 'work.chooseMinecraftFolder' }
          }
        ]
      : state === 'off'
        ? [
            {
              id: 'build-into-minecraft',
              label: 'Build into Minecraft',
              icon: 'folder-sync',
              command: { kind: 'action', id: 'work.minecraftSync.enable' }
            }
          ]
        : []
  return {
    id: 'play-com-mojang',
    title: serverSupported ? 'Play it: build into Minecraft' : 'Play it in Minecraft',
    target: '[data-build-menu]',
    placement: 'bottom',
    blocks: [
      text(
        serverSupported
          ? 'There are two ways to test. The first needs no setup: development builds go straight into Minecraft’s `com.mojang` folder, so the game sees each one.'
          : 'Development builds go straight into Minecraft’s `com.mojang` folder, so the game sees each one.'
      ),
      status,
      text(
        'Then press F5 to launch Minecraft (**Run › Open World › Minecraft** while the profile builds into it), open a world with your packs turned on, and run `/reload` after each build.'
      ),
      ...(serverSupported
        ? []
        : [note('A local Dedicated Server is not available on this computer.')])
    ],
    actions: [
      ...fix,
      {
        id: 'launch-minecraft',
        label: 'Launch Minecraft',
        icon: 'gamepad-2',
        command: { kind: 'action', id: 'work.launchMinecraft' }
      }
    ]
  }
}

function submitKeys(os: TourOs) {
  return os === 'mac' ? '⌘ Enter' : 'Ctrl+Enter'
}

function serverNote(env: TourEnvironment): TourBlock[] {
  if (env.serverNote) return [note(env.serverNote)]
  if (env.server === 'virtual-machine' || (env.server === 'unknown' && env.os === 'mac'))
    return [note('On macOS the server runs in a small Linux virtual machine that Salp manages.')]
  if (env.os === 'windows')
    return [
      note(
        'To join from Minecraft on this PC, Windows needs a one-time loopback exemption. The **Server** panel shows the command.'
      )
    ]
  return []
}

function firstMobSteps(env: TourEnvironment): TourStepSpec[] {
  const build = env.buildShortcut ? ` (${env.buildShortcut})` : ''
  const steps: TourStepSpec[] = [
    {
      id: 'welcome',
      title: 'Your first mob in 5 minutes',
      blocks: [
        text(
          'Copy a vanilla mob with **Create Feature**, make it your own, build it and meet it in Minecraft.'
        ),
        note('You can leave at any time. **Help › Guided Tours** brings this tour back.')
      ]
    },
    {
      id: 'open-create-feature',
      title: 'Open Create Feature',
      target: '[data-tour="create-feature"]',
      placement: 'bottom',
      blocks: [
        text(
          'Create Feature starts from a mob that already works and copies its behavior, client entity, spawn rules and names under your own identifier.'
        )
      ],
      actions: [
        {
          id: 'create-entity',
          label: 'Create Entity',
          icon: 'file-plus',
          primary: true,
          then: 'next',
          command: { kind: 'action', id: 'file.createFeature.entity' }
        }
      ]
    },
    {
      id: 'pick-base',
      title: 'Pick a mob to start from',
      target: '[data-feature-studio] [data-feature-search]',
      placement: 'bottom-start',
      blocks: [
        text('Search for a mob such as `pig` and choose its card.'),
        note('**All** lists your own entities first, then Minecraft’s.')
      ]
    },
    {
      id: 'name-it',
      title: 'Name it and create it',
      target: '[data-feature-studio] [data-feature-identity]',
      placement: 'left-start',
      blocks: [
        text(
          `Give it a **Name** and an **Identifier** such as \`demo:mud_pig\`, change values like health or speed, then press **Create** (${submitKeys(env.os)}).`
        ),
        note('Nothing is written until you press Create.')
      ]
    }
  ]

  if (!env.desktop) {
    steps.push({
      id: 'build',
      title: 'Build and play your mob',
      target: '[aria-label="Build project"]',
      placement: 'bottom',
      blocks: [
        text(
          `**Build**${build} downloads your project as an \`.mcaddon\`. Open the file on any device with Minecraft to import it. Build again after a change, and the new file updates the one you imported.`
        ),
        note(
          'Salp Desktop can also build straight into Minecraft’s `com.mojang` folder, run a local Bedrock Dedicated Server and sync test worlds.'
        )
      ],
      actions: [
        {
          id: 'build',
          label: 'Build',
          icon: 'hammer',
          primary: true,
          command: { kind: 'build' }
        }
      ]
    })
    return steps
  }

  steps.push({
    id: 'build',
    title: 'Build your packs',
    target: '[aria-label="Build project"]',
    placement: 'bottom',
    blocks: [
      text(
        `**Build**${build} turns your project into packs Minecraft can load. The **dev** profile builds straight into Minecraft, or into \`target/packs\` on a computer without it. Pick another profile beside the Build button.`
      )
    ],
    actions: [
      {
        id: 'build',
        label: 'Build',
        icon: 'hammer',
        primary: true,
        then: 'next',
        command: { kind: 'build' }
      }
    ]
  })

  const serverSupported = env.server !== 'unsupported'
  steps.push(minecraftSyncStep(env, serverSupported))
  if (serverSupported)
    steps.push({
      id: 'play-dedicated-server',
      title: 'Or play on a Dedicated Server',
      target: '[data-build-menu]',
      placement: 'bottom',
      blocks: [
        text(
          'The second way is the **server** profile: pick it beside the Build button, and Build starts a local Bedrock Dedicated Server and builds your project straight into it. Join it from Minecraft on this computer, or from a phone or tablet on your network.'
        ),
        text('While it runs, every save rebuilds and reaches the server.'),
        ...serverNote(env)
      ],
      actions: [
        {
          id: 'launch-server',
          label: 'Start Dedicated Server',
          icon: 'server',
          command: { kind: 'action', id: 'work.launchDedicatedServer' }
        }
      ]
    })
  steps.push({
    id: 'world-sync',
    title: 'Keep test worlds with World Sync',
    target: '[aria-label="Activity bar"] [aria-label="World Explorer"]',
    placement: 'right-start',
    blocks: [
      text(
        `**World Explorer** lists your project’s worlds next to Minecraft’s. **Push** copies a test world into Minecraft${serverSupported ? ' or onto the Dedicated Server' : ''}, **Pull** brings it back into your project, and **Open world** launches straight into it.`
      ),
      note('Worlds in your project go into version control with your packs.')
    ],
    actions: [
      {
        id: 'open-worlds',
        label: 'Open World Explorer',
        icon: 'globe-2',
        command: { kind: 'pane', id: 'worlds' }
      }
    ]
  })
  return steps
}

const OPEN_FOLDER = {
  id: 'open-folder',
  label: 'Open Folder',
  icon: 'folder-open',
  then: 'finish',
  command: { kind: 'action', id: 'file.openFolder' }
} as const
const IMPORT = {
  id: 'import',
  label: 'Import',
  icon: 'file-input',
  then: 'finish',
  command: { kind: 'action', id: 'pack.import' }
} as const
const NEW_PROJECT = {
  id: 'new-project',
  label: 'New Project',
  icon: 'plus',
  then: 'finish',
  command: { kind: 'action', id: 'file.newProject' }
} as const

/** Every way into Salp side by side; nothing opens until the user picks one. */
function getStartedSteps(env: TourEnvironment): TourStepSpec[] {
  const library = env.hasProject
    ? [
        {
          id: 'show-library',
          label: 'Show Library',
          icon: 'library',
          command: { kind: 'library' }
        } as const
      ]
    : []
  return [
    {
      id: 'start',
      title: 'Start with Salp',
      target: '[data-testid="library-content"] h1',
      placement: 'bottom',
      blocks: [
        text(
          'Bring the packs you already have, import an add-on, or start something new. Pick one now, or press **Next** to see where each lives in the Library.'
        )
      ],
      actions: [OPEN_FOLDER, IMPORT, NEW_PROJECT, ...library]
    },
    {
      id: 'open',
      title: 'Open a project you have',
      target: '[data-testid="hub-open"]',
      placement: 'bottom',
      blocks: [
        text(
          'Pick the folder that holds your behavior and resource packs. Salp edits them in place, so your files stay where they are.'
        ),
        ...(env.desktop
          ? [
              note(
                '**Link a projects folder** lists every project inside one, such as your add-ons folder.'
              )
            ]
          : [])
      ],
      actions: [OPEN_FOLDER]
    },
    {
      id: 'import',
      title: 'Import or open files',
      target: '[data-testid="hub-import"]',
      placement: 'top',
      blocks: [
        text(
          '**Open files or import project** takes `.mcaddon` and `.mcpack` files, or a few files you just want to look at.'
        )
      ],
      actions: [IMPORT]
    },
    {
      id: 'create',
      title: 'Start something new',
      target: '[data-testid="hub-create"]',
      placement: 'bottom',
      blocks: [
        text(
          '**Create a new project** sets up an empty behavior pack, an empty resource pack and the `config.json` that ties them together.'
        ),
        note('Once a project is open, the **Your First Mob** tour shows how to fill it.')
      ],
      actions: [NEW_PROJECT]
    }
  ]
}

const QUICK_OPEN = {
  id: 'quick-open',
  label: 'Quick Open',
  icon: 'search',
  command: { kind: 'quickOpen' }
} as const

const MODEL_STUDIO = '[aria-label="Model Studio"]'

function modelStudioSteps(): TourStepSpec[] {
  return [
    {
      id: 'open-model',
      title: 'Open a model',
      target: MODEL_STUDIO,
      placement: 'right-start',
      blocks: [
        text(
          'Model Studio opens `.geo.json` files. On an entity, block or attachable, **Preview Model** shows it with its real textures and **Edit Model** opens its geometry.'
        )
      ],
      actions: [QUICK_OPEN]
    },
    {
      id: 'parts',
      title: 'Parts',
      target: `${MODEL_STUDIO} [data-pane="parts"]`,
      placement: 'right-start',
      blocks: [
        text(
          '**Parts** lists what the model is made of: **Model** (bones and cubes), **Look** (textures and render controllers), **Motion** (clips) and **Behaviour** (controllers).'
        ),
        note('**+** in its header adds a bone, cube, locator, clip or a part from a template.')
      ]
    },
    {
      id: 'viewport',
      title: 'Shape it in the viewport',
      target: `${MODEL_STUDIO} [data-stage]`,
      placement: 'bottom',
      blocks: [
        text(
          'Select a cube and drag the gizmo to move, rotate or scale it. In **Scale**, each arm moves only its own face.'
        )
      ]
    },
    {
      id: 'inspector',
      title: 'Fine-tune in the inspector',
      target: `${MODEL_STUDIO} [data-pane="inspector"]`,
      placement: 'left-start',
      blocks: [
        text(
          'The inspector edits whatever you picked: a cube’s size and position, a texture’s UV map and brush, or a clip’s settings. Every change is one undo step.'
        )
      ]
    },
    {
      id: 'play',
      title: 'Play it like the game',
      target: `${MODEL_STUDIO} [role="group"][aria-label="Play"]`,
      placement: 'top',
      blocks: [
        text(
          '**Play** runs the entity the way the game does: its scripts, animation controllers and render controllers. **Scenario** sets the queries it reads, such as `query.variant`.'
        ),
        note('Pick a clip in **Motion** to animate it on the timeline below the viewport.')
      ]
    }
  ]
}

const TEXTURE_STUDIO = '[aria-label="Texture Studio"]'

function textureStudioSteps(): TourStepSpec[] {
  return [
    {
      id: 'open-texture',
      title: 'Open a texture',
      target: TEXTURE_STUDIO,
      placement: 'right-start',
      blocks: [
        text(
          'Texture Studio opens `.png` and `.tga` textures. From Model Studio, **Edit Texture** paints on a model’s texture while its 3D preview updates.'
        )
      ],
      actions: [QUICK_OPEN]
    },
    {
      id: 'tools',
      title: 'Pick a tool',
      target: `${TEXTURE_STUDIO} [aria-label="Tools"]`,
      placement: 'right-start',
      blocks: [
        text(
          'Pencil, fill, shapes, selections and move, with Aseprite-style keys such as B, G, L and M. Pick a tool again for its options: brush size, inks, dither and symmetry.'
        ),
        note('Hold Alt with any paint tool to pick a color.')
      ]
    },
    {
      id: 'canvas',
      title: 'Paint on the canvas',
      target: `${TEXTURE_STUDIO} [data-pane="canvas"]`,
      placement: 'bottom',
      blocks: [
        text(
          'Scroll or Space-drag to pan, pinch or Ctrl+scroll to zoom, and press F to hide the panels.'
        ),
        note('Tile mode draws the neighbours, so you can paint across seams.')
      ]
    },
    {
      id: 'colors',
      title: 'Colors and layers',
      target: `${TEXTURE_STUDIO} [data-pane="colors"]`,
      placement: 'left-start',
      blocks: [
        text(
          'The palette starts with the texture’s own colors. Save it as a project palette to share it with every texture. Layers have visibility, lock, opacity and blend modes.'
        )
      ]
    },
    {
      id: 'frames-material',
      title: 'Animate and light it',
      target: `${TEXTURE_STUDIO} [data-pane="frames"]`,
      placement: 'top',
      blocks: [
        text(
          '**Frames** animates block textures and flipbooks, with onion skin, and keeps `flipbook_textures.json` up to date. **Material** shows the texture set in a lit 3D preview.'
        )
      ]
    }
  ]
}

function particleStudioSteps(): TourStepSpec[] {
  return [
    {
      id: 'open-particle',
      title: 'Open a particle effect',
      blocks: [
        text(
          'Particle Studio opens the particle effects in your resource pack. A new, empty effect starts from playing examples such as smoke, rain, a burst or a trail, or from a copy of a vanilla effect.'
        )
      ],
      actions: [QUICK_OPEN]
    },
    {
      id: 'recipe',
      title: 'The Recipe',
      target: '[aria-label="Particle recipe"]',
      placement: 'left-start',
      blocks: [
        text(
          'The effect, in the order a particle lives it: **Emit**, **Shape**, **Motion**, **Look**, **Color and light**, **Collision**, **End** and **Events**. Each section sums itself up in one line.'
        ),
        note('**+** on a section adds something optional, such as drag or a path.')
      ]
    },
    {
      id: 'values',
      title: 'Shape any value',
      target: '[aria-label="Particle recipe"]',
      placement: 'left-start',
      blocks: [
        text(
          'The button at the end of a value makes it **Fixed**, **Random**, **Over life** or **Molang**. Salp writes the Molang and curves for you.'
        )
      ]
    },
    {
      id: 'preview',
      title: 'Watch it live',
      target: '[aria-label="Particle viewport"]',
      placement: 'bottom',
      blocks: [
        text(
          'The stage plays the effect as you edit. Drag its handles to change the shape, or click a particle to follow it.'
        ),
        note(
          '**Scenario** at the bottom lets it walk, supplies values from the game or shows it on an entity. It is never saved to the effect.'
        )
      ]
    },
    {
      id: 'timeline',
      title: 'Time it',
      target: '[aria-label="Particle timeline"]',
      placement: 'top',
      blocks: [
        text(
          'Two clocks: the effect as a whole, and one particle from birth to death. Double-click the color or event lane to add a stop or an event.'
        )
      ]
    }
  ]
}

function flowStudioSteps(): TourStepSpec[] {
  return [
    {
      id: 'open-entity',
      title: 'See an entity as a graph',
      blocks: [
        text(
          'Flow Studio shows a behavior entity’s components, events, filters and responses as a graph instead of nested JSON.'
        ),
        note(
          'Right-click a behavior entity and choose **Open With › Flow Editor**, or make it the default under **Settings › Default Editors**.'
        )
      ],
      actions: [QUICK_OPEN]
    },
    {
      id: 'library',
      title: 'Drag from the Library',
      target: '[aria-label="Flow library"]',
      placement: 'right-start',
      blocks: [text('Drag components, events, responses and filter tests onto the canvas.')]
    },
    {
      id: 'graph',
      title: 'Wire it up',
      target: '[aria-label="Flow graph canvas"]',
      placement: 'bottom',
      blocks: [
        text(
          'Connect ports with wires. Drop a wire on empty space to add and connect a new node in one go.'
        )
      ]
    },
    {
      id: 'inspector',
      title: 'Edit in the inspector',
      target: '[aria-label="Flow inspector"]',
      placement: 'left-start',
      blocks: [
        text('The inspector edits the selected node.'),
        note(
          'The entity file is always the source of truth. Node positions are kept in `salp/flow-layouts.json`.'
        )
      ]
    }
  ]
}

export const GUIDED_TOURS: readonly GuidedTourDefinition[] = [
  {
    id: 'get-started',
    title: 'Get Started',
    description: 'Open, import or create a project.',
    icon: 'i-lucide-compass',
    group: 'start',
    requiresProject: false,
    steps: getStartedSteps
  },
  {
    id: 'first-mob',
    title: 'Your First Mob',
    description: 'Create a mob, build it and play it in Minecraft.',
    icon: 'i-lucide-rabbit',
    group: 'start',
    requiresProject: true,
    steps: firstMobSteps
  },
  {
    id: 'model-studio',
    title: 'Model Studio',
    description: 'Shape, texture and play a model.',
    icon: 'i-lucide-box',
    group: 'studio',
    requiresProject: true,
    steps: modelStudioSteps
  },
  {
    id: 'texture-studio',
    title: 'Texture Studio',
    description: 'Paint, layer and animate a texture.',
    icon: 'i-lucide-paintbrush',
    group: 'studio',
    requiresProject: true,
    steps: textureStudioSteps
  },
  {
    id: 'particle-studio',
    title: 'Particle Studio',
    description: 'Build a particle effect from a recipe.',
    icon: 'i-lucide-sparkles',
    group: 'studio',
    requiresProject: true,
    steps: particleStudioSteps
  },
  {
    id: 'flow-studio',
    title: 'Flow Studio',
    description: 'Edit an entity’s behavior as a graph.',
    icon: 'i-lucide-workflow',
    group: 'studio',
    requiresProject: true,
    steps: flowStudioSteps
  }
]

export function guidedTour(id: string): GuidedTourDefinition | undefined {
  return GUIDED_TOURS.find(tour => tour.id === id)
}
