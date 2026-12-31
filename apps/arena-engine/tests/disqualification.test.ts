/**
 * ADR-036 · un bando con TODOS sus bots descalificados pierde (docs/user/bots/ciclo.md: «tu bot
 * pierde la batalla»). Antes sólo contaba en las batallas sin reaparición: con ella, el marcador
 * podía dar empate o incluso la victoria a quien había dejado de responder.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { loadRuleset, type Ruleset } from "../../../packages/game-rules/index.js";
import { Battle, type BattleConfig, type BotAgent } from "../src/sim/battle.js";
import { TeamDeathmatchMode, battleWinner, type ModeContext } from "../src/sim/modes.js";
import { initPhysics } from "../src/sim/physics.js";
import { emptyArena, sandbagLoadout } from "../src/fixtures.js";
import { IdleBot } from "../src/stubs.js";
import { record, verify } from "../src/replay.js";
import { restoreCheckpoint, saveCheckpoint } from "../src/checkpoint.js";

beforeAll(async () => {
  await initPhysics();
});

const LIMIT = 300;
/** Con 20 timeouts seguidos y una decisión cada 3 ticks, quien calla desde `t` cae en `t + 57`. */
const DQ_DELAY = 57;

/** Bot quieto que deja de responder para siempre en `from`. */
const silentFrom = (id: string, from: number): BotAgent => ({
  botId: id,
  decide: (obs: any) => (obs.tick >= from ? null : { forTick: obs.tick }),
});

interface Setup {
  /** vehículo → [bando, tick desde el que calla o null]. */
  bots: Record<string, [string, number | null]>;
  score?: Record<string, number>;
  ruleset?: Partial<Ruleset>;
  over?: Partial<BattleConfig>;
}

function configOf(s: Setup): BattleConfig {
  return {
    battleId: "dq",
    seed: "dq-seed",
    ruleset: loadRuleset("tdm_mvp@1", { timeLimitTicks: LIMIT, scoreToWin: 99, ...s.ruleset }),
    map: emptyArena(),
    participants: Object.entries(s.bots).map(([id, [team]]) => ({
      id,
      botId: `b_${id}`,
      team,
      spec: sandbagLoadout(),
    })),
    ...s.over,
  };
}

function attach(b: Battle, s: Setup): void {
  for (const [id, [, from]] of Object.entries(s.bots)) {
    b.attachBot(id, from === null ? new IdleBot(`b_${id}`) : silentFrom(`b_${id}`, from));
  }
  for (const [team, pts] of Object.entries(s.score ?? {})) (b as any).mode.score[team] = pts;
}

function play(s: Setup) {
  const b = new Battle(configOf(s));
  attach(b, s);
  const r = b.run();
  b.free();
  return { winner: r.winner, ticks: r.ticks, disqualified: r.disqualified, engine: r.versions.engine };
}

describe("individual", () => {
  const duel: Setup = { bots: { r1: ["red", 0], b1: ["blue", null] }, score: { red: 5, blue: 1 } };

  it("el descalificado pierde en ese momento, aunque vaya ganando", () => {
    expect(play(duel)).toMatchObject({ winner: "blue", ticks: DQ_DELAY, disqualified: ["r1"] });
  });

  it("también con el marcador igualado", () => {
    expect(play({ ...duel, score: {} })).toMatchObject({ winner: "blue", ticks: DQ_DELAY });
  });

  it("y si cae justo en el último tick", () => {
    expect(play({ ...duel, ruleset: { timeLimitTicks: DQ_DELAY } })).toMatchObject({ winner: "blue", ticks: DQ_DELAY });
  });

  it("los dos en el mismo tick: empate, sin mirar el marcador", () => {
    const both: Setup = { ...duel, bots: { r1: ["red", 0], b1: ["blue", 0] } };
    expect(play(both)).toMatchObject({ winner: "draw", ticks: DQ_DELAY, disqualified: ["b1", "r1"] });
  });

  it("con un solo bando (entrenamiento) no hay rival que gane: sigue hasta el límite", () => {
    expect(play({ bots: { r1: ["red", 0] } })).toMatchObject({ winner: "draw", ticks: LIMIT });
  });
});

describe("tres bandos", () => {
  const three: Setup = { bots: { a: ["ta", 0], b: ["tb", null], c: ["tc", null] }, score: { ta: 9, tb: 2, tc: 1 } };

  it("la batalla sigue entre los demás y el descalificado no gana por sus puntos", () => {
    expect(play(three)).toMatchObject({ winner: "tb", ticks: LIMIT, disqualified: ["a"] });
  });

  it("ni por alcanzar el objetivo en el tick en que cae", () => {
    const b = new Battle(configOf({ ...three, ruleset: { scoreToWin: 9 } }));
    attach(b, { ...three, score: {} });
    while (b.tick < DQ_DELAY) b.step();
    (b as any).mode.score.ta = 9;
    b.step();
    expect(b.isFinished()).toBe(false);
    b.free();
  });

  it("al caer el segundo gana el que queda", () => {
    const two: Setup = { ...three, bots: { a: ["ta", 0], b: ["tb", 60], c: ["tc", null] } };
    expect(play(two)).toMatchObject({ winner: "tc", ticks: 60 + DQ_DELAY });
  });
});

describe("por equipos", () => {
  const team = (r1: number | null, r2: number | null, score = {}): Setup => ({
    bots: { r1: ["red", r1], r2: ["red", r2], b1: ["blue", null], b2: ["blue", null] },
    score,
  });

  it("un miembro descalificado no hunde al equipo: decide el marcador", () => {
    const ahead = play(team(0, null, { red: 3, blue: 1 }));
    expect(ahead).toMatchObject({ winner: "red", ticks: LIMIT, disqualified: ["r1"] });
    expect(play(team(0, null))).toMatchObject({ winner: "draw", ticks: LIMIT });
  });

  it("con todos descalificados el equipo pierde al caer el último", () => {
    expect(play(team(0, 60, { red: 3 }))).toMatchObject({
      winner: "blue",
      ticks: 60 + DQ_DELAY,
      disqualified: ["r1", "r2"],
    });
  });
});

describe("la descalificación manda sobre los demás finales", () => {
  const veh = (team: string, over: object = {}) => ({ id: team, team, alive: true, disqualified: false, ...over });
  const winnerOf = (vehicles: object[], ruleset: Ruleset, tick = 10, prepare?: (m: TeamDeathmatchMode) => void) => {
    const mode = new TeamDeathmatchMode([...new Set(vehicles.map((v: any) => v.team))].sort());
    prepare?.(mode);
    const forfeited = new Set(vehicles.filter((v: any) => v.disqualified).map((v: any) => v.team));
    return battleWinner(mode, { tick, ruleset, vehicles, forfeited } as unknown as ModeContext);
  };
  const norespawn = loadRuleset("tdm_mvp@1", { respawn: { enabled: false, delayTicks: 0 } as Ruleset["respawn"] });

  it("sin reaparición: el rival muere en el mismo tick y gana igualmente", () => {
    const red = veh("red", { alive: false, disqualified: true });
    expect(winnerOf([red, veh("blue", { alive: false })], norespawn)).toBe("blue");
    expect(winnerOf([veh("red", { alive: false }), veh("blue", { alive: false })], norespawn)).toBe("draw");
  });

  it("desempate y prórroga se deciden entre los que quedan", () => {
    const trio = [veh("ta", { alive: false, disqualified: true }), veh("tb"), veh("tc")];
    const score = (m: TeamDeathmatchMode) => Object.assign(m.score, { ta: 7, tb: 3, tc: 2 });
    const tie = loadRuleset("tdm_mvp@1", { timeLimitTicks: 10, timeoutTiebreak: ["score"] });
    expect(winnerOf(trio, tie, 10, score)).toBe("tb");
    // ta empataba en cabeza con tb: sin ta no hay empate, así que no hay prórroga.
    const extra = loadRuleset("tdm_mvp@1", { timeLimitTicks: 10, overtime: { kind: "next_score_wins" } });
    expect(winnerOf(trio, extra, 10, (m) => Object.assign(m.score, { ta: 3, tb: 3, tc: 2 }))).toBe("tb");
  });
});

describe("versión del motor", () => {
  const duel: Setup = { bots: { r1: ["red", null], b1: ["blue", 0] } };

  it("sólo la re-simulación de 0.5.0 usa la regla de entonces, y se declara como tal", () => {
    expect(play(duel)).toMatchObject({ winner: "red", ticks: DQ_DELAY, engine: "0.6.0" });
    const old = play({ ...duel, over: { reproduceEngine: "0.5.0" } });
    expect(old).toMatchObject({ winner: "draw", ticks: LIMIT, disqualified: ["b1"], engine: "0.5.0" });
  });

  it("el replay nuevo se verifica; etiquetado como 0.5.0 deja de coincidir", async () => {
    const replay = await record(configOf(duel), (b) => attach(b, duel));
    expect((await verify(replay)).matches).toBe(true);
    const relabelled = structuredClone(replay);
    relabelled.header.versions = { ...relabelled.header.versions, engine: "0.5.0" };
    relabelled.result.versions = { ...relabelled.result.versions, engine: "0.5.0" };
    const v = await verify(relabelled);
    expect(v.rejected).toBeNull();
    expect(v.mismatches.map((m) => m.field)).toEqual(expect.arrayContaining(["winner", "ticks"]));
  });

  it("un checkpoint de 0.5.0 no se reanuda con 0.6.0", async () => {
    const s: Setup = { ...duel, over: { recordReplay: true } };
    const b = new Battle(configOf(s));
    attach(b, s);
    while (b.tick < 30) b.step();
    const ckpt = saveCheckpoint(b);
    b.free();
    ckpt.header.versions = { ...ckpt.header.versions, engine: "0.5.0" };
    const agents = { r1: new IdleBot("b_r1"), b1: new IdleBot("b_b1") };
    const outcome = await restoreCheckpoint(ckpt, agents).then(
      () => "reanudado",
      (e) => String(e),
    );
    expect(outcome).toContain("engine_version_mismatch: replay=0.5.0");
  });
});
