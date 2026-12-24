#!/usr/bin/env python3
"""#310 y #264 · Calibración: torneos por equipos sin reglas y cuándo se publica la semilla.

Cada mutante debe poner en ROJO el test que lo nombra. Mismo ejecutor, reglas de juicio y opciones que
`adm4-mutants.py` (`--check`, `--baseline` o los nombres cortos de los mutantes): fichero entero, línea base en verde
antes de juzgar y un rojo de entorno no cuenta. En serie y sobre un árbol commiteado.
"""
import importlib.util
import os

HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location("adm4_mutants", os.path.join(HERE, "adm4-mutants.py"))
runner = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(runner)

SEED = "apps/api/src/seed-disclosure.ts"
BATTLES = "apps/api/src/routes/battles.ts"
RAW = "apps/api/src/replay-projection.ts"
RULES = "apps/api/src/services/battle-rules.ts"
ELIG = "apps/api/src/services/version-eligibility.ts"
SCHED = "apps/tournament-worker/src/scheduler.ts"
WEB = "apps/web/src/pages/BattleDetailPage.tsx"
WEB_T = "apps/web/src/pages/TournamentDetailPage.tsx"

T_SEED = "apps/api/src/seed-disclosure.test.ts"
T_JUST = "apps/tournament-worker/src/justice.test.ts"
T_LIFE = "apps/tournament-worker/src/tournament-lifecycle-failed.test.ts"
T_RULES = "apps/api/src/team-tournament-norules.test.ts"
T_WEB = "apps/web/tests/battle-detail-page.test.tsx"
T_WEB_T = "apps/web/tests/tournament-action-ownership.test.tsx"

BATTLE_RULE = "return TERMINAL_BATTLE_STATUSES.includes(battle?.status);"
BATCH_RULE = "return TERMINAL_TOURNAMENT_STATES.includes(tournament?.state);"

runner.M = [
    # ---- #264 · regla compartida
    ("S1 la semilla sale siempre", [(SEED, BATTLE_RULE, "return true;")], T_SEED, "SEED264_LIVE"),
    ("S2 «en juego» cuenta como terminada",
     [(SEED, '["finished", "failed"]', '["finished", "failed", "running"]')], T_SEED, "SEED264_LIVE"),
    ("S3 una batalla fallida nunca la enseña", [(SEED, '["finished", "failed"]', '["finished"]')],
     T_SEED, "SEED264_OVER"),
    ("S4 la prueba (lleva el lote) sale con la batalla, sin mirar el torneo",
     [(SEED, "const proofRevealed = revealed && (tournament === null || seedBatchRevealed(tournament));",
       "const proofRevealed = revealed;")], T_SEED, "SEED264_PROOF"),
    ("S5 la auditoría no carga el torneo", [(BATTLES, "...battleSeedFields(battle, tournament),",
                                            "...battleSeedFields(battle, null),")], T_SEED, "SEED264_PROOF"),
    ("S6 el lote sale siempre (como antes, al cerrar)", [(SEED, BATCH_RULE, "return true;")],
     T_SEED, "SEED264_BATCH"),
    ("S7 el lote sale con el torneo en juego",
     [(SEED, '["finished", "cancelled"]', '["finished", "cancelled", "running"]')], T_SEED, "SEED264_BATCH"),
    ("S8 el compromiso también se oculta en la auditoría",
     [(SEED, "seedCommitment: battle.seed_commitment ?? undefined,",
       "seedCommitment: revealed ? (battle.seed_commitment ?? undefined) : undefined,")], T_SEED, "SEED264_LIVE"),
    ("S9 el compromiso se oculta en el torneo",
     [(SEED, "seedCommitment: t.seed_commitment ?? undefined,",
       "seedCommitment: seedBatchRevealed(t) ? t.seed_commitment : undefined,")], T_SEED, "SEED264_BATCH"),
    ("S10 un estado desconocido revela",
     [(SEED, BATTLE_RULE, 'return !["scheduled", "running"].includes(battle?.status as string);')],
     T_SEED, "SEED264_CLOSED_RULE"),
    # ---- #264 · otras vías
    ("S11 el detalle de batalla lleva la semilla",
     [(BATTLES, "    failureKind: b.failure_kind,\n", "    failureKind: b.failure_kind,\n    seed: b.seed,\n")],
     T_SEED, "SEED264_SWEEP"),
    ("S12 el replay crudo se entrega sin mirar el estado",
     [(RAW, "    if (!battleSeedRevealed(battle)) return false;\n", "")], T_SEED, "SEED264_RAW"),
    ("S13 sin semilla pedida se guarda NULL (el worker usaría el id público)",
     [(BATTLES, 'seed: seed ?? randomBytes(16).toString("hex"),', "seed: seed ?? null,")],
     T_SEED, "SEED264_RANDOM"),
    ("S14 el torneo terminado no publica el lote (no se podría verificar)",
     [(SEED, '["finished", "cancelled"]', '["cancelled"]')], T_JUST, "SEED264_WORKER"),
    ("S15 el lote sale con el calendario hecho", [(SEED, BATCH_RULE, "return true;")], T_JUST, "SEED264_WORKER"),
    # ---- #264 · web
    ("W1 no se explica por qué falta",
     [(WEB, '"se mostrará cuando termine la batalla, para que nadie la conozca antes"', '"—"')],
     T_WEB, "SEED264_WEB_LIVE"),
    ("W2 no se explica la prueba pendiente",
     [(WEB, "{over && audit.seedCommitment && !audit.seedRevealProof && (", "{false && (")],
     T_WEB, "SEED264_WEB_PROOF"),
    ("W3 promete la semilla de una batalla antigua que no la tiene",
     [(WEB, '"no se registró en esta batalla"', '"se mostrará cuando termine la batalla"')],
     T_WEB, "SEED264_WEB_NONE"),
    ("W4 la auditoría no se vuelve a pedir al terminar",
     [(WEB, '"wait" : live ? "live" : "over";', '"wait" : "over";')], T_WEB, "SEED264_WEB_REFRESH"),
    ("W5 el cierre dice que las semillas ya están publicadas",
     [(WEB_T, "semillas fijadas. Se publicarán al terminar el torneo.", "semillas reveladas")],
     T_WEB_T, "TW-291-1"),
    # ---- #310
    ("R1 teams sin rules se crea (como antes)",
     [(RULES, '    if (isTeams) {\n      throw new RulesRejected(\n        400,\n        "rules_required",',
       '    if (false) {\n      throw new RulesRejected(\n        400,\n        "rules_required",')],
     T_RULES, "V1T1_API_NORULES"),
    ("R2 `rules: null` se cuela",
     [(RULES, "    if (isTeams) {\n      throw", "    if (isTeams && input.rules === undefined) {\n      throw")],
     T_RULES, "V1T1_API_NORULES"),
    ("R3 se exigen reglas a todos los formatos",
     [(RULES, "    if (isTeams) {\n      throw", "    if (true) {\n      throw")], T_RULES, "V1T1_API_INDIVIDUAL"),
    ("R4 teams admite reglas 1 contra 1",
     [(RULES, "if (isTeams ? r.params.teamSize < 2 : r.params.teamSize !== 1) {",
       "if (isTeams ? false : r.params.teamSize !== 1) {")], T_RULES, "V1T1_API_NOSIZE"),
    ("R5 un histórico sin tamaño deja de admitir inscripciones",
     [(ELIG, "Number.isInteger(n) && n >= 1 ? n : null;", "Number.isInteger(n) && n >= 1 ? n : 2;")], T_RULES, "V1T1_API_HISTORIC"),
    ("R6 un histórico sin tamaño no genera calendario",
     [(SCHED, "if (seeds.length === 0) throw", 'if (seeds.length === 0 || t.format === "teams") throw')],
     T_LIFE, "[R5]"),
]

if __name__ == "__main__":
    runner.main()
