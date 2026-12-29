/**
 * W-20 · Límite vigente de `limits.*`, leído de la BD cada vez que se cuenta: un cambio vale para la petición siguiente
 * y es el mismo en todas las réplicas. Sin valor guardado, o si no se entiende, el de fábrica.
 */
import type { Db } from "../db/connection.js";
import { storedSetting } from "./registration.js";

export const limitFrom =
  (db: Db, key: string): (() => Promise<number>) =>
  async () =>
    Number((await storedSetting(db, key)).value);
