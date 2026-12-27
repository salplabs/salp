// @ts-check
import { system, world } from "@minecraft/server";

const SEA_LEVEL = 62;
const REMARKS = ["Lovely.", "Still fine.", "Something is humming.", "It knows your name."];

system.runInterval(() => {
  for (const player of world.getAllPlayers()) {
    const depth = SEA_LEVEL - Math.floor(player.location.y);
    if (!player.isInWater || depth < 0) continue;

    const remark = REMARKS[Math.min(Math.floor(depth / 10), REMARKS.length - 1)];
    player.onScreenDisplay.setActionBar(`${depth} m down. ${remark}`);
  }
}, 10);
