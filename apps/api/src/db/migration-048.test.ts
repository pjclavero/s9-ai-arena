/** MB-045 · Migración 048: no toca nada de lo anterior y no se deshace si dejaría vídeos sin protección. */
import { afterAll, beforeAll, expect, it } from "vitest";
import { startTestDb, type TestDbHandle } from "../testing/test-db.js";
import { migrateNamed, NAMED_ROLLBACK_ALLOWED, rollbackNamed } from "./migrations.js";

const NAME = "048_streaming_recordings";
const FILE = "broadcast-2026-10-01T10-00-00-000Z.mp4";
let h: TestDbHandle;
beforeAll(async () => {
  h = await startTestDb();
}, 120_000);
afterAll(() => h?.stop());

const row = (over: object = {}) => ({
  file_name: FILE,
  started_at: "2026-10-01T10:00:00Z",
  modified_at: "2026-10-01T10:00:04Z",
  size_bytes: 10,
  ...over,
});
/** Todo el esquema salvo las tablas nuevas. */
const schema = async () =>
  (
    await h.db.raw(`SELECT table_name, column_name, data_type, is_nullable, column_default
      FROM information_schema.columns WHERE table_schema = 'public' AND table_name NOT LIKE 'streaming\\_recordings%'
      ORDER BY 1, 2`)
  ).rows;

it("[MIG048_REGLAS] sólo nombres de grabación, sin duplicados, y sin estados a medias", async () => {
  const t = () => h.db("streaming_recordings");
  for (const file_name of ["../x.mp4", "notas.mp4", `${FILE}.bak`, `a/${FILE}`]) {
    await expect(t().insert(row({ file_name })), file_name).rejects.toThrow(/check/i);
  }
  await expect(t().insert(row({ protected: true }))).rejects.toThrow(/check/i);
  await expect(t().insert(row({ deleted_at: new Date() }))).rejects.toThrow(/check/i);
  await t().insert(row());
  await expect(t().insert(row())).rejects.toThrow(/unique|duplicad/i);
  expect(await t().first()).toMatchObject({ status: "unknown", protected: false, duration_ms: null, session_id: null });
});

it("[MIG048_VUELTA_ATRAS] se niega con algo protegido; sin protegidas, va y vuelve sin tocar lo demás", async () => {
  expect(NAMED_ROLLBACK_ALLOWED).toContain(NAME);
  const before = await schema();
  await h.db("streaming_recordings").update({ protected: true, protected_at: new Date() });
  await expect(rollbackNamed(h.db, NAME)).rejects.toThrow(/sin protección/);
  expect(await h.db("streaming_recordings").select()).toHaveLength(1);
  await h.db("streaming_recordings").update({ protected: false, protected_at: null });
  await rollbackNamed(h.db, NAME);
  expect(await h.db.schema.hasTable("streaming_recordings")).toBe(false);
  expect(await h.db.schema.hasTable("streaming_recordings_turn")).toBe(false);
  await migrateNamed(h.db, NAME);
  expect(await schema()).toEqual(before);
  expect(await h.db("streaming_recordings").select()).toEqual([]);
});
