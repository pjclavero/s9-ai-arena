/**
 * v1x:B · Migración 040_rule_templates contra PostgreSQL REAL:
 *  [MIG040_V1]           un torneo que ya existía sigue sin reglas propias (= V1) y la API anterior no nota nada;
 *  [MIG040_SIEMBRA]      las seis plantillas de fábrica, en su versión 1;
 *  [MIG040_INMUTABLE]    ni una versión ni unas reglas congeladas se pueden cambiar, tampoco con SQL directo;
 *  [MIG040_VUELTA_ATRAS] se deshace por nombre, el torneo sigue, y se reaplica.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb, type TestDbHandle } from "../testing/test-db.js";
import { createHash } from "node:crypto";
import { canonicalHashInput } from "../../../../packages/competition/contracts.js";
import { SEEDED_TEMPLATES } from "./migration-040.js";
import { buildFrozenRules, frozenRules } from "../../../tournament-worker/src/frozen-rules.js";
import { NAMED_ROLLBACK_ALLOWED, migrateNamed, rollbackNamed } from "./migrations.js";

const NAME = "040_rule_templates";
let h: TestDbHandle;
let tournament: string;
const code = (p: PromiseLike<unknown>) =>
  Promise.resolve(p).then(
    () => "admitido",
    (e: { code?: string }) => e.code,
  );

beforeAll(async () => {
  h = await startTestDb();
  await rollbackNamed(h.db, NAME);
  const ruleset = await h.db("rulesets").first("id");
  const ruleset_id =
    ruleset?.id ??
    (await h.db("rulesets").insert({ id: "mvp-default", name: "x", budget_credits: 1000 }).returning("id"))[0].id;
  [{ id: tournament }] = await h
    .db("tournaments")
    .insert({ name: "De la V1", format: "league", mode: "deathmatch", ruleset_id, state: "finished" })
    .returning("id");
  await migrateNamed(h.db, NAME);
}, 120_000);
afterAll(async () => {
  await h?.stop();
});

const choose = async (extra: Record<string, unknown> = {}) => {
  const t = await h.db("rule_templates").where({ kind: "league" }).first();
  const v = await h.db("rule_template_versions").where({ template_id: t.id }).first();
  return {
    tournament_id: tournament,
    template_id: t.id,
    template_version: 1,
    scoring: JSON.stringify(v.scoring),
    ...extra,
  };
};

describe("migración 040_rule_templates", () => {
  it("[MIG040_V1] el torneo anterior no tiene reglas propias", async () => {
    expect(await h.db("tournament_rules").select("tournament_id")).toEqual([]);
    expect(await frozenRules(h.db, tournament)).toBeNull();
    expect(await h.db("tournaments").where({ id: tournament }).first("state", "champion_team_id")).toEqual({
      state: "finished",
      champion_team_id: null,
    });
  });

  it("[MIG040_SIEMBRA] siembra las plantillas de fábrica", async () => {
    const rows = await h
      .db("rule_templates as t")
      .join("rule_template_versions as v", "v.template_id", "t.id")
      .select("t.kind", "t.name", "t.scope", "t.version", "v.version as v", "v.scoring", "v.organizer_limits");
    expect(rows).toHaveLength(SEEDED_TEMPLATES.length);
    // Una migración publicada no cambia de contenido.
    const hash = createHash("sha256").update(canonicalHashInput(SEEDED_TEMPLATES)).digest("hex");
    expect(hash).toBe("da7fc73d07e7f3398b4ab6d6c7878cee2807e5fd48e9f775a244a15c2ae955a6");
    for (const f of SEEDED_TEMPLATES) {
      expect(rows.find((r) => r.kind === f.kind)).toEqual({
        kind: f.kind,
        name: f.name,
        scope: "platform",
        version: 1,
        v: 1,
        scoring: f.scoring,
        organizer_limits: f.organizerLimits,
      });
    }
  });

  it("[MIG040_INMUTABLE] la base impide cambiar una versión o unas reglas congeladas", async () => {
    expect(await code(h.db("rule_template_versions").update({ scoring: "{}" }))).toBe("P0001");
    expect(await code(h.db("rule_template_versions").delete())).toBe("P0001");
    const half = await choose({ scoring: null });
    expect(await code(h.db("tournament_rules").insert(half))).toBe("23514");
    expect(await code(choose({ template_version: 9 }).then((r) => h.db("tournament_rules").insert(r)))).toBe("23503");
    await h.db("tournament_rules").insert(await choose());
    const row = await h.db("tournament_rules").first();
    const frozen = buildFrozenRules({ templateId: row.template_id, version: 1 }, row.scoring);
    expect(await code(h.db("tournament_rules").update({ frozen: JSON.stringify(frozen) }))).toBe("admitido");
    expect(await frozenRules(h.db, tournament)).toEqual(frozen);
    expect(await code(h.db("tournament_rules").update({ scoring: "{}" }))).toBe("P0001");
    expect(await code(h.db("tournament_rules").update({ frozen: null }))).toBe("P0001");
  });

  it("[MIG040_CAMPEONATO] abierto, sus reglas y su plantilla no cambian; la vuelta atrás conserva la copia", async () => {
    const t = await h.db("rule_templates").where({ kind: "championship" }).first();
    const [c] = await h
      .db("championships")
      .insert({ season_id: "season-1", name: "Copa", participant_kind: "bot", template_id: t.id, template_version: 1 })
      .returning("id");
    const change = (x: Record<string, unknown>) => code(h.db("championships").where({ id: c.id }).update(x));
    expect(await change({ template_version: 9 })).toBe("23503");
    const v = await h.db("rule_template_versions").where({ template_id: t.id }).first("scoring");
    const frozen = buildFrozenRules({ templateId: t.id, version: 1 }, v.scoring);
    expect(await change({ state: "active", rules: JSON.stringify(frozen) })).toBe("admitido");
    expect(await change({ rules: null })).toBe("P0001");
    expect(await change({ template_id: null, template_version: null })).toBe("P0001");
    expect(await change({ name: "Otro nombre", state: "closed" })).toBe("admitido");
    // Con un campeonato, la 039 ya no se deshace: lo dice antes de pedir que se pierdan la 041 y la 040.
    await expect(rollbackNamed(h.db, "039_seasons")).rejects.toThrow("039_seasons ya no se puede revertir");
    await rollbackNamed(h.db, NAME);
    expect(await h.db("championships").where({ id: c.id }).first()).toMatchObject({ rules: frozen, template_id: null });
    await migrateNamed(h.db, NAME);
    expect(await change({ rules: null })).toBe("P0001");
  });

  it("[MIG040_VUELTA_ATRAS] se deshace por nombre y se reaplica", async () => {
    expect(NAMED_ROLLBACK_ALLOWED).toContain(NAME);
    await rollbackNamed(h.db, NAME);
    for (const t of ["tournament_rules", "rule_template_versions", "rule_templates"]) {
      expect(await h.db.schema.hasTable(t), t).toBe(false);
    }
    expect(await h.db("tournaments").where({ id: tournament }).first("state")).toEqual({ state: "finished" });
    await migrateNamed(h.db, NAME);
    expect(await h.db("rule_templates").select("id")).toHaveLength(SEEDED_TEMPLATES.length);
    // Al borrar un torneo se van sus reglas.
    await h.db("tournament_rules").insert(await choose());
    await h.db("tournaments").where({ id: tournament }).delete();
    expect(await h.db("tournament_rules").select("tournament_id")).toEqual([]);
  });
});
