/**
 * Lote D · Migración 037_pending_accounts contra PostgreSQL REAL:
 *  [MIG037_APLICADA]        correo único y en minúsculas; huella y caducidad van juntas (sin huella = revocado);
 *  [MIG037_CODIGO_ANTERIOR] una cuenta pendiente no está en `users`: con el código anterior no puede entrar ni
 *                           recuperar la contraseña, y volver a él no obliga a deshacer la migración;
 *  [MIG037_VUELTA_ATRAS]    rollback por nombre (se van las pendientes, no las activadas) y se reaplica.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startTestDb, type TestDbHandle } from "../testing/test-db.js";
import { NAMED_ROLLBACK_ALLOWED, migrateNamed, rollbackNamed } from "./migrations.js";

let h: TestDbHandle;
const NAME = "037_pending_accounts";
const EMAIL = "pendiente@example.test";
const row = (extra: Record<string, unknown> = {}) => ({ email: EMAIL, display_name: "Pendiente", ...extra });
const insert = (extra: Record<string, unknown> = {}) =>
  h
    .db("pending_accounts")
    .insert(row(extra))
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
  await h.db("pending_accounts").delete();
});

describe("migración 037_pending_accounts", () => {
  it("[MIG037_APLICADA] restricciones de la tabla", async () => {
    expect(await insert()).toBe("admitido");
    expect(await insert()).toBe("23505");
    expect(await insert({ email: "Mayusculas@example.test" })).toBe("23514");
    expect(await insert({ email: "a@example.test", display_name: "" })).toBe("23514");
    expect(await insert({ email: "b@example.test", token_hash: "huella" })).toBe("23514");
    expect(await insert({ email: "c@example.test", link_expires_at: new Date() })).toBe("23514");
    const link = { token_hash: "huella", link_expires_at: new Date() };
    expect(await insert({ email: "d@example.test", ...link })).toBe("admitido");
    expect(await insert({ email: "e@example.test", ...link })).toBe("23505");
  });

  it("[MIG037_CODIGO_ANTERIOR] una pendiente no existe para nada que lea `users`", async () => {
    expect(await insert({ token_hash: "huella", link_expires_at: new Date(Date.now() + 3600e3) })).toBe("admitido");
    // El acceso, la recuperación y los roles del código anterior parten SIEMPRE de una fila de `users`.
    expect(await h.db("users").where({ email: EMAIL }).first()).toBeUndefined();
  });

  it("[MIG037_VUELTA_ATRAS] se deshace por nombre, las cuentas activadas siguen, y se reaplica", async () => {
    expect(NAMED_ROLLBACK_ALLOWED).toContain(NAME);
    await h.db("users").insert({ email: "activada@example.test", password_hash: "x", display_name: "Activada" });
    expect(await insert()).toBe("admitido");
    await rollbackNamed(h.db, NAME);
    expect(await h.db.schema.hasTable("pending_accounts")).toBe(false);
    expect(await h.db("users").where({ email: "activada@example.test" }).first()).toBeTruthy();
    await migrateNamed(h.db, NAME);
    expect(await h.db("pending_accounts").select("id")).toEqual([]);
    expect(await insert()).toBe("admitido");
  });
});
