/**
 * MB-045 y MB-046 · Migración 048 · una fila por grabación MP4 (docs/adr/ADR-041-gestion-de-grabaciones.md).
 *
 * El vídeo sigue en disco; aquí están su identificador público, lo que se sabe de él y si está protegido. Así se ve con
 * el emisor parado. `NULL` en duración, tamaño de imagen o sesión significa «no se sabe».
 */
import type { Migration } from "./migrations.js";

export const m048_streaming_recordings: Migration = {
  name: "048_streaming_recordings",
  async up(db) {
    await db.raw(`
      CREATE TABLE streaming_recordings (
        id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        file_name     text NOT NULL UNIQUE
          CHECK (file_name ~ '^broadcast-[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}-[0-9]{3}Z[.]mp4$'),
        -- Del nombre del fichero: el instante en que empezó.
        started_at    timestamptz NOT NULL,
        modified_at   timestamptz NOT NULL,
        size_bytes    bigint NOT NULL CHECK (size_bytes >= 0),
        status        text NOT NULL DEFAULT 'unknown'
          CHECK (status IN ('recording','complete','incomplete','unknown')),
        duration_ms   bigint CHECK (duration_ms > 0),
        width         integer CHECK (width > 0),
        height        integer CHECK (height > 0),
        -- Sesión de emisión que la escribió. Sin clave ajena: la grabación sobrevive al historial de emisiones.
        session_id    uuid,
        protected     boolean NOT NULL DEFAULT false,
        protected_at  timestamptz,
        protected_by  uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at    timestamptz NOT NULL DEFAULT now(),
        -- El fichero ya no está: borrado a mano, por la limpieza (edad o tamaño) o desaparecido.
        deleted_at    timestamptz,
        delete_reason text CHECK (delete_reason IN ('manual','age','size','missing')),
        CHECK ((deleted_at IS NULL) = (delete_reason IS NULL)),
        CHECK (protected = (protected_at IS NOT NULL))
      );
      CREATE INDEX streaming_recordings_list ON streaming_recordings (started_at DESC, id DESC) WHERE deleted_at IS NULL;

      -- El turno para proteger, borrar y limpiar: una fila. Caduca solo, por si quien lo tiene se muere.
      CREATE TABLE streaming_recordings_turn (
        id         integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        holder     uuid,
        busy_until timestamptz NOT NULL DEFAULT '-infinity'
      );
      INSERT INTO streaming_recordings_turn (id) VALUES (1);
    `);
  },
  async rollbackLoss(db) {
    const { rows } = await db.raw("SELECT count(*)::int AS n FROM streaming_recordings WHERE protected");
    return rows[0].n === 0 ? null : `dejaría sin protección frente a la limpieza ${rows[0].n} grabaciones`;
  },
  async down(db) {
    await db.raw(`DROP TABLE streaming_recordings_turn; DROP TABLE streaming_recordings`);
  },
};
