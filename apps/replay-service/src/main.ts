/**
 * E8 · T8.3 — entrypoint de servicio del replay-service.
 *
 * V1 REPLAYS PR-4 · el servicio ya NO sirve ni ingiere replays: el worker publica S9R/1
 * directamente en el volumen y la API los lee por fragmentos (TD-004: /api/v1/replays). Las
 * rutas antiguas (`/replays*`, `/retention/sweep`) leían y escribían el formato JSONL anterior
 * (corte D-OP-30); su código (server.ts, store.ts, segment.ts, auth.ts) se RETIRÓ en PR-4b.
 * Quedan `/healthz` y `/version`, y el preflight del volumen.
 * V1 REPLAYS PR-6 · aquí vive el JANITOR (janitor.ts): limpieza de parciales, retención, papelera y
 * reconciliación, gobernado por `replays.janitor.*`/`replays.retention.*` de `system_settings`. Nace APAGADO
 * (`replays.janitor.enabled = false`): así sólo limpia parciales e incompletos.
 */
import { healthzBody } from "./health.js";
import express from "express";
import { requireWritableDataDir } from "./data-dir.js";
import { mountVersionEndpoint } from "../../../packages/build-info/index.js";
import { createDb } from "../../api/src/db/connection.js";
import { requireDatabaseAccess } from "../../api/src/db/service-roles.js";
import { ReplayJanitor } from "./janitor.js";
import { renderJanitorMetrics } from "./janitor-metrics.js";

const dir = process.env.REPLAYS_DIR ?? "/data/replays";
const port = Number(process.env.PORT ?? 8083);

// B7 · Preflight ANTES de escuchar: si el volumen de replays no es escribible
// (el caso real de producción: `arena_replays` root:root y el proceso como `node`),
// el servicio se niega a arrancar en vez de seguir como si nada.
requireWritableDataDir("replay-service", dir);

// PR-6 · janitor. Sin BD configurada el servicio sigue sirviendo /healthz, pero lo dice (no se finge un janitor).
let janitor: ReplayJanitor | null = null;
try {
  const db = createDb();
  // TD-033 (capa 2) · sin su rol de PostgreSQL o sin sus permisos lo dice y termina; una BD caída no lo dispara.
  await requireDatabaseAccess(db, "s9_replay", "replay-service");
  janitor = new ReplayJanitor({ db, dir });
} catch (e) {
  console.error(
    JSON.stringify({
      level: "error",
      service: "replay-service",
      msg: "janitor desactivado: sin conexión a PostgreSQL configurada",
      reason: (e as Error).message,
    }),
  );
}

const app = express();
// R361 · sin `dir` (ruta interna del volumen): ver health.ts.
app.get("/healthz", (_req, res) => res.json(healthzBody(janitor !== null)));
// V1 REPLAYS PR-8 (PR6-04) · métricas del janitor para Prometheus (job `replay-service`, red interna; sin puerto
// publicado). Sin rutas ni secretos: sólo contadores y el resumen de la última pasada.
app.get("/metrics", (_req, res) => {
  res.setHeader("Content-Type", "text/plain; version=0.0.4");
  res.send(renderJanitorMetrics(janitor));
});
// ADR-016 · identidad de build embebida en la imagen, observable en ejecución.
mountVersionEndpoint(app, "replay-service");

// Express 5 pasa a este callback también el ERROR de `listen` (p. ej. EADDRINUSE): sin
// comprobarlo, el proceso anunciaría «escuchando» y saldría con 0 sin servir nada.
app.listen(port, (err?: Error) => {
  if (err) {
    console.error(
      JSON.stringify({
        level: "error",
        service: "replay-service",
        msg: "no se pudo escuchar",
        port,
        reason: err.message,
      }),
    );
    process.exit(1);
  }
  console.log(
    JSON.stringify({
      level: "info",
      service: "replay-service",
      msg: `replay-service escuchando en :${port} (sin rutas de replay: las sirve la API)`,
      dir,
    }),
  );
  janitor
    ?.start()
    .catch((e: Error) =>
      console.error(
        JSON.stringify({ level: "error", service: "replay-service", msg: "janitor: no arrancó", reason: e.message }),
      ),
    );
});
