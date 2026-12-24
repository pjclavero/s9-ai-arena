/**
 * ADR-026 · Sólo un `fire`/`deployMine` rechazado anula un intento. Un rechazo de otra parte de la orden
 * sobre la misma ranura (`utility`, `modules`, `radio`) no puede bajar `shotsFired` (público) ni falsear la
 * precisión. Referencia independiente: la munición y las cargas GASTADAS en el motor.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { loadRuleset } from "../../../packages/game-rules/index.js";
import { initPhysics } from "../../arena-engine/src/sim/physics.js";
import type { BotAgent } from "../../arena-engine/src/sim/battle.js";
import { record } from "../../arena-engine/src/replay.js";
import { emptyArena, gunnerLoadout, minerLoadout } from "../../arena-engine/src/fixtures.js";
import { HunterBot } from "../../arena-engine/src/stubs.js";
import { computeBattleStats } from "../src/stats.js";

beforeAll(async () => {
  await initPhysics();
});

type Extra = (tick: number) => Record<string, unknown>;

/** HunterBot al que se le añade, en cada orden, lo que diga `extra`. */
class ExtraBot implements BotAgent {
  private readonly inner: HunterBot;
  constructor(
    readonly botId: string,
    private readonly extra: Extra,
  ) {
    this.inner = new HunterBot(botId);
  }
  decide(obs: any) {
    return { ...this.inner.decide(obs), ...this.extra(obs.tick) };
  }
}

/** Duelo con y sin `extra` en veh_1: estadísticas, trayectoria y consumo real de veh_1. */
async function play(extra: Extra, spec = gunnerLoadout()) {
  let spent = { shots: -1, mines: -1 };
  const replay = await record(
    {
      battleId: "rr",
      seed: "rules-seed",
      ruleset: loadRuleset("dm_practice@1", { timeLimitTicks: 900 }),
      map: emptyArena(),
      participants: [
        { id: "veh_1", botId: "b1", team: "t0", spec },
        { id: "veh_2", botId: "b2", team: "t1", spec: gunnerLoadout() },
      ],
    },
    (b) => {
      b.attachBot("veh_1", new ExtraBot("b1", extra));
      b.attachBot("veh_2", new HunterBot("b2"));
      const run = b.run.bind(b);
      b.run = (max?: number) => {
        const result = run(max);
        const v = b.getVehicle("veh_1")!;
        spent = {
          shots: v.modulesOf("ammo").reduce((a, m) => a + (m.spec.rounds ?? 0) - m.ammo, 0),
          mines: v.modulesOf("mine").reduce((a, m) => a + (m.spec.charges ?? 0) - m.charges, 0),
        };
        return result;
      };
    },
  );
  const stats = await computeBattleStats(replay);
  return { stats, me: stats.perBot["veh_1"], spent, hash: replay.result.finalStateHash };
}

/** Todo menos el diagnóstico de rechazos, que es lo único que debe cambiar. */
function comparable(stats: Awaited<ReturnType<typeof computeBattleStats>>) {
  const s = structuredClone(stats);
  for (const bot of Object.values(s.perBot)) {
    bot.rejectionsByReason = {};
    bot.radioDroppedByReason = {};
    for (const m of Object.values(bot.perModule)) m.rejections = 0;
  }
  return s;
}

describe("los intentos sólo los anula un rechazo de fire/deployMine", () => {
  it("control: los disparos rechazados (cooldown) sí se restan, y lo aceptado es la munición gastada", async () => {
    const { me, spent } = await play(() => ({ fire: ["turret_main"] }));
    expect(me.rejectionsByReason.cooldown).toBeGreaterThan(0);
    expect(spent.shots).toBeGreaterThan(0);
    expect(me.shotsFired).toBe(spent.shots);
    expect(me.perModule.turret_main.uses).toBe(spent.shots);
  });

  it("utility sobre el arma: mismas estadísticas, sólo cambia el diagnóstico de rechazos", async () => {
    const plain = await play(() => ({}));
    const abuse = await play(() => ({ utility: [{ slot: "turret_main" }] }));
    expect(plain.me.shotsFired).toBeGreaterThan(0);
    expect(abuse.hash).toBe(plain.hash);
    expect(comparable(abuse.stats)).toEqual(comparable(plain.stats));
    expect(abuse.me.shotsFired).toBe(abuse.spent.shots);
    const extra = abuse.me.rejectionsByReason.utility_unavailable;
    expect(extra).toBeGreaterThan(100);
    expect(abuse.me.rejectionsByReason).toEqual({ ...plain.me.rejectionsByReason, utility_unavailable: extra });
    expect(abuse.me.perModule.turret_main.rejections).toBe(plain.me.perModule.turret_main.rejections + extra);
  });

  it("utility sobre la bahía de minas: las minas contadas son las desplegadas", async () => {
    const mine = { deployMine: { slot: "mine_bay" } };
    const plain = await play(() => mine, minerLoadout());
    const abuse = await play(() => ({ ...mine, utility: [{ slot: "mine_bay" }] }), minerLoadout());
    expect(plain.spent.mines).toBeGreaterThan(0);
    // Control: también hay rechazos propios de la mina, y ésos sí se restan.
    expect(Object.keys(plain.me.rejectionsByReason)).toEqual(expect.arrayContaining(["cooldown", "no_charges"]));
    expect(plain.me.perModule.mine_bay.uses).toBe(plain.spent.mines);
    expect(plain.me.minesDeployed).toBe(plain.spent.mines);
    expect(abuse.me.rejectionsByReason.utility_unavailable).toBeGreaterThan(100);
    expect(comparable(abuse.stats)).toEqual(comparable(plain.stats));
  });

  it("encender el arma antes de tiempo (reactivating) no es un disparo fallido", async () => {
    const power = (enabled: boolean) => ({ modules: [{ slot: "turret_main", enabled }] });
    /** Se apaga en el tick 0 y se enciende en el 15; `early` lo pide además antes de tiempo. */
    const orders =
      (early: boolean): Extra =>
      (tick) =>
        tick === 0 ? power(false) : tick === 15 || (early && tick < 15) ? power(true) : {};
    const plain = await play(orders(false));
    const early = await play(orders(true));
    expect(early.me.rejectionsByReason.reactivating).toBe(4);
    expect(plain.me.rejectionsByReason.reactivating).toBeUndefined();
    expect(plain.me.shotsFired).toBeGreaterThan(4);
    expect(comparable(early.stats)).toEqual(comparable(plain.stats));
    expect(early.me.shotsFired).toBe(early.spent.shots);
  });

  it("un mensaje de radio dirigido al arma (radio_dropped) tampoco", async () => {
    const plain = await play(() => ({}));
    const abuse = await play(() => ({ radio: [{ slot: "turret_main", data: "AAAA" }] }));
    expect(abuse.me.radioDroppedByReason.no_radio).toBeGreaterThan(100);
    expect(comparable(abuse.stats)).toEqual(comparable(plain.stats));
    expect(abuse.me.shotsFired).toBe(abuse.spent.shots);
  });
});
