/**
 * R8.6/R8.9 · Sistema/ops: estado agregado y matriz RBAC, ambos solo admin y de
 * solo lectura. Se verifica el RBAC (organizer ⇒ 403), la forma de la respuesta y
 * que NUNCA se filtra el valor de un secreto (SMOKE_BOT_DIGEST solo como booleano).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { startTestDb, type TestDbHandle } from "./testing/test-db.js";
import { seedDev, DEV_USERS } from "./db/seeds/dev.js";
import { tokenFor } from "./testing/helpers.js";
import { createApp } from "./app.js";
import { ROLES } from "./db/migrations.js";

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

let h: TestDbHandle;
let app: Express;
let admin: string;
let organizer: string;

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  app = createApp({ db: h.db });
  admin = await tokenFor(h.db, DEV_USERS.admin);
  organizer = await tokenFor(h.db, DEV_USERS.organizer);
});

afterAll(async () => {
  await h.stop();
});

describe("R8 · GET /system/status", () => {
  it("un organizer NO admin recibe 403", async () => {
    const res = await request(app).get("/system/status").set(auth(organizer));
    expect(res.status).toBe(403);
  });

  it("admin recibe estado agregado con conteos y política de runtime", async () => {
    const res = await request(app).get("/system/status").set(auth(admin));
    expect(res.status).toBe(200);
    expect(res.body.databaseOk).toBe(true);
    expect(res.body.env === null || typeof res.body.env === "string").toBe(true);
    expect(typeof res.body.realRunnerEnabled).toBe("boolean");
    expect(typeof res.body.smokeDigestConfigured).toBe("boolean");
    expect(res.body.battlesByStatus).toBeTypeOf("object");
    expect(res.body.buildsByStatus).toBeTypeOf("object");
    expect(typeof res.body.readyBots).toBe("number");
    expect(typeof res.body.publishedMaps).toBe("number");
    // Invariantes de seguridad siempre vigentes.
    expect(res.body.runtimePolicy).toMatchObject({
      privileged: false,
      dockerSocketMounted: false,
      seccompEnforced: true,
      digestRequired: true,
      signatureRequired: true,
    });
  });

  it("NUNCA expone el valor de SMOKE_BOT_DIGEST, solo un booleano", async () => {
    const prev = process.env.SMOKE_BOT_DIGEST;
    process.env.SMOKE_BOT_DIGEST = "sha256:supersecretdigestvalue";
    try {
      const res = await request(app).get("/system/status").set(auth(admin));
      expect(res.status).toBe(200);
      expect(res.body.smokeDigestConfigured).toBe(true);
      expect(JSON.stringify(res.body)).not.toContain("supersecretdigestvalue");
    } finally {
      if (prev === undefined) delete process.env.SMOKE_BOT_DIGEST;
      else process.env.SMOKE_BOT_DIGEST = prev;
    }
  });
});

/** Aplica `vars` (undefined = borrar) durante `fn` y restaura el entorno exactamente. */
async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const prev = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars))
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  }
}

// DIAG-1 · El panel decía «Las batallas no se pueden ejecutar» en producción mientras el
// tournament-worker las jugaba: deducía la capacidad de S9_RUN_REAL_DOCKER_E2E (arnés E2E de
// CI) y leía GIT_COMMIT/COMMIT_SHA, que la imagen no define (define BUILD_COMMIT, ADR-016).
describe("DIAG-1 · GET /system/status refleja la ejecución y el despliegue REALES", () => {
  // Entorno EXACTO del contenedor api de producción el 04-dic (sólo nombres relevantes).
  const PROD_ENV = {
    BUILD_COMMIT: "966ba1b380e3f7e9be3d6097d8ec6a5b5c920747",
    GIT_COMMIT: undefined,
    COMMIT_SHA: undefined,
    NODE_ENV: undefined,
    S9_RUN_REAL_DOCKER_E2E: undefined,
    SMOKE_BOT_DIGEST: undefined,
  };
  const beat = async (agoS: number | null) => {
    await h.db("service_heartbeats").delete();
    if (agoS !== null)
      await h.db("service_heartbeats").insert({
        service: "tournament-worker",
        beat_at: new Date(Date.now() - agoS * 1000),
        started_at: new Date(Date.now() - 3600_000),
        build_commit: "966ba1b",
      });
  };
  afterAll(async () => {
    await h.db("service_heartbeats").delete();
  });

  it("producción real: worker latiendo + sin banderas de CI ⇒ ejecución ok, commit = BUILD_COMMIT, env null", async () => {
    await beat(10);
    const res = await withEnv(PROD_ENV, () => request(app).get("/system/status").set(auth(admin)));
    expect(res.status).toBe(200);
    expect(res.body.battleExecution).toMatchObject({
      executor: "tournament-worker",
      state: "ok",
      workerCommit: "966ba1b",
      heartbeatMaxAgeSeconds: 120,
    });
    expect(typeof res.body.battleExecution.lastHeartbeatAt).toBe("string");
    expect(res.body.commit).toBe("966ba1b380e3f7e9be3d6097d8ec6a5b5c920747");
    expect(res.body.env).toBeNull();
    // Las banderas de CI siguen siendo lo que son (y nada más).
    expect(res.body.realRunnerEnabled).toBe(false);
    expect(res.body.smokeDigestConfigured).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain('"unknown"');
  });

  it("latido más viejo que el umbral (120 s) ⇒ stale", async () => {
    await beat(600);
    const res = await withEnv(PROD_ENV, () => request(app).get("/system/status").set(auth(admin)));
    expect(res.body.battleExecution.state).toBe("stale");
  });

  it("sin ninguna fila de latido ⇒ no_heartbeat (no se inventa ni ok ni fallo)", async () => {
    await beat(null);
    const res = await withEnv(PROD_ENV, () => request(app).get("/system/status").set(auth(admin)));
    expect(res.body.battleExecution).toMatchObject({
      state: "no_heartbeat",
      lastHeartbeatAt: null,
      workerCommit: null,
    });
  });

  it("la bandera del arnés E2E NO cambia la capacidad de ejecución", async () => {
    await beat(null);
    const res = await withEnv({ ...PROD_ENV, S9_RUN_REAL_DOCKER_E2E: "1" }, () =>
      request(app).get("/system/status").set(auth(admin)),
    );
    expect(res.body.realRunnerEnabled).toBe(true);
    expect(res.body.battleExecution.state).toBe("no_heartbeat");
  });

  it("sin BUILD_COMMIT: respaldo GIT_COMMIT; sin nada (o «unknown» embebido) ⇒ null", async () => {
    const a = await withEnv({ ...PROD_ENV, BUILD_COMMIT: undefined, GIT_COMMIT: "abc1234" }, () =>
      request(app).get("/system/status").set(auth(admin)),
    );
    expect(a.body.commit).toBe("abc1234");
    const b = await withEnv({ ...PROD_ENV, BUILD_COMMIT: "unknown" }, () =>
      request(app).get("/system/status").set(auth(admin)),
    );
    expect(b.body.commit).toBeNull();
  });

  it("NODE_ENV declarado se publica tal cual", async () => {
    const res = await withEnv({ ...PROD_ENV, NODE_ENV: "production" }, () =>
      request(app).get("/system/status").set(auth(admin)),
    );
    expect(res.body.env).toBe("production");
  });
});

describe("R8 · GET /system/rbac", () => {
  it("un organizer NO admin recibe 403", async () => {
    const res = await request(app).get("/system/rbac").set(auth(organizer));
    expect(res.status).toBe(403);
  });

  it("admin recibe roles y la matriz endpoint→rol mínimo derivada del contrato", async () => {
    const res = await request(app).get("/system/rbac").set(auth(admin));
    expect(res.status).toBe(200);
    expect(res.body.roles).toHaveLength(ROLES.length);
    expect(res.body.roles[0]).toMatchObject({ name: ROLES[0], rank: 0 });
    const self = res.body.endpoints.find((e: { operationId: string }) => e.operationId === "getSystemStatus");
    expect(self).toMatchObject({ method: "GET", path: "/system/status", minRole: "admin" });
    // No hay datos de usuarios en la respuesta.
    expect(JSON.stringify(res.body)).not.toContain("@dev.arena.local");
  });
});
