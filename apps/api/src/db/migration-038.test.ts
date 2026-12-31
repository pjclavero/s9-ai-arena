/**
 * TD-041 · Migración 038_team_invitations contra PostgreSQL REAL:
 *  [MIG038_APLICADA]        una por correo y equipo, en minúsculas y con huella; se va con el equipo, no con quien invitó;
 *  [MIG038_CODIGO_ANTERIOR] una invitación sin aceptar no da acceso a nada: no hay membresía;
 *  [MIG038_VUELTA_ATRAS]    rollback por nombre (se van las invitaciones, no los miembros) y se reaplica.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startTestDb, type TestDbHandle } from "../testing/test-db.js";
import { NAMED_ROLLBACK_ALLOWED, migrateNamed, rollbackNamed } from "./migrations.js";

let h: TestDbHandle;
const NAME = "038_team_invitations";
const HASH = "a".repeat(64);
let captain: string;
let team: string;

const insert = (extra: Record<string, unknown> = {}) =>
  h
    .db("team_invitations")
    .insert({ team_id: team, email: "i@example.test", code_hash: HASH, expires_at: new Date(), ...extra })
    .then(
      () => "admitido",
      (e: { code?: string }) => e.code,
    );

beforeAll(async () => {
  h = await startTestDb();
}, 120_000);
afterAll(async () => {
  await h.stop();
});
beforeEach(async () => {
  await h.db("teams").delete();
  await h.db("users").delete();
  [{ id: captain }] = await h
    .db("users")
    .insert({ email: "c@example.test", password_hash: "x", display_name: "C" })
    .returning("id");
  [{ id: team }] = await h.db("teams").insert({ name: "Equipo", captain_id: captain }).returning("id");
  await h.db("team_members").insert({ team_id: team, user_id: captain, role: "captain" });
});

describe("migración 038_team_invitations", () => {
  it("[MIG038_APLICADA] restricciones de la tabla", async () => {
    expect(await insert()).toBe("admitido");
    expect(await insert()).toBe("23505");
    expect(await insert({ email: "Mayusculas@example.test" })).toBe("23514");
    expect(await insert({ email: "a@example.test", code_hash: "codigo-en-claro" })).toBe("23514");
    expect(await insert({ email: "b@example.test", expires_at: null })).toBe("23502");
    // Quien invitó puede desaparecer sin llevarse la invitación; el equipo se la lleva.
    const [{ id: other }] = await h
      .db("users")
      .insert({ email: "o@example.test", password_hash: "x", display_name: "O" })
      .returning("id");
    expect(await insert({ email: "d@example.test", invited_by: other })).toBe("admitido");
    await h.db("users").where({ id: other }).delete();
    const kept = await h.db("team_invitations").where({ email: "d@example.test" }).first();
    expect(kept.invited_by).toBeNull();
    await h.db("teams").where({ id: team }).delete();
    expect(await h.db("team_invitations").select("id")).toEqual([]);
  });

  it("[MIG038_CODIGO_ANTERIOR] invitar no toca la membresía, que es lo único que lee el código anterior", async () => {
    expect(await insert()).toBe("admitido");
    expect(await h.db("team_members").where({ team_id: team }).select("user_id")).toEqual([{ user_id: captain }]);
  });

  it("[MIG038_VUELTA_ATRAS] se deshace por nombre, los miembros siguen, y se reaplica", async () => {
    expect(NAMED_ROLLBACK_ALLOWED).toContain(NAME);
    expect(await insert()).toBe("admitido");
    await rollbackNamed(h.db, NAME);
    expect(await h.db.schema.hasTable("team_invitations")).toBe(false);
    expect(await h.db("team_members").where({ team_id: team }).select("user_id")).toEqual([{ user_id: captain }]);
    await migrateNamed(h.db, NAME);
    expect(await h.db("team_invitations").select("id")).toEqual([]);
    expect(await insert()).toBe("admitido");
  });
});
