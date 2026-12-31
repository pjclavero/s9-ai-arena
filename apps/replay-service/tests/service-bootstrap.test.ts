/**
 * B7 · Arranque REAL del replay-service sobre un volumen recién creado.
 *
 * Esto no prueba cadenas ni configuración: lanza el ENTRYPOINT DE VERDAD del
 * servicio (`apps/replay-service/src/main.ts`, el mismo que fija SERVICE_ENTRY
 * en el Compose) como proceso aparte, apuntando a un directorio de datos vacío
 * — el equivalente a un despliegue desde cero — y comprueba por HTTP que un
 * replay real del motor:
 *   1. entra por POST /replays/:id,
 *   2. QUEDA ESCRITO EN DISCO en ese directorio,
 *   3. se vuelve a leer por GET /replays/:id byte a byte.
 *
 * Y el caso que estuvo diez días roto en producción: con el directorio de datos NO
 * escribible, el servicio debe NEGARSE A ARRANCAR (exit 1 + diagnóstico), en
 * vez de quedarse "healthy" tragándose cada ingesta con EACCES.
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadRuleset } from "../../../packages/game-rules/index.js";
import { initPhysics } from "../../arena-engine/src/sim/physics.js";
import { record, type Replay } from "../../arena-engine/src/replay.js";
import { emptyArena, gunnerLoadout, scoutLoadout } from "../../arena-engine/src/fixtures.js";
import { HunterBot } from "../../arena-engine/src/stubs.js";
import { killTree } from "../../../packages/test-process/index.js";
import { freePort, startOrExit } from "../../../packages/test-process/start-service.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = join(__dirname, "..", "..", "..");
// tsx es el mismo cargador que usa la imagen (`node --import tsx "$SERVICE_ENTRY"`). Se
// localiza con la resolución de módulos de Node en vez de con una ruta fija a
// `node_modules/` del repo: en un worktree el árbol de dependencias real está
// en un ancestro, y `node_modules/.bin/tsx` puede no existir aunque el paquete
// sí. Si no está, el test falla (no se omite).
const TSX = (() => {
  try {
    return join(dirname(createRequire(import.meta.url).resolve("tsx/package.json")), "dist", "cli.mjs");
  } catch {
    return undefined;
  }
})();
const MAIN = join(REPO, "apps", "replay-service", "src", "main.ts");

let replay: Replay;
let jsonl: string;
const vivos: ChildProcessWithoutNullStreams[] = [];

beforeAll(async () => {
  expect(process.getuid?.(), "esta suite debe correr SIN privilegios de root").not.toBe(0);
  expect(TSX, "no se encuentra el cargador tsx: ¿npm ci?").toBeDefined();
  expect(existsSync(TSX as string), `no existe ${TSX}`).toBe(true);
  await initPhysics();
  replay = await record(
    {
      battleId: "bat_b7_bootstrap",
      seed: "b7_bootstrap",
      ruleset: loadRuleset("dm_practice@1", { timeLimitTicks: 120 }),
      map: emptyArena(),
      participants: [
        { id: "v_red", botId: "bot_red", team: "red", spec: gunnerLoadout() },
        { id: "v_blue", botId: "bot_blue", team: "blue", spec: scoutLoadout() },
      ],
    },
    (b) => {
      b.attachBot("v_red", new HunterBot("bot_red"));
      b.attachBot("v_blue", new HunterBot("bot_blue"));
    },
  );
  // Cuerpo cualquiera para las rutas retiradas (ya no existe formato de ingesta).
  jsonl = JSON.stringify(replay);
});

// EQ1 · se mata el ÁRBOL (envoltorio tsx + servicio + sus hijos), no sólo el envoltorio.
afterEach(async () => {
  await Promise.all(vivos.splice(0).map((p) => killTree(p)));
});

interface Arranque {
  proc: ChildProcessWithoutNullStreams;
  salida: string;
  /** Código de salida si el proceso ya terminó; null si sigue vivo. */
  code: number | null;
  port: number;
  /** Intentos de arranque (>1 sólo si un puerto elegido estaba ocupado: EADDRINUSE). */
  intentos: number;
}

/**
 * Lanza el servicio real y espera a que (a) diga que escucha EN SU PUERTO, o (b) muera.
 * No hay terceros caminos: eso es justamente lo que se está probando (un cuelgue de 30 s rechaza).
 *
 * Flaky de CI (72a40ce4, «el servicio murió al arrancar: … listen EADDRINUSE … :::44131»): el
 * puerto salía de un sondeo `listen(0)` que se CERRABA antes de que el hijo lo abriera; en ese
 * hueco otro proceso del job `unit` se quedaba con él. Ahora el puerto lo da el SO y sólo una
 * muerte por `listen EADDRINUSE` se relanza, con tope (packages/test-process/start-service.ts).
 * `fixedPort` fija el puerto y NO relanza (el caso «puerto ocupado» lo exige).
 */
async function arrancar(
  replaysDir: string,
  ingestSecret: string | undefined = INGEST_SECRET,
  o: { fixedPort?: number; pickPort?: () => Promise<number> } = {},
): Promise<Arranque> {
  const r = await startOrExit(
    (port) => ({
      REPLAYS_DIR: replaysDir,
      PORT: String(port),
      // B8 · la ingesta es una ruta autenticada. Se pasa el secreto por entorno,
      // que es EXACTAMENTE como lo recibe el contenedor real (docker-compose:
      // REPLAY_INGEST_SECRET_FILE / REPLAY_INGEST_SECRET).
      ...(ingestSecret === undefined ? {} : { REPLAY_INGEST_SECRET: ingestSecret }),
    }),
    {
      command: process.execPath,
      args: [TSX as string, MAIN],
      cwd: REPO,
      inheritEnv: true,
      untilLog: (port) => new RegExp(`escuchando en :${port}\\b`),
      timeoutMs: 30_000,
      ...(o.fixedPort !== undefined
        ? { pickPort: async () => o.fixedPort as number, maxAttempts: 1 }
        : o.pickPort
          ? { pickPort: o.pickPort }
          : {}),
    },
  );
  const proc = r.p.child as ChildProcessWithoutNullStreams;
  vivos.push(proc);
  return { proc, salida: r.p.output(), code: r.code, port: r.port, intentos: r.attempts };
}

/** B8 · secreto de ingesta con el que se arranca el servicio real en estos tests. */
const INGEST_SECRET = "secreto-ingesta-bootstrap";

describe("B7 · despliegue desde cero: el replay se escribe y se lee de verdad", () => {
  it(
    "sobre un directorio de datos VACÍO, el servicio arranca, lo crea y no expone rutas del formato anterior",
    { timeout: 120_000 },
    async () => {
      // "Desde cero": el directorio ni siquiera existe todavía, como un volumen
      // recién creado por `docker volume create`.
      const dir = join(mkdtempSync(join(tmpdir(), "b7-boot-")), "replays");
      expect(existsSync(dir)).toBe(false);

      const s = await arrancar(dir);
      expect(s.code, `el servicio murió al arrancar:\n${s.salida}`).toBeNull();
      expect(existsSync(dir), "el servicio debe crear su directorio de datos").toBe(true);

      // V1 REPLAYS PR-4 · el servicio de producción ya NO ingiere ni sirve replays (los publica el
      // worker en S9R/1 y los lee la API; ver v1-replay-pr3-wiring W4 y los tests de la API). Las
      // rutas del formato anterior no existen en el proceso real, ni con el secreto correcto, y
      // el directorio de datos no se toca.
      const base = `http://127.0.0.1:${s.port}`;
      const health = await fetch(`${base}/healthz`);
      expect(health.status).toBe(200);
      // R361 · R361_HEALTHZ_SIN_DIR: el proceso real no publica su directorio de datos (ruta interna del volumen).
      const healthBody = await health.text();
      expect(JSON.parse(healthBody)).not.toHaveProperty("dir");
      expect(healthBody).not.toContain(dir);
      const post = await fetch(`${base}/replays/${replay.header.battleId}`, {
        method: "POST",
        headers: { "Content-Type": "application/x-ndjson", "x-replay-ingest-auth": INGEST_SECRET },
        body: jsonl,
      });
      expect(post.status).toBe(404);
      for (const path of [
        "/replays",
        `/replays/${replay.header.battleId}`,
        `/replays/${replay.header.battleId}/index`,
      ]) {
        expect((await fetch(`${base}${path}`)).status, path).toBe(404);
      }
      expect(readdirSync(dir)).toEqual([]);
    },
  );

  it(
    "con el directorio de datos NO escribible (el caso real) el servicio se niega a arrancar",
    { timeout: 120_000 },
    async () => {
      const base = mkdtempSync(join(tmpdir(), "b7-boot-ro-"));
      const dir = join(base, "replays");
      mkdirSync(dir);
      chmodSync(dir, 0o555);

      const s = await arrancar(dir);

      // Muere, y muere con código de error: en Docker eso es un contenedor en
      // bucle de reinicio, VISIBLE. Antes de B7 arrancaba y se quedaba "healthy".
      expect(s.code, `el servicio NO debía arrancar sobre un volumen no escribible:\n${s.salida}`).toBe(1);
      expect(s.salida).not.toMatch(/escuchando/);

      // Y el diagnóstico es accionable, no un stack trace.
      const linea = s.salida
        .split("\n")
        .map((l) => l.trim())
        .find((l) => l.startsWith("{") && l.includes('"level":"error"'));
      expect(linea, `sin línea de diagnóstico en:\n${s.salida}`).toBeDefined();
      const log = JSON.parse(linea as string);
      expect(log.service).toBe("replay-service");
      expect(log.dir).toBe(dir);
      expect(String(log.reason)).toMatch(/EACCES|permission denied/i);
      expect(String(log.remedy)).toMatch(/ARENA_DATA_DIRS/);

      // Nada escrito, y el puerto no quedó escuchando.
      expect(readdirSync(dir)).toEqual([]);
      await expect(fetch(`http://127.0.0.1:${s.port}/healthz`)).rejects.toThrow();
    },
  );
});

/**
 * B8 · Fail-closed comprobado sobre el PROCESO REAL, no sobre la app en memoria.
 *
 * (Histórico B8: `ingest-auth.test.ts` probaba la app en memoria; retirado en V1 REPLAYS PR-4b con la ingesta.) Esto es un
 * escalón más arriba y más cerca del contenedor: arranca `src/main.ts` como
 * proceso (el mismo `SERVICE_ENTRY` que fija el Compose), sin
 * `REPLAY_INGEST_SECRET` en el entorno — el despiste realista del operador — y
 * comprueba por HTTP de verdad que:
 *   - el servicio SÍ arranca y responde `/healthz`, y
 *   - no expone NINGUNA ruta de escritura de replays (V1 REPLAYS PR-4b: 404 con o sin credencial)
 *     y NO escribe nada en el disco.
 *
 * Cubre el proceso real (`main.ts`), que ya no monta rutas de replay ni lee ningún secreto de
 * ingesta (`resolveIngestSecretFromEnv` y `createReplayServer` se retiraron en PR-4b).
 */
describe("B8 · el servicio REAL sin secreto configurado: lee pero no deja escribir", () => {
  it("arranca y no expone ninguna ruta de escritura (404) sin escribir nada", { timeout: 120_000 }, async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "b8-boot-")), "replays");
    const s = await arrancar(dir, undefined);
    expect(s.code, `el servicio no debe morir por no tener secreto:\n${s.salida}`).toBeNull();

    const base = `http://127.0.0.1:${s.port}`;

    // (1) El servicio vive (healthz) sin la credencial.
    const healthz = await fetch(`${base}/healthz`);
    expect(healthz.status).toBe(200);

    // (2) V1 REPLAYS PR-4 · no hay NINGUNA ruta de escritura (ingesta ni barrido), con o sin
    // credencial: fail-closed por construcción (404), nunca un modo abierto.
    for (const cred of [undefined, "", "lo-que-sea"]) {
      const post = await fetch(`${base}/replays/${replay.header.battleId}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-ndjson",
          ...(cred === undefined ? {} : { "x-replay-ingest-auth": cred }),
        },
        body: jsonl,
      });
      expect(post.status, `credencial ${JSON.stringify(cred)}`).toBe(404);
    }
    const sweep = await fetch(`${base}/retention/sweep`, { method: "POST" });
    expect(sweep.status).toBe(404);

    // (4) EFECTO observable: el directorio de datos sigue VACÍO.
    expect(readdirSync(dir)).toEqual([]);
  });
});

/**
 * V1 REPLAYS PR-4 · revisión #340 · Express 5 entrega el error de `listen` al callback: con el
 * puerto ocupado, el servicio NO puede anunciar «escuchando» y salir con 0 (en Docker sería un
 * contenedor «sano» que no sirve nada). Debe morir con 1 y un diagnóstico.
 */
describe("puerto ocupado: el servicio falla con 1 y lo dice (nunca «escuchando» y exit 0)", () => {
  it("EADDRINUSE ⇒ exit 1, sin línea de escucha", { timeout: 120_000 }, async () => {
    const busy = createServer();
    await new Promise<void>((r) => busy.listen(0, "0.0.0.0", () => r()));
    const port = (busy.address() as { port: number }).port;
    try {
      const dir = join(mkdtempSync(join(tmpdir(), "b9-port-")), "replays");
      const s = await arrancar(dir, undefined, { fixedPort: port });
      expect(s.code, s.salida).toBe(1);
      expect(s.salida).not.toMatch(/escuchando/);
      expect(s.salida).toMatch(/no se pudo escuchar/);
    } finally {
      await new Promise((r) => busy.close(r));
    }
  });

  // Calibración del flaky de 72a40ce4 (reproducción determinista: el primer puerto elegido ya
  // está ocupado, como cuando otro proceso se queda con el puerto del sondeo). Con el `arrancar`
  // anterior (sondeo cerrado + un solo intento) esto es «el servicio murió al arrancar» SIEMPRE.
  it(
    "PUERTO: si el puerto elegido ya lo ocupa otro (EADDRINUSE), relanza y el servicio REAL arranca en otro",
    { timeout: 120_000 },
    async () => {
      const busy = createServer();
      await new Promise<void>((r) => busy.listen(0, "0.0.0.0", () => r()));
      const ocupado = (busy.address() as { port: number }).port;
      let n = 0;
      try {
        const dir = join(mkdtempSync(join(tmpdir(), "b9-retry-")), "replays");
        const s = await arrancar(dir, undefined, {
          pickPort: () => (n++ === 0 ? Promise.resolve(ocupado) : freePort()),
        });
        expect(s.code, s.salida).toBeNull();
        expect(s.intentos).toBe(2);
        expect(s.port).not.toBe(ocupado);
        expect((await fetch(`http://127.0.0.1:${s.port}/healthz`)).status).toBe(200);
      } finally {
        await new Promise((r) => busy.close(r));
      }
    },
  );
});
