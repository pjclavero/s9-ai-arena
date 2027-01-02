/** v1x:D · Reglas puras de la plantilla y de la alineación. */
import { describe, expect, it } from "vitest";
import type { RosterPolicy } from "./contracts.js";
import { EXAMPLES, IDS } from "./examples.js";
import {
  componentOpen,
  countChanges,
  defaultFrozenAfterClose,
  matchTimes,
  parseRosterPolicy,
  resolveLineup,
  updateBlockers,
  validateLineup,
  type LineupChoice,
  type RosterBot,
} from "./lineup.js";

const [A, B, C, D, R1, R2] = IDS.redBots;
const v = (botId: string, version = 1) => ({ botId, version });
const choice = (starters: string[], reserves: string[] = []): LineupChoice => ({
  starters: starters.map((id, i) => ({ slot: i + 1, bot: v(id) })),
  reserves: reserves.map((id) => v(id)),
});
const ids = (c: LineupChoice) => c.starters.map((s) => s.bot.botId);
const out =
  (...missing: string[]) =>
  (r: { botId: string }) =>
    missing.includes(r.botId) ? "version_not_playable" : null;

const NOW = new Date("2027-01-10T10:00:00Z");
const FIRST = "2027-01-10T12:00:00Z";
const ok = (raw: Record<string, unknown>): RosterPolicy => {
  const r = parseRosterPolicy(
    { maxReserves: 2, lockMinutesBefore: 10, firstMatchAt: FIRST, roundIntervalMinutes: 60, ...raw },
    4,
  );
  expect(r.errors).toEqual([]);
  return r.policy!;
};
const errorsOf = (raw: unknown) => parseRosterPolicy(raw, 4).errors.join(" · ");

describe("política de plantilla", () => {
  it("el ejemplo del contrato vale y cada tipo fija lo que puede preparar el capitán", () => {
    expect(ok({ ...EXAMPLES.roster })).toMatchObject({ policy: "closed", scope: "default_only", starters: 4 });
    expect(ok({ policy: "evolving", allow: { code: true } }).scope).toBe("any_match");
    expect(ok({ policy: "per_round", allow: { weapons: true } }).scope).toBe("next_round");
    expect(ok({ policy: "strategic" }).scope).toBe("any_match");
    expect(ok({ policy: "custom", scope: "next_round", allow: { chassis: true } }).scope).toBe("next_round");
  });

  it("los titulares salen de las reglas del torneo, nunca de lo que se envía", () => {
    expect(ok({ policy: "closed", starters: 9 }).starters).toBe(4);
  });

  it("rechaza lo incoherente y lo dice todo a la vez", () => {
    expect(errorsOf(null)).toMatch(/forma esperada/);
    expect(errorsOf({ policy: "closed", allow: { code: true } })).toMatch(/no se actualizan/);
    expect(errorsOf({ policy: "strategic", allow: { weapons: true }, firstMatchAt: FIRST })).toMatch(
      /no se actualizan/,
    );
    expect(errorsOf({ policy: "evolving", firstMatchAt: FIRST })).toMatch(/al menos una parte/);
    expect(errorsOf({ policy: "custom", firstMatchAt: FIRST })).toMatch(/qué puede preparar/);
    expect(errorsOf({ policy: "strategic" })).toMatch(/fecha del primero/);
    expect(errorsOf({ policy: "per_round", firstMatchAt: FIRST })).toMatch(/minutos entre jornadas/);
    const many = parseRosterPolicy({ policy: "x", maxReserves: -1, maxChanges: 1.5, reveal: "ya" }, 4).errors;
    expect(many).toHaveLength(4);
  });

  it("un periodo mal escrito, al revés o de una parte que no se actualiza se rechaza", () => {
    const base = { policy: "evolving", firstMatchAt: FIRST, allow: { code: true } };
    expect(errorsOf({ ...base, windows: { code: { from: "mañana" } } })).toMatch(/no son válidas/);
    expect(errorsOf({ ...base, windows: { code: { from: FIRST, until: "2027-01-01T00:00:00Z" } } })).toMatch(
      /antes de empezar/,
    );
    expect(errorsOf({ ...base, windows: { armas: {}, weapons: { from: FIRST } } })).toMatch(/no se permite/);
  });

  it("la alineación por defecto se congela al cerrar si sólo cuenta ella o si hay límite de cambios", () => {
    expect(defaultFrozenAfterClose(ok({ policy: "closed" }))).toBe(true);
    expect(defaultFrozenAfterClose(ok({ policy: "strategic", maxChanges: 1 }))).toBe(true);
    expect(defaultFrozenAfterClose(ok({ policy: "strategic" }))).toBe(false);
  });
});

describe("actualización por partes", () => {
  const base = { code: "c1", chassis: "h1", weapons: "w1", equipment: "e1" };
  const p = ok({
    policy: "evolving",
    allow: { code: true, weapons: true },
    windows: { code: { from: "2027-01-10T09:00:00Z", until: "2027-01-10T11:00:00Z" } },
  });

  it("el periodo incluye su inicio y excluye su final", () => {
    expect(componentOpen(p, "code", new Date("2027-01-10T09:00:00Z"))).toBe(true);
    expect(componentOpen(p, "code", new Date("2027-01-10T08:59:59Z"))).toBe(false);
    expect(componentOpen(p, "code", new Date("2027-01-10T11:00:00Z"))).toBe(false);
    expect(componentOpen(p, "weapons", new Date("2030-01-01T00:00:00Z"))).toBe(true);
    expect(componentOpen(p, "chassis", NOW)).toBe(false);
  });

  it("sólo pasan las partes abiertas; un cambio ya admitido no estorba al siguiente", () => {
    const late = new Date("2027-01-11T00:00:00Z");
    expect(updateBlockers(p, [base], { ...base, code: "c2" }, NOW)).toEqual([]);
    expect(updateBlockers(p, [base], { ...base, code: "c2", chassis: "h2" }, NOW)).toEqual(["chassis"]);
    expect(updateBlockers(p, [base], { ...base, code: "c2" }, late)).toEqual(["code"]);
    const v2 = { ...base, code: "c2" };
    expect(updateBlockers(p, [base, v2], { ...v2, weapons: "w2" }, late)).toEqual([]);
  });
});

describe("validación de lo que guarda el capitán", () => {
  const p = { starters: 4, maxReserves: 2, maxChanges: 1 };
  const roster: RosterBot[] = [A, B, C, D, R1, R2].map((botId) => ({
    botId,
    versions: [{ version: 1, unavailable: botId === R2 ? "over_budget" : null }],
  }));
  const codes = (c: LineupChoice, base?: LineupChoice) => validateLineup(p, roster, c, base).map((i) => i.code);

  it("acepta una alineación completa con suplentes en orden", () => {
    expect(codes(choice([A, B, C, D], [R1]))).toEqual([]);
  });
  it("rechaza puestos que faltan o se repiten, bots repetidos, ajenos o que no pueden jugar", () => {
    expect(codes(choice([A, B, C]))).toEqual(["slots"]);
    const twice = choice([A, B, C, D]);
    twice.starters[3].slot = 1;
    expect(codes(twice)).toEqual(["slots"]);
    expect(codes(choice([A, B, C, D], [A]))).toEqual(["repeated_bot"]);
    expect(codes(choice([A, B, C, IDS.blueBots[0]]))).toEqual(["not_in_roster"]);
    expect(codes(choice([A, B, C, R2]))).toEqual(["bot_unavailable"]);
    const other = choice([A, B, C, D]);
    other.starters[0].bot.version = 7;
    expect(codes(other)).toEqual(["version_not_admitted"]);
    expect(validateLineup({ ...p, maxReserves: 0 }, roster, choice([A, B, C, D], [R1]))[0].code).toBe(
      "too_many_reserves",
    );
  });
  it("[LIM_ALINEACION] el límite de equipo mira a los titulares, no a los suplentes, y dice por qué", () => {
    const over = (starters: { botId: string }[]) => (starters.some((s) => s.botId === R1) ? "pesa de más" : null);
    const check = (starters: string[], reserves?: string[]) =>
      validateLineup(p, roster, choice(starters, reserves), undefined, over);
    expect(check([A, B, C, D], [R1])).toEqual([]);
    expect(check([A, B, C, R1])).toEqual([{ code: "team_over_limits", message: "pesa de más" }]);
  });
  it("cuenta cambios de bot o de versión respecto a la base, no los de puesto", () => {
    const base = choice([A, B, C, D], [R1]);
    expect(countChanges(base, choice([D, C, B, A]))).toBe(0);
    expect(codes(choice([A, B, C, R1], [D]), base)).toEqual([]);
    expect(countChanges(base, choice([R2, B, C, R1]))).toBe(2);
    const newVersion = choice([A, B, C, D]);
    newVersion.starters[0].bot = v(A, 2);
    expect(countChanges(base, newVersion)).toBe(1);
    const wide = roster.map((b) => ({ ...b, versions: [{ version: 1, unavailable: null }] }));
    expect(validateLineup(p, wide, choice([R2, B, C, R1]), base).map((i) => i.code)).toEqual(["too_many_changes"]);
  });
});

describe("resolución al llegar el plazo", () => {
  const sources = [
    { source: "chosen" as const, choice: choice([A, B, C, R1], [D]) },
    { source: "default" as const, choice: choice([A, B, C, D], [R1, R2]) },
    { source: "entry" as const, choice: choice([A, B, C, D]) },
  ];

  it("usa la elegida si todos pueden jugar", () => {
    const r = resolveLineup(sources, out());
    expect(ids(r)).toEqual([A, B, C, R1]);
    expect(r).toMatchObject({ complete: true, skipped: [], resolution: { source: "chosen", substitutions: [] } });
  });

  it("sustituye en el mismo puesto por el primer suplente disponible, con motivo", () => {
    const r = resolveLineup([sources[1]], out(B, R1));
    expect(ids(r)).toEqual([A, R2, C, D]);
    expect(r.resolution.substitutions).toEqual([{ out: B, in: R2, reason: "version_not_playable" }]);
    expect(r.reserves).toEqual([v(R1)]);
  });

  it("dos bajas consumen dos suplentes distintos, en orden", () => {
    const r = resolveLineup([sources[1]], out(A, C));
    expect(ids(r)).toEqual([R1, B, R2, D]);
    expect(r.reserves).toEqual([]);
  });

  it("si la elegida no llega ni con suplentes, pasa a la siguiente alternativa y dice cuál descartó", () => {
    const r = resolveLineup(sources, out(A, B));
    expect(r.resolution.source).toBe("default");
    expect(ids(r)).toEqual([R1, R2, C, D]);
    expect(r.skipped).toEqual([{ source: "chosen", reason: "not_enough_available_bots" }]);
  });

  it("sin alineación completa no inventa nada: la mejor disponible, con el ausente en su puesto", () => {
    const r = resolveLineup(sources, out(A, B, R1));
    expect(r.complete).toBe(false);
    expect(r.resolution.source).toBe("default");
    expect(ids(r)).toEqual([R2, B, C, D]);
    // A igualdad de ausentes manda la que eligió el capitán.
    expect(resolveLineup(sources, out(A, B, R1, R2)).resolution.source).toBe("chosen");
  });

  it("[LIM_SUPLENTE] no entra el suplente que haría pasar al equipo de sus límites: se prueba el siguiente", () => {
    const heavy = (max: number) => (playing: { botId: string }[]) =>
      playing.reduce((kg, r) => kg + (r.botId === R1 ? 3 : 1), 0) <= max;
    const only = [sources[1]];
    expect(ids(resolveLineup(only, out(B), heavy(6)))).toEqual([A, R1, C, D]); // justo en el límite
    const r = resolveLineup(only, out(B), heavy(5));
    expect(ids(r)).toEqual([A, R2, C, D]);
    expect(r).toMatchObject({ complete: true, reserves: [v(R1)] });
    // Con dos bajas hacen falta los dos: no caben, así que entra uno y queda un hueco.
    const two = resolveLineup(only, out(B, C), heavy(5));
    expect(two.complete).toBe(false);
    expect(ids(two)).toEqual([A, R1, C, D]);
    expect(two.skipped).toEqual([{ source: "default", reason: "team_over_limits" }]);
  });

  it("mismas entradas, mismo resultado; y no toca lo que recibe", () => {
    const before = JSON.stringify(sources);
    expect(resolveLineup(sources, out(A))).toEqual(resolveLineup(sources, out(A)));
    expect(JSON.stringify(sources)).toBe(before);
  });
});

describe("plazos", () => {
  const p = { scope: "any_match" as const, firstMatchAt: FIRST, roundIntervalMinutes: 60, lockMinutesBefore: 10 };
  it("cada jornada a su hora y el bloqueo, antes", () => {
    const r2 = matchTimes(p, 2, NOW);
    expect(r2.startsAt.toISOString()).toBe("2027-01-10T13:00:00.000Z");
    expect(r2.lockAt.toISOString()).toBe("2027-01-10T12:50:00.000Z");
  });
  it("cerrar tarde retrasa todo el calendario: hay margen y se conserva el intervalo", () => {
    for (const firstMatchAt of ["2020-01-01T00:00:00Z", null]) {
      const starts = [1, 2, 3].map((round) => matchTimes({ ...p, firstMatchAt }, round, NOW));
      expect(starts.map((r) => r.lockAt.toISOString().slice(11, 16))).toEqual(["10:10", "11:10", "12:10"]);
    }
    // Sin nada que preparar en cada enfrentamiento, no se espera de más.
    const closed = matchTimes({ ...p, scope: "default_only", firstMatchAt: null }, 1, NOW);
    expect(closed.lockAt).toEqual(NOW);
  });
  it("una jornada que se crea después cuenta desde la anterior, y nunca nace bloqueada", () => {
    const previous = { round: 1, startsAt: new Date("2027-01-10T09:30:00Z") };
    expect(matchTimes(p, 2, NOW, previous).startsAt.toISOString()).toBe("2027-01-10T10:30:00.000Z");
    expect(matchTimes(p, 1, NOW, previous).lockAt.toISOString()).toBe("2027-01-10T10:10:00.000Z");
  });
});
