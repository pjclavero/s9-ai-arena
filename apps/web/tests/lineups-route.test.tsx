// @vitest-environment jsdom
/** v1x:D · `#/lineups` llega a su pantalla, con y sin torneo en la dirección. */
import { expect, it } from "vitest";
import { matchStaticPanelRoute } from "../src/App.js";

it("la dirección de alineaciones tiene su pantalla", () => {
  expect(matchStaticPanelRoute("#/lineups")).toBe("lineups");
  expect(matchStaticPanelRoute("#/lineups?tournament=x&team=y")).toBe("lineups");
  expect(matchStaticPanelRoute("#/lineupsx")).not.toBe("lineups");
});
