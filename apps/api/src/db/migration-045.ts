/**
 * v1x:A · Migración 045 · revisión del campeón cuando se anula una batalla de un torneo terminado
 * (docs/technical/champion-review.md).
 *
 * El campeón sigue en `tournaments.champion_bot_id` y `champion_team_id`. Aquí se añade su estado y el historial de lo
 * que le ha pasado, que sólo crece: un trigger impide cambiarlo y ningún servicio puede borrar en él.
 */
import type { Migration } from "./migrations.js";

export const m045_champion_review: Migration = {
  name: "045_champion_review",
  async up(db) {
    await db.raw(`
      ALTER TABLE tournaments ADD COLUMN champion_status text NOT NULL DEFAULT 'firm'
        CONSTRAINT tournaments_champion_status_check
        CHECK (champion_status IN ('firm','provisional','ratified','rectified'));

      -- Bot o equipo según el formato del torneo; sin clave ajena, para que el historial sobreviva a quien nombra.
      CREATE TABLE tournament_champion_events (
        id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        tournament_id uuid NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
        status        text NOT NULL CHECK (status IN ('provisional','ratified','rectified')),
        previous_id   uuid NOT NULL,
        champion_id   uuid NOT NULL,
        -- El que salía de la tabla en ese momento; NULL = ninguno.
        computed_id   uuid,
        -- La batalla anulada que lo puso en duda.
        battle_id     uuid,
        reason        text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 256),
        actor_id      uuid,
        at            timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT tournament_champion_events_whole CHECK (
          (status = 'provisional') = (battle_id IS NOT NULL) AND (status = 'rectified') = (previous_id <> champion_id))
      );
      CREATE INDEX tournament_champion_events_idx ON tournament_champion_events (tournament_id, id);
      CREATE FUNCTION tournament_champion_events_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'el historial del campeón no cambia';
      END $$;
      CREATE TRIGGER tournament_champion_events_immutable BEFORE UPDATE ON tournament_champion_events
        FOR EACH ROW EXECUTE FUNCTION tournament_champion_events_immutable();
    `);
  },
  async rollbackLoss(db) {
    const { rows } = await db.raw("SELECT count(DISTINCT tournament_id)::int AS n FROM tournament_champion_events");
    return rows[0].n === 0 ? null : `borraría el historial del campeón de ${rows[0].n} torneos`;
  },
  async down(db) {
    await db.raw(`
      DROP TABLE IF EXISTS tournament_champion_events;
      DROP FUNCTION IF EXISTS tournament_champion_events_immutable();
      ALTER TABLE tournaments DROP COLUMN IF EXISTS champion_status;
    `);
  },
};
