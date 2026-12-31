# Material files

What we know about `materials/*.material` in resource packs. Mojang documents little of it.

## How Salp reads them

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

Mojang doesn't publish them. Salp has a list of their names, grouped by how they look, in `vanillaMaterialLooks.json`. It covers the materials of 1.16.201. For newer ones we only know the name, so previews guess what they look like.

A material without any looks is opaque and only shows its front. These are the looks:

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

A project's material starts with the looks of its vanilla parent. The defines and states in the project's files then switch looks on or off. If two of them mean the same look, it stays until both are off. Other defines and states don't change the preview.

Salp doesn't know which vanilla material inherits from which. If a project changes `entity`, only `entity` and the project's own materials that build on it change in Salp. In the game, vanilla's mobs may change too.

If a project redefines a vanilla material, it keeps the vanilla looks of that name. If it also names a parent, the parent's looks are added, whether or not it is the parent Mojang uses. Salp can't take away what the material had from its usual parent, so with a different parent the preview may show too much. `-defines` and `-states` remove what is too much.

## Open questions

Nobody has checked these in the game:

1. Does inheriting from a vanilla material work? Microsoft says yes. The Bedrock Wiki says it broke in 1.16.100, but its example has a `:` too many.
2. Does a pack's file load if no list names it?
3. In which order are materials from several packs combined? Salp sorts by path.
4. Which defines still work, with and without Vibrant Visuals?
5. Do upper and lower case matter in names? Salp says yes for references and no for parents.
6. What happens with an unknown material or parent? Salp reports an error.
