/**
 * v2x:H · Migración 047 · límites de masa y de equipo de un torneo (docs/technical/tournaments.md).
 *
 * Van en la copia de reglas que ya tenía cada torneo (`tournaments.rules.composition`), vacía hasta ahora: no hay tabla ni
 * columna nueva, y ningún torneo existente cambia. Aquí la base impide guardar un límite que no lo es y cambiarlo después:
 * quien se inscribió lo hizo con esos límites.
 *
 * Además cierra por el otro lado la guarda de la 046: aquélla impide guardar la copia de ensayo en una batalla oficial o de
 * torneo; ésta, que una práctica que ya la tiene pase a serlo.
 */
import type { Migration } from "./migrations.js";

/** Igual que `RULES_LIMITS`; escritos aquí porque una migración no cambia con el código. */
const LIMITS = [
  ["botMassKg", 500, 10_000],
  ["teamCredits", 200, 20_000],
  ["teamMassKg", 500, 40_000],
] as const;

const valid = ([key, min, max]: (typeof LIMITS)[number]) => `
  CASE COALESCE(jsonb_typeof(rules#>'{composition,${key}}'), 'null')
    WHEN 'null' THEN true
    WHEN 'number' THEN (rules#>>'{composition,${key}}')::numeric BETWEEN ${min} AND ${max}
      ${key === "botMassKg" ? "" : "AND format = 'teams'"}
    ELSE false
  END`;

/** Sólo los que se aplican en torneos: el resto de la copia no es asunto de esta guarda. */
const chosen = (row: string) =>
  `jsonb_strip_nulls(jsonb_build_object(${LIMITS.map(([k]) => `'${k}', ${row}.rules#>'{composition,${k}}'`).join(", ")}))`;

export const m047_tournament_limits: Migration = {
  name: "047_tournament_limits",
  async up(db) {
    await db.raw(`
      ALTER TABLE tournaments ADD CONSTRAINT tournaments_limits_valid CHECK (${LIMITS.map(valid).join(" AND ")});

      CREATE FUNCTION tournament_limits_fixed() RETURNS trigger LANGUAGE plpgsql
        SET search_path = pg_catalog, public, pg_temp AS $$
      BEGIN
        IF ${chosen("OLD")} IS DISTINCT FROM ${chosen("NEW")} THEN
          RAISE EXCEPTION 'los límites de un torneo no cambian después de crearlo' USING ERRCODE = 'check_violation';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER tournament_limits_fixed BEFORE UPDATE OF rules ON tournaments
        FOR EACH ROW EXECUTE FUNCTION tournament_limits_fixed();

      CREATE FUNCTION trial_battle_stays_practice() RETURNS trigger LANGUAGE plpgsql
        SET search_path = pg_catalog, public, pg_temp AS $$
      BEGIN
        IF (NEW.official OR NEW.tournament_id IS NOT NULL)
           AND EXISTS (SELECT 1 FROM battle_systems WHERE battle_id = NEW.id) THEN
          RAISE EXCEPTION 'una práctica de ensayo no puede ser oficial ni de torneo' USING ERRCODE = 'check_violation';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER trial_battle_stays_practice BEFORE UPDATE OF official, tournament_id ON battles
        FOR EACH ROW EXECUTE FUNCTION trial_battle_stays_practice();
    `);
  },
  /** No se borra nada, pero el código anterior no mira estos límites: un torneo en marcha dejaría de tenerlos sin avisar. */
  async rollbackLoss(db) {
    const { rows } = await db.raw(`SELECT count(*)::int AS n FROM tournaments
      WHERE state NOT IN ('finished', 'cancelled') AND ${chosen("tournaments")} <> '{}'::jsonb`);
    return rows[0].n === 0
      ? null
      : `${rows[0].n} torneos sin terminar dejarían de comprobar sus límites de masa o de equipo`;
  },
  async down(db) {
    await db.raw(`
      DROP TRIGGER IF EXISTS trial_battle_stays_practice ON battles;
      DROP FUNCTION IF EXISTS trial_battle_stays_practice();
      DROP TRIGGER IF EXISTS tournament_limits_fixed ON tournaments;
      DROP FUNCTION IF EXISTS tournament_limits_fixed();
      ALTER TABLE tournaments DROP CONSTRAINT IF EXISTS tournaments_limits_valid;
    `);
  },
};
