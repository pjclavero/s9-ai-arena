/**
 * R-API · POST /battles/rules-check (`checkBattleRules`): la checklist de la FASE 11.
 *
 * Hace las MISMAS comprobaciones que POST /battles (contenido, forma de participantes,
 * composición por bando, visibilidad TD-005, versión publicada, reglas y topes de
 * composición) SIN crear nada, y devuelve el informe por bando y bot. Es una ayuda
 * para la UI: POST /battles lo recalcula todo y es la única autoridad.
 *
 * Privacidad: sólo se informa de bots que el solicitante PUEDE meter en una batalla
 * (un bot privado ajeno da 404, igual que en la creación). OLA 2 (EQUIPMENT_PRIVATE,
 * D-B1=R2): masa y coste exactos sólo de los bots PROPIOS (y, para el staff, de todos);
 * de los ajenos sólo cumple/excede y el límite; un total por bando con algún bot ajeno
 * va sin cifras.
 */
import { Router } from "express";
import type { Db } from "../db/connection.js";
import { defineOperation } from "../registry.js";
import { ApiError, badRequest } from "../errors.js";
import { assertTeamsFitMap, checkBattleContent } from "./catalog.js";
import { assertTeamComposition } from "./battles.js";
import { CTF_DISABLED_CODE, CTF_DISABLED_REASON, CTF_MODE, ctfEnabled } from "../ctf-practice.js";
import { buildBattleRules, compositionViewer, rulesToJson } from "../services/battle-rules.js";
import { assertParticipantsShape, assertParticipantsUsable } from "../services/battle-participants.js";
import { assertTrialRuleset, resolveTrialBattle } from "../services/trial-catalog.js"; // v2x:H
import { MAX_BATTLE_PARTICIPANTS } from "../../../../packages/game-rules/battle-rules.js";

export function battleRulesRoutes(db: Db): Router {
  const router = Router();

  defineOperation(router, "checkBattleRules", async (req, res) => {
    const { mode, rulesetId, mapId, mapVersion, participants, rules } = req.body ?? {};
    // V1 · MISMO bloqueo temporal de CTF que POST /battles (CTF-02): el veredicto no
    // puede decir «válido» para algo que la creación va a rechazar.
    if (mode === CTF_MODE && !(await ctfEnabled(db))) {
      throw new ApiError(400, CTF_DISABLED_CODE, CTF_DISABLED_REASON);
    }
    const content = await checkBattleContent(db, { mode, rulesetId, mapId, mapVersion });
    if (!content.ok) throw new ApiError(content.status, content.code, content.message);
    if (!Array.isArray(participants) || participants.length < 1 || participants.length > MAX_BATTLE_PARTICIPANTS) {
      throw badRequest(`participants: entre 1 y ${MAX_BATTLE_PARTICIPANTS}`);
    }
    assertParticipantsShape(participants);
    assertTeamComposition(mode, participants);
    assertTeamsFitMap(content, mode, participants);

    // Visibilidad (TD-005), versión publicada y elegibilidad (ELIG): la MISMA función
    // que POST /battles. Invisible = 404 idéntico a inexistente.
    await assertParticipantsUsable(db, req.auth, participants);

    // v2x:H · catálogo de ensayo: sólo si la práctica lo pide (`trial`) y la instancia lo permite.
    const trial = await resolveTrialBattle(
      db,
      req.auth,
      req.body?.trial,
      participants,
      content.ruleset.forbiddenCategories,
      content.map,
    );

    // Reglas inválidas: 200 con ok:false y los errores por campo (la UI los pinta);
    // composición fuera de los topes: 200 con ok:false y el informe por bando/bot.
    try {
      const built = await buildBattleRules(
        db,
        {
          mode,
          rulesetId,
          rules,
          participants,
          ...(trial ? { trial: { catalogVersion: trial.input.catalog.version, entries: trial.entries } } : {}),
        },
        { allowCompositionFailure: true, viewer: compositionViewer(req.auth) },
      );
      if (trial) assertTrialRuleset(built.snapshot?.engineRuleset);
      res.setHeader("Cache-Control", "private, no-store");
      res.json({
        ok: built.composition.ok,
        rules: rulesToJson(built.snapshot),
        composition: built.composition,
        errors: [],
      });
    } catch (err) {
      if (
        err instanceof ApiError &&
        (err.code === "rules_invalid" || err.code === "rules_team_size" || err.code === "rules_mode_mismatch")
      ) {
        res.setHeader("Cache-Control", "private, no-store");
        res.json({
          ok: false,
          rules: null,
          composition: null,
          errors: (err.extra.errors as unknown[]) ?? [{ field: "rules", code: err.code, message: err.message }],
        });
        return;
      }
      throw err;
    }
  });

  return router;
}
