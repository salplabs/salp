# Data

Packages import [Salp's data](https://github.com/salplabs/data) from here:

```ts
import sprites from '@salplabs/data/bedrock/studio/particle/sprites.json'
```

The app imports only `bedrock/studio/particle` and `bedrock/studio/feature`. The compiled bundle that Rust reads leaves them out, so that nothing is downloaded twice. For schemas and other data, ask the service. Tests and the website can import any file.

`cargo bedrock-data` links `source` to the downloaded commit from `data.json` or to the folder in `data.local.json`. `dataDirectory()` returns the folder. See [Contributing](../../CONTRIBUTING.md#data).
