/**
 * R8.6/R8.9 · Sistema/operaciones: estado agregado y matriz RBAC, ambos SOLO
 * LECTURA y solo admin (x-min-role del contrato). No dispara acciones, no toca el
 * runner real ni el host de producción, y NUNCA expone secretos: de S9_RUN_REAL_DOCKER_E2E y
 * SMOKE_BOT_DIGEST solo se publica un booleano, jamás su valor.
 *
 * DIAG-1 · Cuatro cosas distintas que el panel NO debe mezclar:
 *   - capacidad real de ejecutar batallas → `battleExecution` (latido del tournament-worker);
 *   - configuración de pruebas automáticas → `realRunnerEnabled`/`smokeDigestConfigured` (arnés E2E de CI);
 *   - estado de servicios → `databaseOk`;
 *   - versión y entorno desplegados → `commit` (BUILD_COMMIT) y `env` (NODE_ENV); `null` = no declarado.
 */
import { flagSource } from "../runtime-settings.js";
import { Router } from "express";
import type { Db } from "../db/connection.js";
import { defineOperation } from "../registry.js";
import { loadContract } from "../openapi.js";
import { ROLES } from "../db/migrations.js";
import { emptyDict } from "../../../../packages/game-rules/safe-lookup.js";
import { readBuildInfo } from "../../../../packages/build-info/index.js";
import { WORKER_HEARTBEAT_STALE_S, ageSeconds, safeCommit, workerBeat } from "../services/admin-overview.js";

/** Cuenta filas agrupadas por una columna y devuelve { valor: n }. */
async function countBy(db: Db, table: string, column: string): Promise<Record<string, number>> {
  const rows = (await db(table).select(column).count<{ c: string }[]>({ c: "*" }).groupBy(column)) as unknown as Array<
    Record<string, unknown>
  >;
  // B8 · `emptyDict()`, NO `{}`: la clave es un VALOR de columna de BD.
  const out: Record<string, number> = emptyDict<number>();
  for (const r of rows) out[String(r[column])] = Number(r.c);
  return out;
}

export function systemRoutes(
  db: Db,
  realBattleRuns: { enabled: boolean; available: boolean } = { enabled: false, available: false },
  // MG · booleano fijo (tests) o getter de los ajustes de runtime (se lee por petición).
  publicSpectateEnabled: boolean | (() => boolean) = false,
  publicReplaysEnabled: boolean | (() => boolean) = false,
): Router {
  const router = Router();
  const spectateOn = flagSource(publicSpectateEnabled, () => false);
  const replaysOn = flagSource(publicReplaysEnabled, () => false);

  defineOperation(router, "getSystemStatus", async (_req, res) => {
    let databaseOk = true;
    let battlesByStatus: Record<string, number> = {};
    let buildsByStatus: Record<string, number> = {};
    let botVersionsByState: Record<string, number> = {};
    let publishedMaps = 0;
    try {
      battlesByStatus = await countBy(db, "battles", "status");
      buildsByStatus = await countBy(db, "builds", "status");
      botVersionsByState = await countBy(db, "bot_versions", "state");
      const m = await db("map_versions").where({ state: "published" }).count<{ c: string }[]>({ c: "*" }).first();
      publishedMaps = Number(m?.c ?? 0);
    } catch {
      databaseOk = false;
    }

    // DIAG-1 · Señal de ejecución de batallas. La autoridad única de ejecución es el
    // tournament-worker (TD-002: `POST /battles/{id}/run` sólo encola), así que la
    // capacidad se deriva de SU latido en BD — la misma fuente y el mismo umbral que
    // el panel de admin (`/admin/overview`). Antes se deducía de S9_RUN_REAL_DOCKER_E2E,
    // una bandera del arnés E2E de CI que producción nunca define: el panel decía
    // «no se pueden ejecutar» mientras el worker las jugaba. LÍMITE (TD-075): el latido
    // prueba que el proceso vive, no que tenga el ejecutor cableado.
    let battleExecution: {
      executor: "tournament-worker";
      state: "ok" | "stale" | "no_heartbeat" | "unknown";
      lastHeartbeatAt: string | null;
      workerCommit: string | null;
      heartbeatMaxAgeSeconds: number;
    } = {
      executor: "tournament-worker",
      state: "unknown",
      lastHeartbeatAt: null,
      workerCommit: null,
      heartbeatMaxAgeSeconds: WORKER_HEARTBEAT_STALE_S,
    };
    try {
      const beat = await workerBeat(db);
      if (beat.table) {
        // Misma edad (redondeada) y mismo umbral que /admin/overview: los dos paneles no discrepan.
        const ageS = ageSeconds(beat.beatAt, new Date());
        battleExecution = {
          ...battleExecution,
          state: ageS === null ? "no_heartbeat" : ageS > WORKER_HEARTBEAT_STALE_S ? "stale" : "ok",
          lastHeartbeatAt: beat.beatAt,
          workerCommit: beat.commit,
        };
      }
    } catch {
      // Sin BD no se puede observar el latido: «unknown», NUNCA «no se ejecutan».
    }

    // DIAG-1 · Identidad del despliegue: BUILD_COMMIT embebido en la imagen (ADR-016,
    // `readBuildInfo`), con los nombres antiguos sólo como respaldo. Lo no declarado
    // es `null` (dato ausente), no la cadena "unknown" que la UI pintaba como valor.
    const commit =
      safeCommit(readBuildInfo(process.env, "api").commit) ??
      safeCommit(process.env.GIT_COMMIT) ??
      safeCommit(process.env.COMMIT_SHA);
    const env = process.env.NODE_ENV?.trim() ? process.env.NODE_ENV.trim() : null;

    res.json({
      env,
      commit,
      databaseOk,
      battleExecution,
      // Configuración de PRUEBAS AUTOMÁTICAS (arnés E2E de CI), no de producción:
      // no dicen nada sobre si las batallas se ejecutan. Lectura pura, sin valores.
      realRunnerEnabled: process.env.S9_RUN_REAL_DOCKER_E2E === "1",
      smokeDigestConfigured: Boolean(process.env.SMOKE_BOT_DIGEST),
      // R6.2/R9-B · capability para la UI: ¿se puede lanzar una batalla real desde la
      // UI? (enabled = flag on; available = flag on Y runner cableado). Nunca secretos.
      realBattleRuns,
      // R11 · capability para la UI: ¿la emisión pública de espectador (sin cuenta)
      // está activada? Valor VIGENTE de los ajustes de runtime (MG; el entorno es el bootstrap).
      publicSpectateEnabled: spectateOn(),
      // R11 · capability para la UI: ¿el acceso público a replay/batalla
      // finalizada (sin cuenta) está activado en este entorno? Lectura de
      // ajustes de runtime (MG).
      publicReplaysEnabled: replaysOn(),
      battlesByStatus,
      buildsByStatus,
      botVersionsByState,
      // "ready" para batalla = versión publicada (máquina de estados de bots).
      readyBots: botVersionsByState.published ?? 0,
      publishedMaps,
      // Invariantes de seguridad SIEMPRE vigentes (no configurables desde aquí).
      runtimePolicy: {
        privileged: false,
        dockerSocketMounted: false,
        seccompEnforced: true,
        digestRequired: true,
        signatureRequired: true,
        networkMode: "arena",
      },
    });
  });

  defineOperation(router, "getRbacMatrix", async (_req, res) => {
    const contract = loadContract();
    res.json({
      roles: ROLES.map((name, rank) => ({ name, rank })),
      endpoints: contract.operations
        .map((o) => ({ operationId: o.operationId, method: o.method.toUpperCase(), path: o.path, minRole: o.minRole }))
        .sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method)),
    });
  });

  return router;
}
