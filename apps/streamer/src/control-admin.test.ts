/**
 * EQ5b · API interna de control para Administración → Streaming:
 *  - secreto compartido `x-streamer-auth` (sin él: 401; /metrics y /healthz abiertos);
 *  - orden de arranque validada (SSRF de /broadcast, rangos, NVENC no confirmado,
 *    credencial sólo sellada) e idempotente por sessionId; sin `replace` ⇒ 409;
 *  - credencial sellada abierta en memoria (y nunca en /status ni en logs);
 *  - retención: sólo MP4 de ffmpeg, regulares, viejos, nunca el que se graba.
 */
import { generateKeyPairSync } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { createLogger, DEFAULT_CONFIG, SecretRegistry, type StreamerConfig } from "./config.js";
import { createControlServer } from "./control.js";
import { StreamSupervisor, type SpawnedProcess, type Spawner } from "./supervisor.js";
import { applyRetention, deleteRecordings, listRecordings } from "./recordings.js";
import { sealSecret } from "../../../packages/stream-secrets/index.js";

const { publicKey: PUB, privateKey: PRIV } = generateKeyPairSync("rsa", {
  modulusLength: 3072,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const KEY = "clave-sellada-EQ5b-0001";
const SECRET = "secreto-de-control";
// El MISMO sobre en cada orden, como hace la API (lo lee de la BD; OAEP es aleatorio).
// EQ5c · atado a su destino (plataforma + ingesta), como lo sella la API.
const BIND = { platform: "custom", ingest: "rtmps://ingest.example/live2" };
const SEALED = sealSecret(KEY, PUB, BIND);

class FakeProcess extends EventEmitter implements SpawnedProcess {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  media = new PassThrough();
  stdio = [null, this.stdout, this.stderr, this.media];
  constructor(
    public cmd: string,
    public args: string[],
  ) {
    super();
  }
  kill() {
    return true;
  }
}

async function withServer(
  fn: (base: string, h: { sup: StreamSupervisor; lines: string[]; spawned: FakeProcess[] }) => Promise<void>,
  over: { nvenc?: boolean | null; recordDir?: string; now?: () => number } = {},
) {
  const spawned: FakeProcess[] = [];
  const spawner: Spawner = (cmd, args) => {
    const p = new FakeProcess(cmd, args);
    spawned.push(p);
    return p;
  };
  const lines: string[] = [];
  const secrets = new SecretRegistry();
  const logger = createLogger(secrets, (l) => lines.push(l));
  const config: StreamerConfig = {
    ...DEFAULT_CONFIG,
    retryDelayMs: 1,
    recordDir: over.recordDir ?? DEFAULT_CONFIG.recordDir,
  };
  const sup = new StreamSupervisor({
    config,
    spawner,
    logger,
    secrets,
    sleep: async () => {},
    dial: () => new PassThrough(),
  });
  const server = createControlServer({
    supervisor: sup,
    config,
    logger,
    capabilities: { nvenc: over.nvenc ?? false },
    controlSecret: SECRET,
    now: over.now,
    readPrivateKey: () => PRIV,
    readLegacyKey: () => null,
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    await fn(`http://127.0.0.1:${port}`, { sup, lines, spawned });
  } finally {
    sup.stop();
    await new Promise((r) => server.close(r));
  }
}
const H = { "x-streamer-auth": SECRET, "content-type": "application/json" };
const post = (base: string, path: string, body: unknown, headers: Record<string, string> = H) =>
  fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
const startBody = (over: Record<string, unknown> = {}) => ({
  sessionId: "s-1",
  broadcastUrl: "http://web:3000/broadcast?battle=b1&event=Copa",
  mode: "rtmps",
  encoder: "x264",
  preset: "1080p",
  fps: 30,
  videoBitrateKbps: 4500,
  ingestUrl: "rtmps://ingest.example/live2",
  platform: "custom",
  credential: SEALED,
  ...over,
});

describe("EQ5b · autenticación de la API interna", () => {
  it("sin x-streamer-auth: 401 en control y estado; /metrics y /healthz abiertos", async () => {
    await withServer(async (base) => {
      expect((await fetch(`${base}/status`)).status).toBe(401);
      expect((await fetch(`${base}/status`, { headers: { "x-streamer-auth": "otro-secreto-xx" } })).status).toBe(401);
      expect((await post(base, "/control/start", startBody(), { "content-type": "application/json" })).status).toBe(
        401,
      );
      expect((await post(base, "/control/stop", {}, {})).status).toBe(401);
      expect((await fetch(`${base}/recordings`)).status).toBe(401);
      expect((await fetch(`${base}/metrics`)).status).toBe(200);
      expect((await fetch(`${base}/healthz`)).status).toBe(200);
      expect((await fetch(`${base}/status`, { headers: H })).status).toBe(200);
    });
  });
});

describe("W-12 · control de tasa por emisión", () => {
  it("LOTEB_W12_STREAMER: la orden decide el modo de ESA emisión; sin él, el del despliegue; otro valor, 400", async () => {
    const status = async (base: string) =>
      (await (await fetch(`${base}/status`, { headers: H })).json()) as Record<string, unknown>;
    await withServer(async (base) => {
      expect((await status(base)).defaultRateControl).toBe("cbr");
      expect((await post(base, "/control/start", startBody({ rateControl: "turbo" }))).status).toBe(400);
      expect((await post(base, "/control/start", startBody({ rateControl: "capped" }))).status).toBe(200);
      expect(await status(base)).toMatchObject({ rateControl: "capped", defaultRateControl: "cbr" });
      // La misma sesión con otro modo NO es la misma emisión: exige `replace`.
      expect((await post(base, "/control/start", startBody({ rateControl: "cbr" }))).status).toBe(409);
      expect((await post(base, "/control/start", startBody({ replace: true }))).status).toBe(200);
      expect(await status(base)).toMatchObject({ rateControl: "cbr" });
    });
  });
});

describe("EQ5b · orden de arranque", () => {
  it("validaciones: SSRF de /broadcast, rangos, NVENC no confirmado, credencial en claro, campos extra", async () => {
    await withServer(async (base) => {
      const bad = async (over: Record<string, unknown>) => (await post(base, "/control/start", startBody(over))).status;
      expect(await bad({ broadcastUrl: "http://evil.example/broadcast" })).toBe(400);
      expect(await bad({ broadcastUrl: "http://web:3000/admin" })).toBe(400);
      expect(await bad({ broadcastUrl: "file:///etc/passwd" })).toBe(400);
      expect(await bad({ fps: 25 })).toBe(400);
      expect(await bad({ videoBitrateKbps: 50000 })).toBe(400);
      expect(await bad({ preset: "4k" })).toBe(400);
      expect(await bad({ encoder: "nvenc" })).toBe(400);
      expect(await bad({ ingestUrl: "rtmp://ingest.example/live2" })).toBe(400);
      expect(await bad({ credential: KEY })).toBe(400); // la clave en claro no se admite
      expect(await bad({ streamKey: KEY })).toBe(400);
      expect(await bad({ credential: { ...sealSecret(KEY, PUB, BIND), kid: "0000000000000000" } })).toBe(409);
    });
  });

  it("arranca con la clave SELLADA, idempotente por sessionId, 409 sin replace; nada de la clave fuera", async () => {
    await withServer(async (base, { sup, lines, spawned }) => {
      const r = await post(base, "/control/start", startBody());
      expect(r.status).toBe(200);
      expect(sup.state).toBe("streaming");
      const ff = spawned.find((p) => p.cmd === "ffmpeg")!;
      expect(ff.args.join(" ")).not.toContain(KEY);
      expect(ff.args.slice(-3)).toEqual(["-f", "flv", "pipe:3"]);
      const n = spawned.length;
      const again = await post(base, "/control/start", startBody());
      expect(again.status).toBe(200);
      expect((await again.json()).alreadyActive).toBe(true);
      expect(spawned.length).toBe(n);
      expect((await post(base, "/control/start", startBody({ sessionId: "s-2" }))).status).toBe(409);
      const rep = await post(
        base,
        "/control/start",
        startBody({ sessionId: "s-2", replace: true, videoBitrateKbps: 3000 }),
      );
      expect(rep.status).toBe(200);
      expect(
        spawned
          .filter((p) => p.cmd === "ffmpeg")
          .at(-1)!
          .args.join(" "),
      ).toContain("-b:v 3000k");
      const status = await (await fetch(`${base}/status`, { headers: H })).text();
      expect(status).not.toContain(KEY);
      expect(JSON.parse(status).target).toBe("rtmps://ingest.example:443/live2/***");
      expect(lines.join("\n")).not.toContain(KEY);
      const stop = await post(base, "/control/stop", {});
      expect((await stop.json()).wasActive).toBe(true);
      expect((await (await post(base, "/control/stop", {})).json()).wasActive).toBe(false);
    });
  });

  it("sin credencial ni clave heredada: 409 (no emite sin clave)", async () => {
    await withServer(async (base, { sup }) => {
      const r = await post(base, "/control/start", startBody({ credential: null }));
      expect(r.status).toBe(409);
      expect(sup.state).toBe("idle");
    });
  });
});

describe("EQ5b · grabaciones y retención", () => {
  function dir() {
    const d = mkdtempSync(join(tmpdir(), "eq5b-rec-"));
    const v = join(d, "video");
    mkdirSync(v);
    const old = new Date("2026-09-01T00:00:00Z");
    const mk = (name: string, size: number, t = old) => {
      writeFileSync(join(v, name), Buffer.alloc(size));
      utimesSync(join(v, name), t, t);
    };
    mk("broadcast-2026-09-01T00-00-00-000Z.mp4", 100);
    mk("broadcast-2026-09-02T00-00-00-000Z.mp4", 200);
    mk("broadcast-2026-11-02T10-00-00-000Z.mp4", 300, new Date());
    mk("broadcast-2026-11-02T11-00-00-000Z.mp4", 400, old); // «en curso» (aunque sea viejo)
    mk("notas.txt", 10);
    mk("broadcast-falso.mp4", 10);
    writeFileSync(join(d, "viejo.replay"), "x");
    utimesSync(join(d, "viejo.replay"), old, old);
    symlinkSync(join(d, "viejo.replay"), join(v, "broadcast-2026-09-03T00-00-00-000Z.mp4"));
    return { d, v, current: join(v, "broadcast-2026-11-02T11-00-00-000Z.mp4") };
  }

  it("por edad: sólo MP4 de ffmpeg, regulares y viejos; nunca el que se graba, enlaces, otros ni replays", async () => {
    const { d, v, current } = dir();
    const dry = await applyRetention(v, { maxAgeDays: 7, maxTotalBytes: null }, current, { dryRun: true });
    expect(dry.deleted.map((x) => x.name)).toEqual([
      "broadcast-2026-09-01T00-00-00-000Z.mp4",
      "broadcast-2026-09-02T00-00-00-000Z.mp4",
    ]);
    expect(readdirSync(v)).toHaveLength(7); // simular no borra
    const r = await applyRetention(v, { maxAgeDays: 7, maxTotalBytes: null }, current);
    expect(r.deleted.map((x) => x.reason)).toEqual(["age", "age"]);
    expect(readdirSync(v).sort()).toEqual([
      "broadcast-2026-09-03T00-00-00-000Z.mp4",
      "broadcast-2026-11-02T10-00-00-000Z.mp4",
      "broadcast-2026-11-02T11-00-00-000Z.mp4",
      "broadcast-falso.mp4",
      "notas.txt",
    ]);
    expect(readdirSync(d)).toContain("viejo.replay");
  });

  it("por tamaño: borra los más viejos hasta bajar del límite (el en curso cuenta, no se borra)", async () => {
    const { v, current } = dir();
    const r = await applyRetention(v, { maxAgeDays: null, maxTotalBytes: 1024 * 1024 }, current);
    expect(r.deleted).toEqual([]); // 1000 B < 1 MiB
    const view = listRecordings(v, current);
    expect(view.count).toBe(4);
    expect(view.files.find((f) => f.inProgress)?.name).toBe("broadcast-2026-11-02T11-00-00-000Z.mp4");
    expect(view.totalBytes).toBe(1000);
  });

  it("vía API interna: política validada y resultado para auditar", async () => {
    const { v, current } = dir();
    await withServer(
      async (base) => {
        expect((await post(base, "/recordings/retention", { policy: { maxAgeDays: 0 } })).status).toBe(400);
        expect((await post(base, "/recordings/retention", { policy: {} })).status).toBe(400);
        const r = await (await post(base, "/recordings/retention", { policy: { maxAgeDays: 7 } })).json();
        // Sin grabación en curso en este supervisor: el «en curso» de dir() también es viejo y se borra.
        expect(r.deleted.map((x: { name: string }) => x.name)).toContain("broadcast-2026-09-01T00-00-00-000Z.mp4");
        const list = await (await fetch(`${base}/recordings`, { headers: H })).json();
        expect(list.dir).toBe("arena_replays/video");
        expect(current).toBeTruthy();
      },
      { recordDir: v },
    );
  });
});

describe("MB-045 · protegidas, en curso y borrado a mano", () => {
  const A = "broadcast-2026-09-01T00-00-00-000Z.mp4";
  const B = "broadcast-2026-09-02T00-00-00-000Z.mp4";
  const C = "broadcast-2026-09-03T00-00-00-000Z.mp4";
  const old = new Date("2026-09-01T00:00:00Z");
  function folder(size = 100) {
    const v = mkdtempSync(join(tmpdir(), "mb045-"));
    for (const n of [A, B, C]) {
      writeFileSync(join(v, n), Buffer.alloc(size));
      utimesSync(join(v, n), old, old);
    }
    return v;
  }
  const age = { maxAgeDays: 7, maxTotalBytes: null };

  it("[REC_PROTEGIDAS] la limpieza no borra las protegidas y dice lo mismo al simular", async () => {
    const v = folder();
    const opts = { protectedNames: new Set([B]) };
    const dry = await applyRetention(v, age, null, { ...opts, dryRun: true });
    expect(readdirSync(v)).toHaveLength(3);
    const real = await applyRetention(v, age, null, opts);
    expect(real.deleted).toEqual(dry.deleted);
    expect(real.deleted.map((d) => d.name)).toEqual([A, C]);
    expect(real).toMatchObject({ protectedKept: 1, keptCount: 1, keptBytes: 100 });
    expect(readdirSync(v)).toEqual([B]);
  });

  it("[REC_PROTEGIDAS_TAMANO] por tamaño, la protegida cuenta para el total pero se borra otra", async () => {
    const v = folder(600 * 1024);
    const r = await applyRetention(v, { maxAgeDays: null, maxTotalBytes: 1024 * 1024 }, null, {
      protectedNames: new Set([A]),
    });
    expect(r.deleted.map((d) => d.name)).toEqual([B, C]);
    expect(readdirSync(v)).toEqual([A]);
  });

  it("[REC_BORRAR] borra sólo lo elegido; en curso, enlaces y nombres ajenos se saltan con su motivo", async () => {
    const v = folder();
    const link = "broadcast-2026-09-04T00-00-00-000Z.mp4";
    symlinkSync(join(v, A), join(v, link));
    writeFileSync(join(v, "notas.txt"), "x");
    const missing = "broadcast-2026-09-05T00-00-00-000Z.mp4";
    const r = await deleteRecordings(v, [A, B, link, missing, "notas.txt", "../fuera.mp4"], () => new Set([B]));
    expect(r.deleted.map((d) => d.name)).toEqual([A]);
    expect(r.skipped).toEqual([
      { name: B, reason: "in_progress" },
      { name: link, reason: "invalid_name" },
      { name: missing, reason: "not_found" },
      { name: "notas.txt", reason: "invalid_name" },
      { name: "../fuera.mp4", reason: "invalid_name" },
    ]);
    expect(readdirSync(v).sort()).toEqual([B, C, link, "notas.txt"]);
  });

  it("[REC_PLAZO] si el plazo vence a mitad del lote, lo que queda no se borra y se dice", async () => {
    for (const how of ["a mano", "limpieza"]) {
      const v = folder();
      let n = 0;
      const opts = {
        unlink: (p: string) => {
          rmSync(p);
          n++;
        },
        expired: () => n >= 1,
      };
      if (how === "a mano") {
        const r = await deleteRecordings(v, [A, B, C], () => null, opts);
        expect(r.deleted.map((d) => d.name)).toEqual([A]);
        expect(r.skipped).toEqual([B, C].map((name) => ({ name, reason: "expired" })));
      } else {
        const r = await applyRetention(v, age, null, opts);
        expect(r.deleted.map((d) => d.name)).toEqual([A]);
        expect(r).toMatchObject({ pending: 2, keptCount: 2, errors: [] });
      }
      expect(readdirSync(v), how).toEqual([B, C]);
    }
  });

  it("[REC_PLAZO_HTTP] el servidor de control pasa el plazo de la orden al borrado, no sólo al recibirla", async () => {
    for (const path of ["/recordings/delete", "/recordings/retention"]) {
      const v = folder();
      // El reloj avanza en cada consulta: vigente al recibir la orden y antes del primer borrado; luego, vencido.
      let t = 0;
      await withServer(
        async (base) => {
          t = 0;
          const r = await post(base, path, { names: [A, B, C], policy: age, notAfter: 2 });
          expect(r.status).toBe(200);
          expect((await r.json()).deleted.map((d: { name: string }) => d.name)).toEqual([A]);
          expect(readdirSync(v), path).toEqual([B, C]);
        },
        { recordDir: v, now: () => ++t },
      );
    }
  });

  it("[REC_VETO] lo que se protege con el borrado ya en marcha no se borra, aunque el plazo no haya vencido", async () => {
    for (const path of ["/recordings/delete", "/recordings/retention"]) {
      const v = mkdtempSync(join(tmpdir(), "mb045-"));
      const names = Array.from(
        { length: 900 },
        (_, i) => `broadcast-2026-09-01T00-00-00-${String(i).padStart(3, "0")}Z.mp4`,
      );
      for (const n of names) {
        writeFileSync(join(v, n), "x");
        utimesSync(join(v, n), old, old);
      }
      const last = names[899];
      await withServer(
        async (base) => {
          const order = post(base, path, { names, policy: age, notAfter: Date.now() + 60_000 });
          while (readdirSync(v).length === 900) await new Promise((r) => setImmediate(r));
          expect((await post(base, "/recordings/protect", { names: [last] })).status).toBe(200);
          expect(readdirSync(v).length, "el borrado seguía en marcha").toBeGreaterThan(1);
          const r = await (await order).json();
          expect(readdirSync(v), path).toEqual([last]);
          expect(r.deleted).toHaveLength(899);
          if (path.endsWith("delete")) expect(r.skipped).toEqual([{ name: last, reason: "protected" }]);
          else expect(r).toMatchObject({ protectedKept: 1, pending: 0, keptCount: 1 });
          // Terminado el borrado, no queda nada apuntado: manda la lista de la siguiente orden.
          await post(base, path, { names: [last], policy: age });
          expect(readdirSync(v)).toEqual([]);
        },
        { recordDir: v },
      );
    }
  });

  it("[REC_API_INTERNA] protegidas inválidas o un orden caducado: no borra nada", async () => {
    const v = folder();
    await withServer(
      async (base) => {
        const retention = (body: object) => post(base, "/recordings/retention", { policy: age, ...body });
        expect((await retention({ protected: "todas" })).status).toBe(400);
        expect((await retention({ protected: ["../x"] })).status).toBe(400);
        expect((await retention({ notAfter: Date.now() - 1 })).status).toBe(409);
        const names = [A];
        expect((await post(base, "/recordings/delete", { names, notAfter: Date.now() - 1 })).status).toBe(409);
        expect((await post(base, "/recordings/delete", { names: [] })).status).toBe(400);
        expect((await post(base, "/recordings/delete", { names }, {})).status).toBe(401);
        expect(readdirSync(v)).toHaveLength(3);
        const view = await (await fetch(`${base}/recordings`, { headers: H })).json();
        expect(view.features).toEqual(["protected", "delete"]);
        // Una lista larga de protegidas cabe en la orden (con 16 KiB no cabría).
        const many = Array.from(
          { length: 2000 },
          (_, i) => `broadcast-2025-01-01T00-00-00-${String(i % 1000).padStart(3, "0")}Z.mp4`,
        );
        const r = await (await retention({ protected: [...many, C], notAfter: Date.now() + 5000 })).json();
        expect(r.deleted.map((d: { name: string }) => d.name)).toEqual([A, B]);
      },
      { recordDir: v },
    );
  });

  it("[REC_CERRANDOSE] tras parar, el MP4 sigue en curso hasta que ffmpeg termina; y recuerda su sesión", async () => {
    const v = folder();
    await withServer(
      async (base, { sup, spawned }) => {
        const r = await post(base, "/control/start", startBody({ mode: "record", credential: null, ingestUrl: null }));
        expect(r.status).toBe(200);
        const ff = spawned.find((p) => p.cmd === "ffmpeg")!;
        const path = ff.args.find((a) => a.endsWith(".mp4"))!;
        const name = path.split("/").at(-1)!;
        writeFileSync(path, "x");
        sup.stop();
        expect(sup.recordingFile).toBeNull();
        const view = await (await fetch(`${base}/recordings`, { headers: H })).json();
        expect(view.files.find((f: { name: string }) => f.name === name)).toMatchObject({
          inProgress: true,
          sessionId: "s-1",
        });
        const del = async () => (await post(base, "/recordings/delete", { names: [name] })).json();
        expect(await del()).toEqual({ deleted: [], skipped: [{ name, reason: "in_progress" }] });
        ff.emit("exit", 0, null);
        expect((await del()).deleted).toHaveLength(1);
        expect(existsSync(path)).toBe(false);
      },
      { recordDir: v },
    );
  });
});
