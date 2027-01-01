# Open work

Known gaps and ideas. Remove entries when they are done.

**Verify in Minecraft**

- Materials: the [open questions](material-files.md#open-questions).
- Compare the previews of Model Studio and Particle Studio with the game.
- Detection of the Minecraft folder on Windows was only tested with copies of its folders.

**App**

- Model Studio: paint the layer under the pointer, support `blend_via_shortest_path`.
- Particle Studio: test with add-on authors and larger community packs.
- Texture Studio: composite layers on the GPU, if large textures become slow.
- Flow Studio: comments and wire waypoints.
- Server panel: show the pinned server version of a project.
- Tests for completion in Dialogue Studio, deleted and binary files in agent reviews, and debugger setup.

**App performance** ([benchmarks](ui-performance.md#measure))

- The desktop app hasn't been measured.
- Splitting the editor and opening a tab menu miss the goal in some runs.
- Opening a studio has one frame above the goal, and a longer one on first use, mostly because of the number of elements.
- The agent session publishes its whole state at once, which `splitPublication` splits into values.

**Renderer** ([Pyrosome](../packages/pyrosome/README.md))

- Two WebGL2 views with a large model and terrain need more than 6 ms of GPU time per frame.
- 50,000 moving particles need more than 4 ms of CPU time per frame on a slow computer.
- Compare previews with captures from Minecraft.
- Measure on a 120 Hz display and on a phone. Test device loss in galleries, item previews and worlds.

**Text editor** ([Pegea](../packages/pegea/README.md))

- Reopening a 1 MB file with WebGPU exceeded its limit in `bench/limits.json` in the last measurement.
- Opening a 20 MB file takes longer than a frame.

**Graph editor** ([Catena](../packages/catena/README.md))

- Opening the graph with 4,800 nodes for the first time takes almost a whole frame.
- Safari and touch screens are untested.
- Screen readers can't navigate between nodes.

**Agent**

- Evaluate how tool changes affect agents.
- Long-running tools.

**Engine**

- `ModuleGraph::get_mut` and `clear_import_refs_at` rely on the caller to keep the index correct.
- Builds hash assets twice at the end.
- Block states: completions for vanilla blocks list the states of all blocks, because the data has no mapping.
