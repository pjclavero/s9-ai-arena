import { describe, expect, it } from "vitest";
import { canonicalHashInput, COMPETITION_ERRORS, countsForOfficial, V1_DEFAULTS, versionSubject } from "./contracts.js";
import { EXAMPLES, IDS, V1_SCORING } from "./examples.js";
import { parseRosterPolicy } from "./lineup.js";

describe("contratos de competición", () => {
  it("sólo un torneo oficial, con batalla oficial y fuera de borrador, mueve clasificaciones", () => {
    const base = { purpose: "official", battleOfficial: true, tournamentState: "running" } as const;
    expect(countsForOfficial(base)).toBe(true);
    expect(countsForOfficial({ ...base, purpose: "friendly" })).toBe(false);
    expect(countsForOfficial({ ...base, purpose: "test" })).toBe(false);
    expect(countsForOfficial({ ...base, battleOfficial: false })).toBe(false);
    expect(countsForOfficial({ ...base, tournamentState: "draft" })).toBe(false);
    expect(countsForOfficial({ ...base, reverted: false, sportingResult: true })).toBe(true);
    expect(countsForOfficial({ ...base, reverted: true })).toBe(false);
    expect(countsForOfficial({ ...base, sportingResult: false })).toBe(false);
  });

  it("la huella no depende del orden de las claves ni de los campos ausentes, pero sí del orden de las listas", () => {
    expect(canonicalHashInput({ b: 1, a: { d: undefined, c: [1, 2] } })).toBe(
      canonicalHashInput({ a: { c: [1, 2] }, b: 1 }),
    );
    expect(canonicalHashInput([1, 2])).not.toBe(canonicalHashInput([2, 1]));
    expect(() => canonicalHashInput({ x: Number.NaN })).toThrow();
  });

  it("sin el equipo dueño, cada puerto responde null: comportamiento de V1", async () => {
    expect(await V1_DEFAULTS.frozenRules(null, IDS.tournament1)).toBeNull();
    expect(await V1_DEFAULTS.lockedLineup(null, IDS.match, IDS.teamRed)).toBeNull();
    expect(await V1_DEFAULTS.memoryPolicy(null, IDS.tournament1)).toBeNull();
  });

  it("la política de plantilla del contrato es la que se guarda, con todos sus campos", () => {
    expect(parseRosterPolicy(EXAMPLES.roster as unknown as Record<string, unknown>, 4)).toEqual({
      policy: EXAMPLES.roster,
      errors: [],
    });
    expect(COMPETITION_ERRORS).toMatchObject({ version_conflict: 409, lineup_presets_limit: 409 });
  });

  it("los ejemplos encajan entre sí y conservan los valores de V1", () => {
    expect(EXAMPLES.lineup.starters).toHaveLength(EXAMPLES.roster.starters);
    expect(EXAMPLES.formation.slots.map((s) => s.slot)).toEqual(EXAMPLES.lineup.starters.map((s) => s.slot));
    expect([EXAMPLES.profile.initial, EXAMPLES.profile.k]).toEqual([1000, 24]);
    expect(V1_SCORING.perMatch).toMatchObject({ win: 3, draw: 1, loss: 0 });
    expect(EXAMPLES.memoryOff.enabled).toBe(false);
    expect(versionSubject({ botId: "b", version: 2 })).toBe("b@2");
  });
});
