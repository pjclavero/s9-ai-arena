// TEMPORAL: graba replays con el motor de <raíz> (tsx record.ts <raíz> <salida>).
import { writeFileSync } from "node:fs";
const [root, out] = process.argv.slice(2);
const { loadRuleset } = await import(`${root}/packages/game-rules/index.ts`);
const { record } = await import(`${root}/apps/arena-engine/src/replay.ts`);
const { initPhysics } = await import(`${root}/apps/arena-engine/src/sim/physics.ts`);
const { emptyArena, ctfArena, gunnerLoadout, minerLoadout } = await import(`${root}/apps/arena-engine/src/fixtures.ts`);
const { HunterBot } = await import(`${root}/apps/arena-engine/src/stubs.ts`);
await initPhysics();
const utility = [{ slot: "mine_bay" }, { slot: "util_a", target: { x: 1, y: 2 } }, { slot: "mine_bay" }];
const mk = (n: number, dm: boolean) =>
  Array.from({ length: n }, (_, i) => ({
    id: `veh_${i + 1}`, botId: `b${i + 1}`, team: dm ? `t${i}` : i % 2 ? "blue" : "red",
    spec: i % 3 === 2 ? minerLoadout() : gunnerLoadout(),
  }));
const latency = { simulatedLatency: { minCycles: 0, maxCycles: 2 } };
const cases: any = {
  dm: { ruleset: loadRuleset("dm_practice@1"), map: emptyArena(), participants: mk(2, true) },
  dm_latency: { ruleset: loadRuleset("dm_practice@1"), map: emptyArena(), participants: mk(2, true), ...latency },
  tdm: { ruleset: loadRuleset("tdm_mvp@1", { timeLimitTicks: 3000 }), map: emptyArena(), participants: mk(4, false) },
  ctf_vision: {
    ruleset: { ...loadRuleset("ctf_mvp@1", { timeLimitTicks: 2000 }), sharedTeamVision: true },
    map: ctfArena(), participants: mk(2, false),
  },
};
const all: any = {};
for (const [name, c] of Object.entries<any>(cases)) {
  const config = { battleId: "rr", seed: "rules-seed", hashEveryNTicks: 1, ...c };
  // La cadencia del hash no entra en el estado.
  const r = await record(config, (b: any) => {
    for (const p of c.participants) {
      const h = new HunterBot(p.botId);
      b.attachBot(p.id, { botId: p.botId, decide: (o: any) => ({ ...h.decide(o), utility }) });
    }
  });
  all[name] = r;
  console.log("GRABADO", name, r.result.finalStateHash, r.result.ticks, "utility en", r.commands.filter((x: any) => x.command.utility).length, "de", r.commands.length);
}
writeFileSync(out, JSON.stringify(all));
