/** ADR-026 (#232) · una copia de reglas ya guardada con `sharedTeamVision: true` se sigue leyendo. */
import { describe, expect, it } from "vitest";
import { loadRuleset } from "../../../../packages/game-rules/index.js";
import { BATTLE_RULES_SCHEMA } from "../../../../packages/game-rules/battle-rules.js";
import { rulesOf } from "./battle-rules.js";

describe("copia de reglas guardada antes de rechazar sharedTeamVision", () => {
  it("se lee completa, como objeto y como texto JSON", () => {
    const engineRuleset = { ...loadRuleset("tdm_mvp@1"), sharedTeamVision: true };
    const rules = { schema: BATTLE_RULES_SCHEMA, source: "classic", engineRuleset };
    expect(rulesOf({ rules })?.engineRuleset).toEqual(engineRuleset);
    expect(rulesOf({ rules: JSON.stringify(rules) })?.engineRuleset).toEqual(engineRuleset);
  });
});
