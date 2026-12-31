/**
 * TD-013 · Crear o renombrar un equipo con un nombre que otra petición está ocupando en ese momento.
 *
 * La carrera se FUERZA: una transacción sin confirmar ya tiene el nombre. La petición no la ve al comprobar, se queda
 * esperando en la restricción única y, al confirmarse la otra, pierde. Tiene que ser el 409 de siempre, nunca un 500.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { randomUUID } from "node:crypto";
import { startTestDb, type TestDbHandle } from "./testing/test-db.js";
import { seedDev, DEV_USERS } from "./db/seeds/dev.js";
import { tokenFor } from "./testing/helpers.js";
import { createApp } from "./app.js";

let h: TestDbHandle;
let app: Express;
let token: string;
let userId: string;

const freshName = () => `td013-${randomUUID().slice(0, 8)}`;
const auth = () => ({ Authorization: `Bearer ${token}` });
const create = (name: string) => request(app).post("/teams").set(auth()).send({ name });
const rename = (id: string, name: string) => request(app).patch(`/teams/${id}`).set(auth()).send({ name });

/** Espera a que alguna consulta de esta base de datos esté parada en un cerrojo. */
async function someoneIsBlocked(): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const waiting = await h
      .db("pg_stat_activity")
      .whereRaw("datname = current_database() AND wait_event_type = 'Lock'")
      .first("pid");
    if (waiting) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("la petición no llegó a esperar: la carrera no se ha forzado");
}

/** Lanza `send` con el nombre ocupado por una transacción abierta, que se confirma cuando la petición ya espera. */
async function loseTheRace<T>(name: string, send: () => PromiseLike<T>): Promise<T> {
  const trx = await h.db.transaction();
  try {
    await trx("teams").insert({ name, captain_id: userId });
    const pending = Promise.resolve(send());
    await someoneIsBlocked();
    await trx.commit();
    return await pending;
  } finally {
    if (!trx.isCompleted()) await trx.rollback();
  }
}

beforeAll(async () => {
  h = await startTestDb();
  await seedDev(h.db);
  app = createApp({ db: h.db });
  token = await tokenFor(h.db, DEV_USERS.developer);
  userId = (await h.db("users").where({ email: DEV_USERS.developer }).first()).id;
}, 180_000);
afterAll(async () => {
  await h.stop();
});

describe("TD-013 · nombre de equipo ocupado a la vez", () => {
  it("TD013_TEAM_CREATE: 409 team_name_taken, igual que sin carrera, y un solo equipo", async () => {
    const name = freshName();
    const lost = await loseTheRace(name, () => create(name));
    const later = await create(name);
    expect(later.status).toBe(409);
    expect(later.body.error).toBe("team_name_taken");
    expect(lost.status, JSON.stringify(lost.body)).toBe(409);
    expect({ ...lost.body, correlationId: null }).toEqual({ ...later.body, correlationId: null });
    expect(await h.db("teams").where({ name })).toHaveLength(1);
  });

  it("TD013_TEAM_RENAME: 409 team_name_taken y el equipo conserva su nombre", async () => {
    const before = freshName();
    const mine = await create(before);
    expect(mine.status, JSON.stringify(mine.body)).toBe(201);
    const wanted = freshName();
    const lost = await loseTheRace(wanted, () => rename(mine.body.id, wanted));
    expect(lost.status, JSON.stringify(lost.body)).toBe(409);
    expect(lost.body.error).toBe("team_name_taken");
    expect((await h.db("teams").where({ id: mine.body.id }).first()).name).toBe(before);
  });
});
