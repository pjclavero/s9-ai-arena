/** v1x:E · Formaciones, política de mapas del torneo, preparación de cada participante y salida de cada batalla. */
import { createHash, randomBytes } from "node:crypto";
import { Router, type Request } from "express";
import type { MapDecision } from "../../../../packages/competition/contracts.js";
import {
  cleanMapPolicy,
  mapPolicyProblems,
  type MapPolicyConfig,
} from "../../../../packages/competition/map-policy.js";
import { homeTeamOf } from "../../../../packages/competition/sides.js";
import { audit } from "../audit.js";
import { getReadableBattleOr404, whereBattleReadable, type BattleVisibility } from "../battle-access.js";
import type { Db } from "../db/connection.js";
import { conflict, notFound } from "../errors.js";
import { isUuid, pathParam } from "../params.js";
import { defineOperation } from "../registry.js";
import { seedBatchRevealed } from "../seed-disclosure.js";
import {
  canPrepare,
  competitionError,
  createFormation,
  deleteFormation,
  formationToJson,
  listFormations,
  listSetups,
  lockedError,
  poolOf,
  saveSetup,
  updateFormation,
} from "../services/formations.js";
import { deploymentPorts, mapPolicyOf, type StoredMapPolicy } from "../services/map-decisions.js";
import { assertCanManageTournament, canManageTournament } from "../services/tournament-access.js";

type Row = Record<string, unknown>;

export function deploymentRoutes(db: Db, vis: () => BattleVisibility): Router {
  const router = Router();

  async function tournamentOr404(req: Request): Promise<Row> {
    const id = pathParam(req, "tournamentId");
    const t = isUuid(id) ? await db("tournaments").where({ id }).first() : undefined;
    if (!t) throw notFound();
    return t;
  }

  // ─────────────── Formaciones ───────────────

  defineOperation(router, "listFormations", async (req, res) => {
    res.json({ items: (await listFormations(db, req.auth!.userId)).map(formationToJson) });
  });
  defineOperation(router, "createFormation", async (req, res) => {
    res.status(201).json(formationToJson(await createFormation(db, req.auth!.userId, req.body)));
  });
  defineOperation(router, "updateFormation", async (req, res) => {
    res.json(formationToJson(await updateFormation(db, req.auth!.userId, pathParam(req, "formationId"), req.body)));
  });
  defineOperation(router, "deleteFormation", async (req, res) => {
    await deleteFormation(db, req.auth!.userId, pathParam(req, "formationId"));
    res.status(204).end();
  });

  // ─────────────── Política de mapas ───────────────

  function policyToJson(t: Row, p: StoredMapPolicy | undefined, auth: Request["auth"]) {
    const manages = canManageTournament(auth, t);
    const ended = seedBatchRevealed(t);
    let config = p?.config ?? null;
    // Con mapa secreto, decir cuál es el fijo o el de cada jornada sería decir el mapa.
    if (config?.secret && !manages && !ended) {
      const { fixedMapId: _f, byRound: _r, ...rest } = config;
      config = rest;
    }
    return {
      config,
      version: p?.version ?? 0,
      pool: poolOf(t),
      games: Number(t.rounds_per_pairing ?? 1),
      commitment: p?.commitment,
      // Con el `nonce` cualquiera repite todos los sorteos: sólo cuando ya no queda nada por jugar.
      nonce: ended ? p?.nonce : undefined,
      editable: manages && canPrepare(t),
    };
  }

  defineOperation(router, "getTournamentMapPolicy", async (req, res) => {
    const t = await tournamentOr404(req);
    res.setHeader("Cache-Control", "no-store");
    res.json(policyToJson(t, await mapPolicyOf(db, String(t.id)), req.auth));
  });

  /** Bloquea el torneo: el cierre de inscripciones y este cambio no se cruzan. */
  async function editPolicy(req: Request, change: (tx: Db, t: Row, cur: StoredMapPolicy | undefined) => Promise<void>) {
    await tournamentOr404(req);
    return db.transaction(async (tx) => {
      const t = await tx("tournaments")
        .where({ id: pathParam(req, "tournamentId") })
        .forUpdate()
        .first();
      if (!t) throw notFound();
      assertCanManageTournament(req.auth, t);
      if (!canPrepare(t)) throw lockedError();
      const cur = await mapPolicyOf(tx, t.id);
      if (req.body?.version !== (cur?.version ?? 0))
        throw conflict("version_conflict", "Alguien cambió la política mientras la editabas: vuelve a cargar", {
          currentVersion: cur?.version ?? 0,
        });
      await change(tx, t, cur);
      return policyToJson(t, await mapPolicyOf(tx, t.id), req.auth);
    });
  }

  defineOperation(router, "setTournamentMapPolicy", async (req, res) => {
    const out = await editPolicy(req, async (tx, t, cur) => {
      const config = (req.body?.config ?? null) as MapPolicyConfig | null;
      if (config === null) {
        await tx("tournament_map_policies").where({ tournament_id: t.id }).delete();
      } else {
        const problems = mapPolicyProblems(config, { pool: poolOf(t), games: Number(t.rounds_per_pairing ?? 1) });
        if (problems.length) throw competitionError("map_policy_invalid", problems[0], { problems });
        // Se conserva al cambiar la política: la huella ya publicada sigue valiendo.
        const nonce = cur?.nonce ?? randomBytes(32).toString("hex");
        await tx("tournament_map_policies")
          .insert({
            tournament_id: t.id,
            config: JSON.stringify(cleanMapPolicy(config)),
            nonce,
            commitment: createHash("sha256").update(nonce).digest("hex"),
            version: (cur?.version ?? 0) + 1,
          })
          .onConflict("tournament_id")
          .merge(["config", "version"]);
      }
      await audit(tx, {
        actorId: req.auth!.userId,
        action: "tournament.map_policy_changed",
        target: `tournament:${t.id}`,
        // Sin el mapa fijo ni los de cada jornada: la auditoría la lee más gente que quien organiza.
        detail: config
          ? { policy: config.policy, sidePolicy: config.sidePolicy, secret: config.secret }
          : { policy: null },
        correlationId: req.correlationId,
      });
    });
    res.json(out);
  });

  // ─────────────── Preparación de cada participante ───────────────

  defineOperation(router, "listTournamentSetups", async (req, res) => {
    const t = await tournamentOr404(req);
    res.setHeader("Cache-Control", "no-store");
    res.json({ items: await listSetups(db, t, req.auth!) });
  });
  defineOperation(router, "saveTournamentSetup", async (req, res) => {
    const t = await tournamentOr404(req);
    const saved = await saveSetup(db, String(t.id), pathParam(req, "participantId"), req.auth!, req.body);
    // Ajeno o inexistente, lo mismo: no se dice quién ha preparado qué.
    if (!saved) throw notFound();
    res.json(saved);
  });

  // ─────────────── Lo decidido ───────────────

  defineOperation(router, "listTournamentMapDecisions", async (req, res) => {
    const t = await tournamentOr404(req);
    const rows = (await whereBattleReadable(
      db,
      db("battles")
        .where("battles.tournament_id", t.id)
        .join("matches", "matches.id", "battles.match_id")
        .join("map_decisions as d", function () {
          this.on("d.match_id", "battles.match_id").andOn("d.game_index", "battles.game_index");
        })
        .leftJoin("maps", "maps.id", "battles.map_id")
        .orderBy([{ column: "matches.round" }, { column: "battles.match_id" }, { column: "battles.game_index" }])
        .select("battles.*", "matches.round", "maps.name as map_name", "d.decision"),
      req.auth,
      vis(),
    )) as Row[];
    // Los pasos de un juego cuentan los vetos de todos: con mapa secreto esperan a que empiece el último. El que ya no
    // se va a jugar no cuenta; el que falló y aún se puede reencolar, sí.
    const pending = new Set(
      (
        await db("battles as b")
          .join("matches as m", "m.id", "b.match_id")
          .where("b.tournament_id", t.id)
          .whereNull("b.map_id")
          .whereNot((w) =>
            w
              .where("b.status", "failed")
              .where((x) => x.where("b.failure_kind", "cancelled").orWhereIn("m.state", ["finished", "failed"])),
          )
          .select("b.match_id")
      ).map((b: Row) => b.match_id),
    );
    res.setHeader("Cache-Control", "no-store");
    res.json({
      items: rows.map((b) => {
        const d = b.decision as MapDecision;
        return {
          battleId: b.id,
          matchId: b.match_id,
          round: b.round,
          gameIndex: b.game_index,
          homeTeam: homeTeamOf(b as { game_index: number; home_team: string | null }),
          // Sale de la batalla, no de la decisión: mientras sea secreto no hay nada que enseñar.
          map: b.map_id ? { mapId: b.map_id, mapVersion: b.map_version, name: b.map_name } : null,
          trace: pending.has(b.match_id) ? null : d.trace,
        };
      }),
    });
  });

  defineOperation(router, "getBattleDeployment", async (req, res) => {
    const b = await getReadableBattleOr404(db, pathParam(req, "battleId"), req.auth, vis());
    // Terminada la batalla: antes diría dónde están los dos bandos a quien la está jugando.
    const d = b.status === "finished" ? await deploymentPorts.deployment(db, b.id) : null;
    if (!d) throw notFound();
    res.json(d);
  });

  return router;
}
