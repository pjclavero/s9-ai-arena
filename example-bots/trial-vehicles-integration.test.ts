/**
 * Bloques 26 y 27 · salida de la tanda 1 con bots DE VERDAD: sentinel.py (subproceso) contra sentinel.js, por WebSocket y con
 * el catálogo de ensayo. Lo que reciben cumple el protocolo, gastan combustible y munición, y el replay se vuelve a simular.
 *
 * Necesita Python con `websocket-client`: sólo con RUN_SLOW=1 (trabajo `trial-match` de .github/workflows/trial-match.yml).
 */
import { describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { loadRuleset } from "../packages/game-rules/index.js";
import { battleSystemsInput, vehicleSpecOf } from "../packages/vehicle-systems/battle-input.js";
import { EXAMPLE_CATALOG, VEHICLE_HOLD, VEHICLE_RACK } from "../packages/vehicle-systems/examples/vehicles.js";
import { Battle } from "../apps/arena-engine/src/sim/battle.js";
import { replayFromBattle, verify } from "../apps/arena-engine/src/replay.js";
import { emptyArena } from "../apps/arena-engine/src/fixtures.js";
import { ProtocolServer, type ExpectedBot } from "../apps/arena-engine/src/protocol-server.js";
import { SentinelBot } from "./javascript/sentinel.js";

const ROOT = join(import.meta.dirname, "..");
const PYTHON = process.env.PYTHON_BIN ?? join(ROOT, "sdks/python/.venv/bin/python");
const slow = process.env.RUN_SLOW === "1" ? describe : describe.skip;

/** El SentinelBot de siempre, que además guarda lo que le llega por el cable. */
class Recorder extends SentinelBot {
  welcome: any;
  seen: any[] = [];
  onWelcome(w: any) {
    this.welcome = structuredClone(w);
    super.onWelcome(w);
  }
  onObservation(o: any) {
    this.seen.push(structuredClone(o));
    return super.onObservation(o);
  }
}

function schemaErrors(): (name: string, doc: unknown) => string[] {
  const dir = join(ROOT, "packages/protocol/schemas");
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".json"))) {
    ajv.addSchema(JSON.parse(readFileSync(join(dir, f), "utf8")), f);
  }
  return (name, doc) => {
    const check = ajv.getSchema(`${name}.schema.json`)!;
    return check(doc) ? [] : check.errors!.map((e) => `${e.instancePath} ${e.message}`);
  };
}

slow("1v1 de ensayo: Python contra JavaScript", () => {
  it("se juega entera, cumple el protocolo y se vuelve a simular igual", async () => {
    const systems = battleSystemsInput(EXAMPLE_CATALOG, [
      { botId: "bot_js", config: VEHICLE_HOLD },
      { botId: "bot_py", config: VEHICLE_RACK },
    ]);
    const battle = await Battle.create({
      battleId: "trial_match",
      seed: "trial-match",
      ruleset: loadRuleset("tdm_mvp@1", {
        timeLimitTicks: 900,
        maxConsecutiveTimeouts: 20,
        respawn: { enabled: false, delayTicks: 0 },
      }),
      map: emptyArena(),
      participants: systems.vehicles.map(({ botId, config }, i) => ({
        id: `veh_${i + 1}`,
        botId,
        team: i ? "blue" : "red",
        spec: vehicleSpecOf(config, EXAMPLE_CATALOG),
      })),
      recordReplay: true,
      systems,
    });
    const startKg = battle.getVehicles().map((v) => v.massKg());
    const expected: ExpectedBot[] = ["bot_js", "bot_py"].map((botId, i) => ({
      botId,
      vehicleId: `veh_${i + 1}`,
      battleToken: `tok_${botId}_00000000`,
    }));
    const server = new ProtocolServer({
      battle,
      catalogVersion: EXAMPLE_CATALOG.version,
      expected,
      tickIntervalMs: 15,
      decisionDeadlineMs: 300,
      port: 0,
    });
    const url = `ws://127.0.0.1:${server.port}`;
    const script = (name: string) => join(ROOT, "example-bots/python", name);
    const args = [script("_run_bot.py"), script("sentinel.py"), "SentinelBot", "bot_py", url, expected[1].battleToken];
    const py = spawn(PYTHON, args, { env: { ...process.env, PYTHONPATH: join(ROOT, "sdks/python") } });
    let pyErrors = "";
    py.stderr.on("data", (d) => (pyErrors += d));
    py.on("error", (e) => (pyErrors += e));
    const js = new Recorder("bot_js");
    const jsRun = js.run(url, expected[0].battleToken);
    try {
      await server.whenAllConnected();
      server.start();
      const result = await server.waitForResult();
      await jsRun;
      expect(result.disqualified, pyErrors).toEqual([]);

      const errors = schemaErrors();
      expect(errors("welcome", js.welcome)).toEqual([]);
      expect(js.seen.length).toBeGreaterThan(100);
      for (const o of js.seen) expect(errors("observation", o)).toEqual([]);

      const replay = replayFromBattle(battle, result);
      for (const id of ["veh_1", "veh_2"]) {
        const orders = replay.commands
          .filter((c: any) => c.vehicleId === id)
          .flatMap((c: any) => c.command.orders ?? []);
        expect(orders.length, `${id} manda órdenes: ${pyErrors}`).toBeGreaterThan(50);
      }
      // Girar se acepta siempre. Una reparación puede acabar interrumpida por un disparo: aquí no se mira.
      const aims = new Set(
        replay.commands
          .filter((c: any) => c.vehicleId === "veh_1")
          .flatMap((c: any) => c.command.orders ?? [])
          .filter((o: any) => o.action === "aim")
          .map((o: any) => o.orderId),
      );
      const answers = js.seen.flatMap((o) => o.systems.results).filter((r: any) => aims.has(r.orderId));
      expect(answers.length).toBeGreaterThan(50);
      expect(new Set(answers.map((r: any) => r.status))).toEqual(new Set(["accepted"]));
      battle.getVehicles().forEach((v, i) => expect(v.massKg()).toBeLessThan(startKg[i]));
      // Los dos han disparado: a cada santabárbara le faltan proyectiles.
      const { holders } = (battle as any).systems.battle.inventory;
      const shells = holders.map((h: any) => h.containers.find((c: any) => c.id === "magazine")?.units ?? 0);
      for (const left of shells) expect(left).toBeLessThan(40);
      // Como si viniera de disco.
      expect(await verify(JSON.parse(JSON.stringify(replay)))).toMatchObject({ matches: true, rejected: null });
      console.log(`ensayo 1v1: ganador=${result.winner}, ticks=${result.ticks}, proyectiles restantes=${shells}`);
    } finally {
      py.kill();
      server.stop();
      battle.free();
    }
  }, 120_000);
});
