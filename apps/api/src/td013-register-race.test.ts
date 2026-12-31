/**
 * TD-013 · Registrar el mismo correo dos veces a la vez (doble clic): una cuenta, y el 409 de siempre para el resto.
 *
 * La carrera se FUERZA: todas las peticiones esperan a que las demás hayan pasado la comprobación «¿existe ya?» y estén
 * calculando la huella de la contraseña. Así todas intentan insertar y decide la restricción única de `users.email`.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { randomUUID } from "node:crypto";
import { startTestDb, type TestDbHandle } from "./testing/test-db.js";
import { seedDev } from "./db/seeds/dev.js";
import { createApp } from "./app.js";

/** Barrera: nadie sigue hasta que han llegado `size` peticiones al cálculo de la huella. */
const barrier = vi.hoisted(() => ({ size: 0, waiting: [] as (() => void)[] }));
vi.mock("./auth/passwords.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./auth/passwords.js")>();
  return {
    ...real,
    hashPassword: async (plain: string) => {
      if (barrier.size > 0) {
        await new Promise<void>((resolve) => {
          barrier.waiting.push(resolve);
          if (barrier.waiting.length === barrier.size) for (const go of barrier.waiting.splice(0)) go();
        });
      }
      return real.hashPassword(plain);
    },
  };
});

const PASSWORD = `clave-${randomUUID()}`;
let h: TestDbHandle;
let app: Express;

const signUp = (email: string) =>
  request(app).post("/auth/register").send({ email, password: PASSWORD, displayName: "Doble clic" });

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  app = createApp({ db: h.db, registerLimiter: { hit: () => true } });
}, 180_000);
afterAll(async () => {
  await h.stop();
});

describe("TD-013 · registro simultáneo con el mismo correo", () => {
  it("TD013_REGISTER: una 201 y el resto 409, idéntico al de un correo ya registrado; nunca 500", async () => {
    const email = `td013-${randomUUID().slice(0, 8)}@example.test`;
    const n = 4;
    barrier.size = n;
    let all: Awaited<ReturnType<typeof signUp>>[];
    try {
      // También con mayúsculas: es el mismo correo.
      all = await Promise.all(Array.from({ length: n }, (_, i) => signUp(i % 2 ? email.toUpperCase() : email)));
    } finally {
      barrier.size = 0;
    }
    expect(all.map((r) => r.status).sort()).toEqual([201, 409, 409, 409]);
    expect(await h.db("users").where({ email })).toHaveLength(1);

    // No revela nada nuevo: el cuerpo es el mismo que el del camino sin carrera.
    const later = await signUp(email);
    expect(later.status).toBe(409);
    const known = { ...later.body, correlationId: null };
    expect(known.error).toBe("email_taken");
    for (const r of all.filter((x) => x.status === 409)) expect({ ...r.body, correlationId: null }).toEqual(known);
  });
});
