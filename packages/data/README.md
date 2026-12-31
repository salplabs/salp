# Data

The one way for packages to use [Salp's data](https://github.com/salplabs/data):

```ts
import sprites from '@salplabs/data/bedrock/studio/particle/sprites.json'
```

`source` is a link that `cargo bedrock-data` sets, to the commit in `data.json` or to the folder in `data.local.json`. Scripts that read files get the folder from `dataDirectory()`. [Using your own data](../../CONTRIBUTING.md#data)
