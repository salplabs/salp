# Open work

Known gaps and ideas. None of this is promised. Remove an entry when it is done.

**Check in Minecraft**

- Materials: the [open questions](material-files.md#open-questions).
- Models: compare Model Studio's previews with the game, and particles with Particle Studio's.
- Publishing: finding the Minecraft folder on Windows was only tested with copies of its folders.

**App**

- Model Studio: paint the layer under the pointer, and support `blend_via_shortest_path`.
- Particle Studio: try it with add-on makers and larger community packs.
- Texture Studio: draw layers on the graphics card. Not needed until large textures feel slow.
- Flow Studio: comments on the canvas, and points that bend a wire.
- Server panel: show which server version a project is pinned to.
- Add tests for autocomplete in Dialogue Studio, deleted and binary files in agent reviews, and setting up the debugger.

**Speed of the app** ([how to measure](ui-performance.md#measure))

- The desktop app was never measured, neither under load nor when idle.
- Splitting the editor and opening the menu of a tab miss the goal in some runs.
- Opening a studio has one frame above the goal, and a longer one the first time. What is left is mostly the number of elements.
- The agent session publishes everything at once, and `splitPublication` turns that into one value per field.

**Renderer** ([Pyrosome](../packages/pyrosome/README.md))

- Two WebGL2 views at once, one with a large model and one with terrain, need more than 6 ms of GPU time per frame.
- 50,000 moving particles need more than 4 ms of CPU time per frame on a slow computer.
- Compare previews with captures from Minecraft. So far we only compare our own pictures.
- Measure 120 Hz on a real screen, and a real phone. Test losing the device in galleries, item previews and worlds.

**Text editor** ([Pegea](../packages/pegea/README.md))

- With WebGPU, opening a 1 MB file for the second time missed its limit in `bench/limits.json` when we last measured it.
- Opening a 20 MB file takes longer than a frame.

**Graph editor** ([Catena](../packages/catena/README.md))

- Opening the 4,800-card graph for the first time stays just below a frame, with little room left.
- Safari was never measured, and nobody tried a real touch screen.
- Screen readers can't move from card to card.

**Agent**

- Measure whether a change to the tools helps agents.
- Support tools that run for a long time.

**Engine**

- `ModuleGraph::get_mut` and `clear_import_refs_at` rely on the caller to keep the index correct.
- Builds hash assets twice when they finish.
- Block states: suggestions for vanilla blocks list the states of all blocks, because the data doesn't say which block has which.
