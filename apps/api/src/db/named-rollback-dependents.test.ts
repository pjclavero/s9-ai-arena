/**
 * V1 deploy-prep (R-09) · Guarda de `rollbackNamed` frente a migraciones POSTERIORES que dependen de la revertida.
 *
 * Defecto: `rollback:name 024_replay_artifacts` con la 028 aplicada hacía `DROP TABLE replay_artifacts`, que se
 * llevaba la columna `trash_moved_at` de la 028, y `knex_migrations` seguía dando la 028 por aplicada: al volver a
 * migrar, la 024 renacía SIN esa columna y nada lo detectaba. Lo mismo pasaba con la 017 y la 020
 * (`streaming_credentials.sealed_backup`).
 *
 * Diseño: la guarda consulta una tabla DECLARADA (`NAMED_ROLLBACK_DEPENDENTS`) y este test la RECALCULA desde el SQL
 * de cada `up` (tablas que crea cada migración de la lista cerrada y menciones posteriores a esas tablas): si una
 * migración nueva toca una tabla de otra de la lista sin declararse, se pone en rojo. Sin base de datos: la guarda se
 * ejerce con un `db` falso que registra si se llegó a llamar a `migrate.down`.
 */
import { describe, expect, it } from "vitest";
import type { Knex } from "knex";
import {
  MIGRATIONS,
  NAMED_ROLLBACK_ALLOWED,
  NAMED_ROLLBACK_DEPENDENTS,
  rollbackNamed,
  type Migration,
} from "./migrations.js";

/** Tablas que crea el `up` de una migración (SQL crudo o constructor de knex). */
function createdTables(m: Migration): string[] {
  const src = m.up.toString();
  const out = new Set<string>();
  for (const r of src.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?"?([a-z_][a-z0-9_]*)"?/gi)) out.add(r[1]);
  for (const r of src.matchAll(/createTable(?:IfNotExists)?\(\s*["'`]([a-z_][a-z0-9_]*)["'`]/g)) out.add(r[1]);
  return [...out].sort();
}

/** Recalcula las dependencias: para cada migración de la lista, las posteriores cuyo `up` menciona sus tablas. */
function deriveDependents(migrations: readonly Migration[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  migrations.forEach((a, i) => {
    if (!NAMED_ROLLBACK_ALLOWED.includes(a.name)) return;
    const own = createdTables(a);
    if (own.length === 0) return;
    const deps = migrations
      .slice(i + 1)
      .filter((b) => own.some((t) => new RegExp(`\\b${t}\\b`).test(b.up.toString())))
      .map((b) => b.name);
    if (deps.length > 0) out[a.name] = deps;
  });
  return out;
}

/** `db` falso: `knex_migrations` devuelve `applied`; `migrate.down` registra la llamada. */
function fakeDb(applied: string[]) {
  const downs: unknown[] = [];
  const db = Object.assign(
    (table: string) => {
      if (table !== "knex_migrations") throw new Error(`tabla inesperada ${table}`);
      return { select: async () => applied.map((name) => ({ name })) };
    },
    {
      migrate: {
        down: async (cfg: unknown) => {
          downs.push(cfg);
        },
      },
    },
  );
  return { db: db as unknown as Knex, downs };
}

const ALL = MIGRATIONS.map((m) => m.name);
const asPlain = (r: Readonly<Record<string, readonly string[]>>) =>
  Object.fromEntries(Object.entries(r).map(([k, v]) => [k, [...v]]));

describe("R-09 · dependencias de la vuelta atrás por nombre", () => {
  it("[R09-extractor-ve-sql] el extractor ve las tablas que crean la 017, la 024 y la 028", () => {
    const by = (n: string) => MIGRATIONS.find((m) => m.name === n)!;
    expect(createdTables(by("017_streaming_admin"))).toEqual([
      "streaming_credentials",
      "streaming_sessions",
      "streaming_settings",
    ]);
    expect(createdTables(by("024_replay_artifacts"))).toEqual(["replay_artifacts"]);
    expect(createdTables(by("028_replay_janitor"))).toEqual(["replay_cleanup_plans", "replay_janitor_state"]);
  });

  it("[R09-derivacion-exacta] NAMED_ROLLBACK_DEPENDENTS coincide EXACTAMENTE con lo que se deriva del SQL", () => {
    expect(asPlain(NAMED_ROLLBACK_DEPENDENTS)).toEqual(deriveDependents(MIGRATIONS));
    expect(NAMED_ROLLBACK_DEPENDENTS["024_replay_artifacts"]).toContain("028_replay_janitor");
    // V1 REPLAYS PR-7 (R357-03) · la 030 también altera replay_artifacts.
    expect(NAMED_ROLLBACK_DEPENDENTS["024_replay_artifacts"]).toContain("030_replay_admin_actions");
    expect(Object.isFrozen(NAMED_ROLLBACK_DEPENDENTS)).toBe(true);
  });

  it("[R09-control-negativo] una migración posterior SIMULADA que altera replay_artifacts se detecta", () => {
    const later: Migration = {
      name: "999_r09_simulada",
      async up(db) {
        await db.raw(`ALTER TABLE replay_artifacts ADD COLUMN r09_simulada text`);
      },
      async down(db) {
        await db.raw(`ALTER TABLE replay_artifacts DROP COLUMN r09_simulada`);
      },
    };
    const derived = deriveDependents([...MIGRATIONS, later]);
    expect(derived["024_replay_artifacts"]).toEqual([
      "028_replay_janitor",
      "030_replay_admin_actions",
      "999_r09_simulada",
    ]);
    expect(asPlain(NAMED_ROLLBACK_DEPENDENTS)).not.toEqual(derived);
  });

  it("[R09-dependientes-validas] cada dependiente existe, va DESPUÉS y su base está en la lista cerrada", () => {
    for (const [base, deps] of Object.entries(NAMED_ROLLBACK_DEPENDENTS)) {
      expect(NAMED_ROLLBACK_ALLOWED).toContain(base);
      for (const d of deps) {
        expect(ALL).toContain(d);
        expect(ALL.indexOf(d)).toBeGreaterThan(ALL.indexOf(base));
      }
    }
  });

  it("[R09-guarda-024-con-028] rollbackNamed('024_replay_artifacts') con la 028 aplicada se RECHAZA sin tocar nada", async () => {
    const { db, downs } = fakeDb(ALL);
    await expect(rollbackNamed(db, "024_replay_artifacts")).rejects.toThrow(
      /024_replay_artifacts no se puede revertir por nombre mientras esté aplicada 028_replay_janitor/,
    );
    expect(downs).toHaveLength(0);
  });

  it("[R09-guarda-017-con-020] rollbackNamed('017_streaming_admin') con la 020 aplicada se RECHAZA sin tocar nada", async () => {
    const { db, downs } = fakeDb(ALL);
    await expect(rollbackNamed(db, "017_streaming_admin")).rejects.toThrow(
      /017_streaming_admin no se puede revertir por nombre mientras esté aplicada 020_streaming_ingests/,
    );
    expect(downs).toHaveLength(0);
  });

  it("[R357-guarda-024-con-030] con la 030 aplicada (y sin la 028), la 024 TAMBIÉN se rechaza", async () => {
    const { db, downs } = fakeDb(ALL.filter((n) => n !== "028_replay_janitor"));
    await expect(rollbackNamed(db, "024_replay_artifacts")).rejects.toThrow(
      /024_replay_artifacts no se puede revertir por nombre mientras esté aplicada 030_replay_admin_actions/,
    );
    expect(downs).toHaveLength(0);
  });

  it("[R09-guarda-deja-pasar] sin las posteriores aplicadas, la 024 se revierte (y una sin dependientes, siempre)", async () => {
    const sin028 = fakeDb(ALL.filter((n) => n !== "028_replay_janitor" && n !== "030_replay_admin_actions"));
    await rollbackNamed(sin028.db, "024_replay_artifacts");
    expect(sin028.downs).toHaveLength(1);
    expect(sin028.downs[0]).toMatchObject({ name: "024_replay_artifacts" });
    const todo = fakeDb(ALL);
    await rollbackNamed(todo.db, "028_replay_janitor");
    expect(todo.downs).toHaveLength(1);
    expect(todo.downs[0]).toMatchObject({ name: "028_replay_janitor" });
  });
});
