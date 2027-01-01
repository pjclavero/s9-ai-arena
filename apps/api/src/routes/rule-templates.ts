/** v1x:B · Plantillas de reglamento, reglas de un torneo y su tabla explicada. Reglas: services/rule-templates.ts. */
import { Router, type Request } from "express";
import type { Db } from "../db/connection.js";
import { audit } from "../audit.js";
import { notFound } from "../errors.js";
import { pathParam } from "../params.js";
import { defineOperation } from "../registry.js";
import { PRIVATE_BOT_LABEL, hiddenBotIds } from "../battle-access.js";
import { assertCanManageTournament } from "../services/tournament-access.js";
import {
  chooseTournamentRules,
  duplicateTemplate,
  exportTemplate,
  getTemplate,
  importTemplate,
  listTemplates,
  parsePreview,
  pointsRowToJson,
  saveVersion,
  setArchived,
  tournamentRulesToJson,
  type Actor,
} from "../services/rule-templates.js";
import { previewTemplate } from "../../../../packages/competition/preview.js";
import { V1_RULES } from "../../../../packages/competition/templates.js";
import { frozenRules } from "../../../tournament-worker/src/frozen-rules.js";
import { computeTournamentTable } from "../../../tournament-worker/src/match-outcomes.js";

const NO_STORE = "private, no-store";
const actorOf = (req: Request): Actor => ({ userId: req.auth!.userId, rank: req.auth!.rank });
const bodyOf = (req: Request): Record<string, unknown> =>
  typeof req.body === "object" && req.body !== null && !Array.isArray(req.body) ? req.body : {};

export function ruleTemplateRoutes(db: Db): Router {
  const router = Router();

  /** Una escritura y su auditoría, juntas o ninguna. */
  const write = <T extends { templateId: string; version: number }>(
    req: Request,
    action: string,
    work: (trx: Db) => Promise<T>,
  ): Promise<T> =>
    db.transaction(async (trx) => {
      const out = await work(trx);
      await audit(trx, {
        actorId: req.auth!.userId,
        action,
        target: `rule_template:${out.templateId}`,
        detail: { version: out.version },
        correlationId: req.correlationId,
      });
      return out;
    });

  defineOperation(router, "listRuleTemplates", async (req, res) => {
    res.setHeader("Cache-Control", NO_STORE);
    res.json({ items: await listTemplates(db, actorOf(req)) });
  });

  defineOperation(router, "previewRuleTemplate", (req, res) => {
    const { kind, scoring } = parsePreview(bodyOf(req));
    const table = previewTemplate(kind, scoring);
    res.json({
      kind,
      rows: table.rows.map((r) => pointsRowToJson(r, (id) => ({ id: null, name: id }))),
    });
  });

  defineOperation(router, "importRuleTemplate", async (req, res) => {
    const out = await write(req, "rule_template.import", (trx) => importTemplate(trx, actorOf(req), bodyOf(req)));
    res.status(201).json(out);
  });

  defineOperation(router, "getRuleTemplate", async (req, res) => {
    res.setHeader("Cache-Control", NO_STORE);
    res.json(await getTemplate(db, actorOf(req), pathParam(req, "templateId")));
  });

  defineOperation(router, "duplicateRuleTemplate", async (req, res) => {
    const id = pathParam(req, "templateId");
    const out = await write(req, "rule_template.duplicate", (trx) =>
      duplicateTemplate(trx, actorOf(req), id, bodyOf(req)),
    );
    res.status(201).json(out);
  });

  defineOperation(router, "createRuleTemplateVersion", async (req, res) => {
    const id = pathParam(req, "templateId");
    const out = await write(req, "rule_template.version", (trx) => saveVersion(trx, actorOf(req), id, bodyOf(req)));
    res.status(201).json(out);
  });

  defineOperation(router, "setRuleTemplateArchived", async (req, res) => {
    const id = pathParam(req, "templateId");
    res.json(await write(req, "rule_template.archive", (trx) => setArchived(trx, actorOf(req), id, bodyOf(req))));
  });

  defineOperation(router, "exportRuleTemplate", async (req, res) => {
    const file = await exportTemplate(db, actorOf(req), pathParam(req, "templateId"));
    res.setHeader("Cache-Control", NO_STORE);
    res.setHeader("Content-Disposition", `attachment; filename="plantilla-${file.kind}.json"`);
    res.json(file);
  });

  const tournament = async (q: Db, id: string, lock = false) => {
    const t = await q("tournaments")
      .where({ id })
      .modify((b) => {
        if (lock) b.forUpdate();
      })
      .first()
      .catch(() => null);
    if (!t) throw notFound();
    return t;
  };

  defineOperation(router, "getTournamentRules", async (req, res) => {
    res.setHeader("Cache-Control", NO_STORE);
    res.json(
      await tournamentRulesToJson(
        db,
        await tournament(db, pathParam(req, "tournamentId")),
        req.auth ? actorOf(req) : null,
      ),
    );
  });

  defineOperation(router, "setTournamentRules", async (req, res) => {
    const out = await db.transaction(async (trx) => {
      const t = await tournament(trx, pathParam(req, "tournamentId"), true);
      assertCanManageTournament(req.auth, t);
      await chooseTournamentRules(trx, actorOf(req), t, bodyOf(req));
      const json = await tournamentRulesToJson(trx, t, actorOf(req));
      await audit(trx, {
        actorId: req.auth!.userId,
        action: "tournament.rules",
        target: `tournament:${t.id}`,
        detail: { template: json.template, customized: json.customized },
        correlationId: req.correlationId,
      });
      return json;
    });
    res.json(out);
  });

  defineOperation(router, "getTournamentPointsTable", async (req, res) => {
    const t = await tournament(db, pathParam(req, "tournamentId"));
    const frozen = await frozenRules(db, t.id);
    const table = await computeTournamentTable(db, t, frozen?.scoring ?? V1_RULES, {
      excludeReverted: frozen !== null,
    });
    const ids = table.rows.map((r) => (r.participant.kind === "team" ? r.participant.teamId : r.participant.botId));
    const teams = t.format === "teams";
    const names = new Map(
      (
        await db(teams ? "teams" : "bots")
          .whereIn("id", ids)
          .select("id", "name")
      ).map((x) => [x.id, x.name]),
    );
    const hidden = teams ? new Set<string>() : await hiddenBotIds(db, req.auth, ids, { tournamentId: t.id });
    const who = (id: string) =>
      hidden.has(id) ? { id: null, name: PRIVATE_BOT_LABEL } : { id, name: names.get(id) ?? "Sin nombre" };
    const computed = table.champion && (table.champion.kind === "team" ? table.champion.teamId : table.champion.botId);
    // El campeón de un torneo terminado es el que se guardó al terminar: una anulación posterior no lo cambia.
    // El de un torneo por equipos no se guarda: sale siempre de la tabla.
    const stored = t.champion_bot_id as string | null;
    const champion = stored ?? computed;
    res.setHeader("Cache-Control", NO_STORE);
    res.json({
      state: t.state,
      unit: teams ? "team" : "bot",
      rows: table.rows.map((r) => pointsRowToJson(r, who)),
      champion: champion && who(champion),
      championDiffers: stored !== null && stored !== computed,
      battlesWithoutStats: table.battlesWithoutStats,
    });
  });

  return router;
}
