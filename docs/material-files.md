# Material files

The format of `materials/*.material` in resource packs, which Mojang documents only in part.

## Rules

| Rule | Source |
| --- | --- |
| `name:parent` means that a material inherits from `parent`. It isn't a namespace | Microsoft |
| `defines` replaces the parent's list, `+defines` adds to it and `-defines` removes from it. The same goes for `states` and `samplerStates` | Microsoft, NetEase |
| If several files define a material, later values win. Lists are replaced first, then added to, then removed from | NetEase |
| `material.variant` is a variant of a material, and children inherit it | NetEase |
| Some keys and defines do nothing. Salp warns about them | Microsoft |
| A material with a vanilla name changes the vanilla one | Our own experience |

The sources are [Microsoft's page on material files](https://learn.microsoft.com/en-us/minecraft/creator/documents/material-files) and NetEase's documentation, [translated by the Bedrock Wiki](https://wiki.bedrock.dev/documentation/material-config-description).

The schema is `schema/material/main.json`, and `salp_bedrock::materials` works out the final material. `.material.bin` files and lists such as `common.json` aren't read.

## Vanilla materials

Mojang doesn't publish them. `vanillaMaterialLooks.json` lists their names with the properties of their appearance ("looks") as of 1.16.201. For newer materials only the name is known, and previews use a guess.

A material without looks is opaque and single-sided.

| Look | Meaning | Changed by |
| --- | --- | --- |
| `cutout` | Pixels are either there or not | `ALPHA_TEST` |
| `blended` | Half-transparent pixels show what is behind them | `Blending` |
| `additive` | If it's also `blended`, it brightens what is behind it instead | `blendDst` |
| `doubleSided` | Faces show from behind too | `DisableCulling` |
| `ignoresDepth` | It draws over things in front of it | `DisableDepthTest` |
| `glows` | Pixels marked by the texture's alpha ignore lighting | `USE_EMISSIVE`, `USE_ONLY_EMISSIVE` |
| `overlay` | It takes the overlay color, such as the red of hurt mobs | `USE_OVERLAY` |
| `colorMask` | Pixels marked by the texture's alpha are dyed | `USE_COLOR_MASK`, `MULTI_COLOR_TINT` |
| `layered` | It draws several textures over each other | `USE_MULTITEXTURE` and similar |
| `scrolls` | Its texture moves | `USE_UV_ANIM` |
| `glint` | It has the enchantment glint | `GLINT` |

A project's material inherits the looks of its vanilla parent. Its defines and states add or remove looks. A look with several sources is removed only when all of them are. Other defines and states don't affect the preview.

The inheritance between vanilla materials is unknown. If a project changes `entity`, previews only change `entity` and the project's materials based on it, while the game may also change vanilla mobs.

A redefined vanilla material keeps the looks of its name. If it names a parent, the parent's looks are added. The looks of its original parent can't be removed automatically, so a different parent can lead to extra looks in the preview. Remove them with `-defines` and `-states`.

## Open questions

These need a test in the game:

1. Does inheriting from a vanilla material work? Microsoft says yes. The Bedrock Wiki says it broke in 1.16.100, but its example has a `:` too many.
2. Does a pack's file load if no list names it?
3. In which order are materials from several packs combined? Salp sorts by path.
4. Which defines still work, with and without Vibrant Visuals?
5. Do upper and lower case matter in names? Salp says yes for references and no for parents.
6. What happens with an unknown material or parent? Salp reports an error.
