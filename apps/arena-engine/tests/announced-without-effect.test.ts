/**
 * ADR-026 · Lo que el motor no aplica ni se anuncia ni se acepta en silencio.
 *
 *  - #233: `utility` se rechaza con `rejected_action` / `utility_unavailable`, sin tocar el resto de la
 *    orden ni el `stateHash` (los replays grabados antes con `utility` siguen verificándose).
 *  - #232: el WELCOME anuncia siempre `sharedTeamVision: false`; un ruleset nuevo que la pida se rechaza
 *    y uno ya guardado (replay, copia de reglas) se sigue cargando.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { RULESETS, loadRuleset, type Ruleset } from "../../../packages/game-rules/index.js";
import {
  RULES_PRESETS,
  engineRulesetFor,
  resolveRulesRequest,
  type RulesParams,
} from "../../../packages/game-rules/battle-rules.js";
import { Battle, type BattleConfig, type BotAgent } from "../src/sim/battle.js";
import { initPhysics } from "../src/sim/physics.js";
import { emptyArena, gunnerLoadout } from "../src/fixtures.js";
import { HunterBot, IdleBot } from "../src/stubs.js";
import { record, resimulateWithEvents, verify } from "../src/replay.js";
import { ProtocolServer } from "../src/protocol-server.js";

beforeAll(async () => {
  await initPhysics();
});

const REASON = "utility_unavailable";

/** Bot de verdad que además pide `utility` en cada orden y guarda lo que le contesta el motor. */
class UtilityBot implements BotAgent {
  readonly events: any[] = [];
  orders = 0;
  constructor(
    private readonly inner: BotAgent,
    private readonly utility: unknown,
  ) {}
  get botId() {
    return this.inner.botId;
  }
  decide(obs: any) {
    this.orders++;
    return { ...this.inner.decide(obs), ...(this.utility === undefined ? {} : { utility: this.utility }) };
  }
  onEvent(e: any) {
    this.events.push(e);
  }
  get rejected() {
    return this.events.filter((e) => e.kind === "rejected_action" && e.reason === REASON);
  }
}

/** Misma batalla que el ancla `dm_1v1` de rules-respawn-tiebreak.test.ts (motor anterior a este cambio). */
const DM_1V1 = { hash: "7b1b74e3c8b05e4e87aef8b56b10c44f4dc4139a6b4f94218448c802b226161f", ticks: 469 };
/** La misma batalla con `utility` y latencia simulada, medida con el motor de 8aa2f9db (anterior a este cambio). */
const LATENCY_BEFORE = { hash: "467c145a557f861acf48341ceffc06da5603ace05df52db206c479c778218371", ticks: 1912 };

function config(over: Partial<BattleConfig> = {}): BattleConfig {
  return {
    battleId: "rr",
    seed: "rules-seed",
    ruleset: loadRuleset("dm_practice@1"),
    map: emptyArena(),
    participants: [
      { id: "veh_1", botId: "b1", team: "t0", spec: gunnerLoadout() },
      { id: "veh_2", botId: "b2", team: "t1", spec: gunnerLoadout() },
    ],
    recordReplay: true,
    ...over,
  };
}

function play(utility: unknown, over: Partial<BattleConfig> = {}) {
  const b = new Battle(config(over));
  const bots = config().participants.map((p) => new UtilityBot(new HunterBot(p.botId), utility));
  bots.forEach((bot, i) => b.attachBot(`veh_${i + 1}`, bot));
  const result = b.run();
  const out = {
    result,
    bots,
    hashes: [...b.stateHashes],
    checkpoints: [...b.checkpoints],
    events: [...b.publicEvents],
  };
  b.free();
  return out;
}

const TWO_SLOTS = [{ slot: "mine_bay" }, { slot: "util_a", target: { x: 1, y: 2 } }, { slot: "mine_bay" }];

describe("#233 · utility se rechaza sin alterar la batalla", () => {
  it("un rechazo por ranura distinta y orden, con el tick de la orden", () => {
    const { bots } = play(TWO_SLOTS);
    const [bot] = bots;
    expect(bot.orders).toBeGreaterThan(100);
    expect(bot.rejected).toHaveLength(bot.orders * 2);
    expect(bot.rejected.slice(0, 3)).toEqual([
      { tick: 0, kind: "rejected_action", slot: "mine_bay", reason: REASON },
      { tick: 0, kind: "rejected_action", slot: "util_a", reason: REASON },
      { tick: 3, kind: "rejected_action", slot: "mine_bay", reason: REASON },
    ]);
  });

  it("el resto de la orden se aplica: mismo hash en CADA tick que sin utility y que el motor anterior", () => {
    const every = { hashEveryNTicks: 1, checkpointEveryNTicks: 30 };
    const plain = play(undefined, every);
    const withUtility = play(TWO_SLOTS, every);
    expect(plain.bots[0].rejected).toEqual([]);
    expect(withUtility.hashes.length).toBeGreaterThan(400);
    expect(withUtility.hashes).toEqual(plain.hashes);
    expect(withUtility.checkpoints).toEqual(plain.checkpoints);
    expect(withUtility.events).toEqual(plain.events);
    expect(withUtility.result).toEqual(plain.result);
    expect({ hash: withUtility.result.finalStateHash, ticks: withUtility.result.ticks }).toEqual(DM_1V1);
  });

  it("no penaliza: ni timeouts ni descalificación por pedir sólo utility", () => {
    const { bots, result } = play(TWO_SLOTS);
    expect(result.disqualified).toEqual([]);
    for (const bot of bots) expect(bot.events.filter((e) => e.kind === "decision_timeout")).toEqual([]);
  });

  it("no inunda: tope de 8 por orden y nada con la lista vacía o basura de un agente en proceso", () => {
    const many = play(Array.from({ length: 50 }, (_, i) => ({ slot: `u_${i}` })));
    expect(many.bots[0].rejected).toHaveLength(many.bots[0].orders * 8);
    for (const junk of [[], "mine_bay", null, 7, [null, 3, { slot: 7 }, {}]]) {
      const r = play(junk);
      expect(r.bots[0].rejected, JSON.stringify(junk)).toEqual([]);
      expect(r.result.finalStateHash).toBe(DM_1V1.hash);
    }
  });

  it("un vehículo destruido no recibe el rechazo, igual que con el resto de órdenes", () => {
    const ruleset = loadRuleset("tdm_mvp@1", { respawn: { enabled: true, delayTicks: 3000 } });
    const b = new Battle(config({ ruleset, recordReplay: false }));
    const bots = ["b1", "b2"].map((id) => new UtilityBot(new IdleBot(id), TWO_SLOTS));
    bots.forEach((bot, i) => b.attachBot(`veh_${i + 1}`, bot));
    b.step();
    const v = b.getVehicle("veh_1")!;
    v.hullHp = 0;
    v.alive = false;
    for (let i = 0; i < 30; i++) b.step();
    expect(bots[0].orders).toBeGreaterThan(5);
    expect(bots[0].rejected).toHaveLength(2);
    expect(bots[1].rejected).toHaveLength(bots[1].orders * 2);
    b.free();
  });

  it("el replay con utility se verifica y la re-simulación regenera los mismos rechazos", async () => {
    const bots = ["b1", "b2"].map((id) => new UtilityBot(new HunterBot(id), TWO_SLOTS));
    const replay = await record(config(), (b) => bots.forEach((bot, i) => b.attachBot(`veh_${i + 1}`, bot)));
    expect(replay.commands[0].command.utility).toEqual(TWO_SLOTS);
    expect(JSON.stringify(replay.events)).not.toContain(REASON);
    const v = await verify(replay);
    expect(v.mismatches).toEqual([]);
    expect(v.matches).toBe(true);
    let regenerated = 0;
    await resimulateWithEvents(replay, (vid, e) => {
      if (vid === "veh_1" && e.reason === REASON) regenerated++;
    });
    expect(regenerated).toBe(bots[0].rejected.length);
  });

  it("con latencia simulada, la orden en vuelo no cambia respecto al motor anterior", () => {
    const r = play(TWO_SLOTS, { simulatedLatency: { minCycles: 0, maxCycles: 2 } });
    expect({ hash: r.result.finalStateHash, ticks: r.result.ticks }).toEqual(LATENCY_BEFORE);
  });
});

describe("#232 · sharedTeamVision nunca se anuncia a true", () => {
  /** Ruleset ya guardado con la opción a true: no pasa por loadRuleset (copia de reglas, cabecera). */
  const stored = (): Ruleset => ({ ...loadRuleset("dm_practice@1"), sharedTeamVision: true });

  it("un ruleset nuevo que la pida se rechaza con un mensaje claro; false y ausente valen", () => {
    expect(() => loadRuleset("tdm_mvp@1", { sharedTeamVision: true })).toThrow(
      /tdm_mvp@1 no válido: sharedTeamVision: true no se admite: la visión compartida de equipo no está implementada/,
    );
    expect(() => loadRuleset("tdm_mvp@1", { sharedTeamVision: "true" as unknown as boolean })).toThrow(/no se admite/);
    expect(loadRuleset("tdm_mvp@1", { sharedTeamVision: false }).sharedTeamVision).toBe(false);
  });

  it("ningún ruleset del catálogo ni preset la pide, y el personalizado no la admite", () => {
    for (const [id, r] of Object.entries(RULESETS)) expect(r.sharedTeamVision, id).toBe(false);
    for (const p of RULES_PRESETS) {
      const params = { ...p.params, teamSize: p.teamSizes[0] } as RulesParams;
      expect(engineRulesetFor(params, "x@1").sharedTeamVision, p.id).toBe(false);
    }
    const res = resolveRulesRequest({ preset: "custom", teamSize: 2, params: { sharedTeamVision: true } });
    expect(res.ok).toBe(false);
    expect(res.errors).toContainEqual(
      expect.objectContaining({ field: "rules.params.sharedTeamVision", code: "unknown_field" }),
    );
  });

  it("el WELCOME anuncia false aunque la batalla juegue un ruleset guardado con true", async () => {
    const participants = config().participants.map((p) => ({ ...p, botId: `bot_${p.botId}` }));
    const battle = await Battle.create(config({ ruleset: stored(), participants }));
    const expected = { botId: "bot_b1", vehicleId: "veh_1", battleToken: "t".repeat(16) };
    const server = new ProtocolServer({ battle, catalogVersion: "mvp@1", expected: [expected] });
    try {
      const welcome = (server as any).buildWelcome(expected);
      expect(welcome.rules.rulesetId).toBe("dm_practice@1");
      expect(welcome.rules.sharedTeamVision).toBe(false);
    } finally {
      server.stop();
      battle.free();
    }
  });

  it("un replay grabado con true se carga y se verifica igual, con el mismo hash que con false", async () => {
    const attach = (b: Battle) => ["b1", "b2"].forEach((id, i) => b.attachBot(`veh_${i + 1}`, new HunterBot(id)));
    const replay = await record(config({ ruleset: stored() }), attach);
    expect(replay.header.ruleset.sharedTeamVision).toBe(true);
    expect((await verify(replay)).matches).toBe(true);
    expect(replay.result.finalStateHash).toBe(DM_1V1.hash);
  });
});
