# Data

Packages import [Salp's data](https://github.com/salplabs/data) from here:

```ts
import sprites from '@salplabs/data/bedrock/studio/particle/sprites.json'
```

`cargo bedrock-data` creates the `source` link. It leads to the downloaded commit from `data.json`, or to the folder in `data.local.json`. Scripts that need the folder can call `dataDirectory()`. See [Contributing](../../CONTRIBUTING.md#data).
