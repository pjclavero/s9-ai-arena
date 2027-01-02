/** Despliegue: salidas opcionales en el motor. Sin ellas nada cambia; con ellas, el replay guarda la salida real. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { loadRuleset } from "../../../packages/game-rules/index.js";
import { completenessProblems } from "../../replay-service/src/s9r/completeness.js";
import { readS9rReplay, writeS9rReplay } from "../../replay-service/src/testing/s9r-fixture.js";
import { checkpointFromJsonl, restoreCheckpoint, saveCheckpoint, checkpointToJsonl } from "../src/checkpoint.js";
import { emptyArena, gunnerLoadout, mvpArena } from "../src/fixtures.js";
import { buildHeaderV2, headerIncompatibility, record, runningVersions, verify, type Replay } from "../src/replay.js";
import { Battle, type BattleConfig, type Participant } from "../src/sim/battle.js";
import { initPhysics } from "../src/sim/physics.js";
import { HunterBot, IdleBot } from "../src/stubs.js";

beforeAll(async () => {
  await initPhysics();
});

const config = (over: Partial<BattleConfig> = {}): BattleConfig => ({
  battleId: "despliegue",
  seed: "despliegue",
  ruleset: { ...loadRuleset("tdm_mvp@1"), timeLimitTicks: 600 },
  map: mvpArena(),
  participants: Array.from({ length: 4 }, (_, i): Participant => ({
    id: `veh_${i + 1}`,
    botId: `b${i + 1}`,
    team: i < 2 ? "A" : "B",
    spec: gunnerLoadout(),
  })),
  ...over,
});
const hunters = (b: Battle) => {
  for (const p of b.config.participants) b.attachBot(p.id, new HunterBot(p.botId));
};
const poses = [
  { botId: "b1", x: 12, y: 30, heading: 0.25, turretHeading: 0.5 },
  { botId: "b2", x: 12, y: 50, heading: -0.25, turretHeading: -0.5 },
  { botId: "b3", x: 108, y: 30, heading: 3, turretHeading: 2.5 },
  { botId: "b4", x: 108, y: 50, heading: -3, turretHeading: -2.5 },
];

describe("sin despliegue", () => {
  it("la cabecera es la de siempre: formato 2 y sin el campo", () => {
    for (const c of [config(), config({ initialPoses: undefined })]) {
      const h = buildHeaderV2(c, runningVersions(c.ruleset.rulesetId));
      expect(h.formatVersion).toBe(2);
      expect(h).not.toHaveProperty("initialPoses");
    }
  });

  it("pedir justo las salidas por defecto da la misma batalla, hash a hash", async () => {
    const plain = await record(config(), hunters);
    const starts = await Battle.defaultStarts(config());
    const same = await record(config({ initialPoses: starts.map(({ turretArcRad: _, ...p }) => p) }), hunters);
    expect(same.stateHashes).toEqual(plain.stateHashes);
    expect(same.result).toEqual(plain.result);
  });
});

describe("con despliegue", () => {
  it("cada bot nace donde y como se dijo", () => {
    const b = new Battle(config({ initialPoses: poses }));
    for (const v of b.getVehicles()) {
      const want = poses.find((p) => p.botId === v.botId)!;
      const at = b.getPhysics().pose(v.id)!;
      expect(at.position.x).toBeCloseTo(want.x, 4);
      expect(at.position.y).toBeCloseTo(want.y, 4);
      expect([v.heading, v.turretHeading]).toEqual([want.heading, want.turretHeading]);
    }
    b.free();
  });

  it("el replay guarda la salida real, pasa por disco y se verifica", async () => {
    const r = await record(config({ initialPoses: poses }), hunters);
    expect(r.header.formatVersion).toBe(3);
    const dir = mkdtempSync(join(tmpdir(), "s9-deploy-"));
    try {
      const back = (await readS9rReplay((await writeS9rReplay(dir, r)).path)) as Replay;
      expect(back.header.initialPoses).toEqual(poses);
      expect(await verify(back)).toMatchObject({ matches: true, rejected: null });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const first = r.snapshots[0];
    expect(Math.hypot(first.vehicles[0].position.x - 12, first.vehicles[0].position.y - 30)).toBeLessThan(1);
  });

  it("un replay con la salida cambiada, quitada o rota no cuela", async () => {
    const r = await record(config({ initialPoses: poses }), hunters);
    const withHeader = (h: object): Replay => ({ ...r, header: { ...r.header, ...h } });
    const moved = poses.map((p, i) => (i === 0 ? { ...p, x: p.x + 0.5 } : p));
    expect(await verify(withHeader({ initialPoses: moved }))).toMatchObject({ matches: false, rejected: null });
    expect((await verify(withHeader({ initialPoses: undefined }))).rejected).toMatch(/^deployment_mismatch/);
    expect((await verify(withHeader({ formatVersion: 2 }))).rejected).toMatch(/^deployment_mismatch/);
    expect((await verify(withHeader({ initialPoses: poses.slice(1) }))).rejected).toMatch(/^deployment_invalid/);
    expect(headerIncompatibility(withHeader({ formatVersion: 5 }).header)).toMatch(/^unsupported_format/);
    // 4 existe (sistemas de vehículo), pero este replay no los lleva.
    expect(headerIncompatibility(withHeader({ formatVersion: 4 }).header)).toMatch(/^systems_mismatch/);

    const content = { stateHashes: 1, checkpoints: 1, snapshots: 1, finalStateHash: "x" };
    expect(completenessProblems({ ...content, header: r.header })).not.toContainEqual(expect.stringMatching(/format/));
    expect(completenessProblems({ ...content, header: { ...r.header, initialPoses: undefined } })).toContainEqual(
      expect.stringMatching(/formatVersion/),
    );
  });

  it("el motor no arranca con un despliegue incompleto, repetido, fuera de la arena o no numérico", () => {
    const bad = [
      poses.slice(1),
      [...poses, { ...poses[0], botId: "otro" }],
      [poses[0], ...poses.slice(0, 3)],
      [{ ...poses[0], botId: "otro" }, ...poses.slice(1)],
      [{ ...poses[0], x: -1 }, ...poses.slice(1)],
      [{ ...poses[0], heading: Number.NaN }, ...poses.slice(1)],
    ];
    for (const initialPoses of bad) expect(() => new Battle(config({ initialPoses }))).toThrow(/despliegue no válido/);
  });

  it("los bots reciben los mismos campos que sin despliegue: nada nuevo sobre el rival ni sobre su formación", () => {
    const shape = (v: unknown): unknown =>
      Array.isArray(v)
        ? "lista"
        : v && typeof v === "object"
          ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shape(x)]))
          : typeof v;
    const first = (c: BattleConfig) => {
      const seen: unknown[] = [];
      const b = new Battle(c);
      for (const p of c.participants)
        b.attachBot(p.id, {
          botId: p.botId,
          decide: (o: unknown) => {
            seen.push(shape(o));
            return null;
          },
        });
      b.step();
      b.free();
      return seen;
    };
    // Arena vacía: lo que ve cada sensor no depende de tapar o no al rival.
    const far = poses.map((p) => ({ ...p, x: p.x < 60 ? 12 : 108 }));
    const map = emptyArena();
    expect(first(config({ map, initialPoses: far }))).toEqual(first(config({ map })));
  });

  it("un checkpoint conserva el despliegue", async () => {
    const c = config({ initialPoses: poses, recordReplay: true });
    const b = new Battle(c);
    hunters(b);
    for (let i = 0; i < 60; i++) b.step();
    const ckpt = checkpointFromJsonl(checkpointToJsonl(saveCheckpoint(b)));
    const agents = Object.fromEntries(c.participants.map((p) => [p.id, new IdleBot(p.botId)]));
    const again = await restoreCheckpoint(ckpt, agents);
    expect(again.stateHash()).toBe(b.stateHash());
    b.free();
    again.free();
  });
});
