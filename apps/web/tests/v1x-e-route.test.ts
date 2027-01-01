// @vitest-environment jsdom
import { expect, it } from "vitest";
import { matchPanelRoute, matchStaticPanelRoute } from "../src/App.js";

it("la pantalla de formaciones tiene su dirección", () => {
  expect(matchStaticPanelRoute("#/formations")).toBe("formations");
  expect(matchStaticPanelRoute("#/formationsx")).not.toBe("formations");
});

it("los mapas de un torneo tienen la suya, y la ficha sigue en su sitio", () => {
  expect(matchPanelRoute("#/tournaments/t1/maps")).toEqual({ kind: "tournamentMaps", id: "t1" });
  expect(matchPanelRoute("#/tournaments/t1")).toEqual({ kind: "tournament", id: "t1" });
});
