import { readFileSync } from "node:fs";
import { verify } from "../../apps/arena-engine/src/replay.ts";
import { initPhysics } from "../../apps/arena-engine/src/sim/physics.ts";
await initPhysics();
let bad = 0;
for (const [name, r] of Object.entries<any>(JSON.parse(readFileSync(process.argv[2], "utf8")))) {
  const v = await verify(r);
  console.log("VERIFICADO", name, "matches=", v.matches, "rejected=", v.rejected, "tick=", v.divergedAtTick, v.divergedComponents, r.stateHashes.length, "hashes", r.checkpoints.length, "checkpoints");
  if (!v.matches) bad++;
}
process.exit(bad ? 1 : 0);
