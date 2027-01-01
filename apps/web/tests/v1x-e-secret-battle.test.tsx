// @vitest-environment jsdom
/** Una batalla con mapa secreto llega sin mapa: se dice, no se deja un hueco. */
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { BattleDetailPage } from "../src/pages/BattleDetailPage.js";
import { BattlesPage } from "../src/pages/BattlesPage.js";

const battle = {
  id: "6953a070-0a7f-4b40-887b-ad2c1155acf1",
  status: "scheduled",
  mode: "deathmatch",
  participants: [],
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
function serve(b: object) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const one = new URL(String(url), "http://x").pathname.endsWith(battle.id);
      return new Response(JSON.stringify(one ? b : { items: [b] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }),
  );
}

it("en su ficha y en la lista", async () => {
  serve(battle);
  render(<BattleDetailPage id={battle.id} />);
  expect(await screen.findByText("Secreto hasta que empiece la batalla")).toBeTruthy();
  cleanup();
  render(<BattlesPage />);
  expect(await screen.findByRole("cell", { name: "secreto" })).toBeTruthy();
});

it("anulada antes de empezar, no promete un mapa que ya no llegará", async () => {
  serve({ ...battle, status: "failed", failureKind: "cancelled" });
  render(<BattleDetailPage id={battle.id} />);
  expect(await screen.findByText("Era secreto, y la batalla no llegó a empezar")).toBeTruthy();
  cleanup();
  render(<BattlesPage />);
  await screen.findByTestId("battle-row");
  expect(screen.queryByRole("cell", { name: "secreto" })).toBeNull();
});

it("cuando ya tiene mapa, se ve", async () => {
  serve({ ...battle, mapId: "uno", mapName: "Mapa Uno", mapVersion: 2 });
  render(<BattleDetailPage id={battle.id} />);
  expect(await screen.findByText("Mapa Uno (versión 2)")).toBeTruthy();
});
