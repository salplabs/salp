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

Mojang doesn't publish them. `vanillaMaterials.json` describes those of 1.16.201, the newest version we found a full copy of. For newer materials we only know the name, so previews guess what they look like.

## Open questions

Nobody has checked these in the game:

1. Does inheriting from a vanilla material work? Microsoft says yes. The Bedrock Wiki says it broke in 1.16.100, but its example has a `:` too many.
2. Does a pack's file load if no list names it?
3. In which order are materials from several packs combined? Salp sorts by path.
4. Which defines still work, with and without Vibrant Visuals?
5. Do upper and lower case matter in names? Salp says yes for references and no for parents.
6. What happens with an unknown material or parent? Salp reports an error.
