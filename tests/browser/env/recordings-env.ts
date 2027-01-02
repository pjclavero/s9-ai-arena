/**
 * MB-045 · Grabaciones para el E2E de navegador: vídeos sintéticos y el servidor de control REAL del streamer, sin
 * emitir nada. La API sólo lo ve mientras existe `flag` (lo pone run.sh): así la fase 1 sigue siendo un entorno sin
 * streamer, y de paso prueba que las grabaciones se ven y se descargan con él parado.
 */
import type { Knex } from "knex";
import { copyFileSync, existsSync, mkdirSync, truncateSync, utimesSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HttpStreamerClient, type StreamerClient } from "../../../apps/api/src/services/streamer-client.js";
import { createLogger, DEFAULT_CONFIG, SecretRegistry } from "../../../apps/streamer/src/config.js";
import { createControlServer } from "../../../apps/streamer/src/control.js";
import { createBots } from "../../../apps/tournament-worker/src/testing/fixtures.js";
import { DEFAULT_RULESET_ID } from "../../../apps/api/src/db/seeds/dev.js";
import { StreamSupervisor } from "../../../apps/streamer/src/supervisor.js";

const VIDEO = join(dirname(fileURLToPath(import.meta.url)), "../fixtures/grabacion.mp4");

/** Cinco vídeos de días distintos: el 3 está cortado y el 5 «se está grabando». */
function seed(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const names = [1, 2, 3, 4, 5].map((day) => {
    const name = `broadcast-2026-10-0${day}T10-00-00-000Z.mp4`;
    copyFileSync(VIDEO, join(dir, name));
    if (day === 3) truncateSync(join(dir, name), 9000);
    const at = new Date(`2026-10-0${day}T10:00:04Z`);
    utimesSync(join(dir, name), at, at);
    return name;
  });
  return names[4];
}

/** La sesión que grabó el vídeo del día 1: un torneo y su batalla. De los demás no hay sesión: «No se sabe». */
async function seedSession(db: Knex): Promise<void> {
  const [red, blue] = await createBots(db, 2, "grabado");
  const ruleset_id = DEFAULT_RULESET_ID;
  const [{ id: tournament_id }] = await db("tournaments")
    .insert({ name: "Copa Grabada", format: "league", mode: "deathmatch", ruleset_id })
    .returning("id");
  const [{ id: battle_id }] = await db("battles")
    .insert({
      status: "finished",
      mode: "deathmatch",
      ruleset_id,
      map_id: "mvp-arena-01",
      map_version: 1,
      tournament_id,
      started_at: "2026-10-01T10:00:00Z",
      finished_at: "2026-10-01T10:00:03Z",
    })
    .returning("id");
  await db("participants").insert([
    { battle_id, bot_id: red.botId, version: 1, team: "red" },
    { battle_id, bot_id: blue.botId, version: 1, team: "blue" },
  ]);
  await db("streaming_sessions").insert({
    state: "stopped",
    mode: "record",
    target_kind: "tournament",
    target_id: tournament_id,
    config: "{}",
    started_at: "2026-10-01T09:59:59Z",
    stopped_at: "2026-10-01T10:00:05Z",
  });
}

export async function startRecordingsEnv(db: Knex, dir: string, flag: string): Promise<StreamerClient> {
  const live = seed(dir);
  const secrets = new SecretRegistry();
  const logger = createLogger(secrets, () => undefined);
  const config = { ...DEFAULT_CONFIG, recordDir: dir };
  const supervisor = new StreamSupervisor({
    config,
    logger,
    secrets,
    spawner: () => {
      throw new Error("el entorno de pruebas no emite");
    },
  });
  Object.defineProperty(supervisor, "recordingsInProgress", { get: () => new Set([live]) });
  const server = createControlServer({
    supervisor,
    config,
    logger,
    capabilities: { nvenc: false },
    controlSecret: null,
    readPrivateKey: () => null,
    readLegacyKey: () => null,
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  server.unref();
  const client = new HttpStreamerClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, undefined);
  const off = new HttpStreamerClient(null, undefined);
  // Con el streamer, no antes: la fase 1 cuenta batallas y torneos.
  let seeded: Promise<void> | undefined;
  return {
    get configured() {
      return existsSync(flag);
    },
    call: async (method, path, body) => {
      if (!existsSync(flag)) return off.call(method, path, body);
      await (seeded ??= seedSession(db));
      return client.call(method, path, body);
    },
  };
}
