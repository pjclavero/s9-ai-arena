// @vitest-environment jsdom
import { expect, it } from "vitest";
import { matchStaticPanelRoute } from "../src/App.js";

it("la pantalla de formaciones tiene su dirección", () => {
  expect(matchStaticPanelRoute("#/formations")).toBe("formations");
  expect(matchStaticPanelRoute("#/formationsx")).not.toBe("formations");
});
