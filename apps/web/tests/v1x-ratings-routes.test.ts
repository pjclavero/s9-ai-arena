// @vitest-environment jsdom
/** v1x · Las direcciones de las pantallas de Elo llegan a su pantalla y sólo a la suya. */
import { expect, it } from "vitest";
import { matchStaticPanelRoute } from "../src/App.js";

it("#/ratings y #/rating-profiles, con o sin parámetros", () => {
  expect(matchStaticPanelRoute("#/ratings")).toBe("ratings");
  expect(matchStaticPanelRoute("#/ratings?scope=team")).toBe("ratings");
  expect(matchStaticPanelRoute("#/rating-profiles")).toBe("ratingProfiles");
  expect(matchStaticPanelRoute("#/ratingsX")).toBeNull();
});
