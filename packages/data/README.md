# Data

Packages import [Salp's data](https://github.com/salplabs/data) from here:

```ts
import sprites from '@salplabs/data/bedrock/studio/particle/sprites.json'
```

`cargo bedrock-data` links `source` to the downloaded commit from `data.json` or to the folder in `data.local.json`. `dataDirectory()` returns the folder. See [Contributing](../../CONTRIBUTING.md#data).
