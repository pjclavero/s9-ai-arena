/**
 * v1x:A · Migración 045 · revisión del campeón cuando se anula una batalla de un torneo terminado
 * (docs/technical/champion-review.md).
 *
 * El campeón sigue en `tournaments.champion_bot_id` y `champion_team_id`. Aquí se añade su estado y el historial de lo
 * que le ha pasado, que sólo crece: un trigger impide cambiarlo y ningún servicio puede borrar en él. Otro limita lo que el worker puede
 * hacer con los dos libros de Elo.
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
      CREATE FUNCTION tournament_champion_events_immutable() RETURNS trigger LANGUAGE plpgsql
        SET search_path = pg_catalog, public, pg_temp AS $$
      BEGIN
        RAISE EXCEPTION 'el historial del campeón no cambia';
      END $$;
      CREATE TRIGGER tournament_champion_events_immutable BEFORE UPDATE ON tournament_champion_events
        FOR EACH ROW EXECUTE FUNCTION tournament_champion_events_immutable();

      -- El worker devuelve el Elo de una batalla ANULADA, pero no puede anular: su permiso sobre "reverted" sólo vale
      -- para apuntes de una batalla ya marcada, y nunca para volver a ponerlos. El dueño de la tabla no tiene límite.
      CREATE FUNCTION rating_events_revert_guard() RETURNS trigger LANGUAGE plpgsql
        SET search_path = pg_catalog, public, pg_temp AS $$
      BEGIN
        IF NEW.reverted IS DISTINCT FROM OLD.reverted
           AND NOT (NEW.reverted AND EXISTS (SELECT 1 FROM battles WHERE id = OLD.battle_id AND reverted_at IS NOT NULL))
           AND NOT pg_has_role(current_user, (SELECT relowner FROM pg_class WHERE oid = TG_RELID), 'MEMBER') THEN
          RAISE EXCEPTION 'sólo se devuelve el Elo de una batalla anulada' USING ERRCODE = 'insufficient_privilege';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER rating_events_revert_guard BEFORE UPDATE OF reverted ON rating_events
        FOR EACH ROW EXECUTE FUNCTION rating_events_revert_guard();
      CREATE TRIGGER rating_events_revert_guard BEFORE UPDATE OF reverted ON scoped_rating_events
        FOR EACH ROW EXECUTE FUNCTION rating_events_revert_guard();
    `);
  },
  async rollbackLoss(db) {
    const { rows } = await db.raw("SELECT count(DISTINCT tournament_id)::int AS n FROM tournament_champion_events");
    return rows[0].n === 0 ? null : `borraría el historial del campeón de ${rows[0].n} torneos`;
  },
  async down(db) {
    await db.raw(`
      -- Sin la guarda, ese permiso dejaría al worker marcar cualquier apunte.
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 's9_worker') THEN
          REVOKE UPDATE (reverted) ON rating_events, scoped_rating_events FROM s9_worker;
        END IF;
      END $$;
      DROP FUNCTION IF EXISTS rating_events_revert_guard() CASCADE;
      DROP TABLE IF EXISTS tournament_champion_events;
      DROP FUNCTION IF EXISTS tournament_champion_events_immutable();
      ALTER TABLE tournaments DROP COLUMN IF EXISTS champion_status;
    `);
  },
};
