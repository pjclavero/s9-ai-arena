// @vitest-environment jsdom
/**
 * Equipo G · El local juega en el bando B y gana 3 a 0: lo que se ve en la ficha de la batalla y en la tabla de puntos. Los
 * datos son los que devuelve la API en ese caso (apps/tournament-worker/src/v1x-bando-anulacion.test.ts).
 */
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";

vi.mock("../src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/api.js")>()),
  api: vi.fn(),
}));

import { api } from "../src/api.js";
import { BattleDetailPage } from "../src/pages/BattleDetailPage.js";
import { PointsTable, type PointsTableRow } from "../src/pages/competition/PointsTable.js";

afterEach(cleanup);

const bot = (botId: string, botName: string, team: string, outcome: string) => ({
  botId,
  botName,
  version: 1,
  team,
  outcome,
});

it("en la batalla, los 3 puntos y la victoria son de los bots del local, que están en B", async () => {
  (api as unknown as ReturnType<typeof vi.fn>).mockImplementation(async (_m: string, path: string) =>
    path === "/battles/b1"
      ? {
          id: "b1",
          status: "finished",
          official: true,
          mode: "team_deathmatch",
          mapId: "m",
          mapVersion: 1,
          participants: [
            bot("v1", "Visitante uno", "A", "loss"),
            bot("v2", "Visitante dos", "A", "loss"),
            bot("l1", "Local uno", "B", "win"),
            bot("l2", "Local dos", "B", "win"),
          ],
          result: { winner: "B", ticks: 1, score: { A: 0, B: 3 }, disqualified: [], endReason: "completed" },
          failureKind: "none",
          replayAvailable: false,
        }
      : // Sin replay no hay estadísticas: la misma respuesta que da la API.
        { battleId: "b1", status: "unavailable", perBot: {}, diagnostics: {} },
  );
  render(<BattleDetailPage id="b1" />);
  await waitFor(() => expect(screen.getAllByTestId("side-row")).toHaveLength(2));
  const cells = screen.getAllByTestId("side-row").map((r) =>
    within(r)
      .getAllByRole("cell")
      .map((c) => c.textContent),
  );
  expect(cells).toEqual([
    ["A", expect.stringMatching(/Visitante dos.*Visitante uno/), "0", "pierde"],
    ["B", expect.stringMatching(/Local dos.*Local uno/), "3", "gana"],
  ]);
});

it("en la tabla, el local suma la victoria y 3 de diferencia", () => {
  const row = (rank: number, name: string, total: number, wins: number, scoreDiff: number): PointsTableRow => ({
    rank,
    name,
    participantId: name,
    total,
    wins,
    draws: 0,
    losses: 1 - wins,
    scoreDiff,
    contributions: [],
    tiebreak: null,
  });
  render(<PointsTable rows={[row(1, "Local", 3, 1, 3), row(2, "Visitante", 0, 0, -3)]} caption="Tabla" />);
  const cells = screen.getAllByTestId("points-row").map((r) =>
    within(r)
      .getAllByRole("cell")
      .slice(0, 5)
      .map((c) => c.textContent),
  );
  expect(cells).toEqual([
    ["1", "Local", "3", "1-0-0", "3"],
    ["2", "Visitante", "0", "0-1-0", expect.stringMatching(/^[-−]3$/)],
  ]);
});
