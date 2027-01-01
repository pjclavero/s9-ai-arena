/**
 * Cierre funcional (REVIEW) — orden estable y numeración única de las migraciones.
 *
 * Al integrar los carriles aparecieron dos `012_*` (`012_a_bot_versioning` y
 * `012_b_battle_claim`). knex ordena por el NOMBRE, así que dos prefijos iguales
 * dejan el orden a merced del sufijo, y un nombre con letra de carril se cuela en
 * la historia de la BD. Este test fija el contrato: prefijo numérico de 3 cifras
 * consecutivo desde 001, nombres únicos, sin letra de carril y la lista en el
 * mismo orden en que knex la aplicará (orden lexicográfico del nombre).
 */
import { describe, expect, it } from "vitest";
import { MIGRATIONS } from "./migrations.js";

describe("MIGRATIONS: numeración y orden", () => {
  const names = MIGRATIONS.map((m) => m.name);

  it("cada nombre es NNN_tema, sin letra de carril", () => {
    for (const n of names) {
      expect(n).toMatch(/^\d{3}_[a-z0-9_]+$/);
      expect(n).not.toMatch(/^\d{3}_[a-d]_/);
    }
  });

  // Huecos RESERVADOS, explícitos y temporales: un número reservado por otro PR abierto
  // puede faltar, pero sólo ése. EQ5e · con `017_streaming_admin` (PR #227) integrada detrás
  // de `018_battle_reverted` (#229) ya no queda ninguno: la numeración vuelve a ser consecutiva.
  // V1 · con la 025 (ADM-3, #347) integrada, la 026 (torneos por invitación) va detrás: sin huecos.
  // V1 REPLAYS PR-6 · la 028 va justo detrás de la 027 (#352); V1 ADM-4 · la 029 justo detrás de la 028; V1 REPLAYS PR-7 · la 030 justo detrás de la 029; V1 ADM-6 · la 031 justo detrás de la 030 (#357): sin huecos.
  // V1 ADM-8 · la 033 (service_heartbeats) va detrás de la 031 (ADM-6, #359). La 032 es un hueco PERMANENTE: estaba
  // reservada para ADM-2/ADM-4b (#356), que entró sin migración. No se reutiliza ni se renumera nada (la historia de la
  // BD ya conoce 031 y 033 en este orden): ninguna migración llevará el 032.
  // v1x · 039 a 044 están repartidas entre los equipos A a F (docs/technical/competition-contracts.md). La rama de
  // integración las quita de aquí: con todas dentro no queda ningún hueco.
  const RESERVED_GAPS = new Set<number>([32, 39, 40, 41, 42, 43, 44]);
  // V1 MOD-WEB · la 034 va detrás de la 033 (ADM-8, #361).
  // V1 ADM-7 · la 035 va detrás de la 034 (#362).

  it("prefijos únicos, consecutivos desde 001 (salvo huecos reservados) y en orden de aplicación", () => {
    const prefixes = names.map((n) => Number(n.slice(0, 3)));
    const expected: number[] = [];
    for (let n = 1; expected.length < prefixes.length; n++) {
      if (RESERVED_GAPS.has(n) && !prefixes.includes(n)) continue;
      expected.push(n);
    }
    expect(prefixes).toEqual(expected);
    expect([...names].sort()).toEqual(names);
    expect(new Set(names).size).toBe(names.length);
  });
});
