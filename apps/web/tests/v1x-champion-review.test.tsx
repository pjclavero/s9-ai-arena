// @vitest-environment jsdom
/** v1x:A · «Anular resultado» en la ficha de la batalla y revisión del campeón en la del torneo. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("../src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/api.js")>()),
  api: vi.fn(),
}));

import { api, type Me } from "../src/api.js";
import { BattleDetailPage } from "../src/pages/BattleDetailPage.js";
import { TournamentDetailPage } from "../src/pages/TournamentDetailPage.js";
import type { AnnulmentPlan } from "../src/pages/competition/AnnulBattlePanel.js";
import type { Review } from "../src/pages/competition/ChampionReview.js";

const apiMock = api as unknown as ReturnType<typeof vi.fn>;
const me = (roles: string[], twoFactorEnabled = false): Me => ({
  id: "u1",
  displayName: "Ada",
  email: "ada@example.test",
  roles,
  twoFactorEnabled,
});
const ADMIN = me(["user", "admin"]);
const ANA = { id: "a", name: "Ana" };
const BLAS = { id: "b", name: "Blas" };
const CIRO = { id: "c", name: "Ciro" };

const BATTLE = {
  id: "b1",
  status: "finished",
  official: true,
  tournamentId: "t1",
  mode: "deathmatch",
  mapId: "m",
  mapVersion: 1,
  participants: [],
  result: { winner: "A", ticks: 1, score: { A: 1, B: 0 }, disqualified: [], endReason: "completed" },
  failureKind: "none",
  replayAvailable: false,
};
const PLAN: AnnulmentPlan = {
  battleId: "b1",
  tournament: { id: "t1", name: "Copa", state: "finished" },
  ratings: [
    { scope: "bot", name: "Ana", from: 1016, to: 1000 },
    { scope: "team", name: "Rojos", from: 990, to: 1000 },
  ],
  table: [{ ...BLAS, before: { rank: 2, total: 3 }, after: { rank: 1, total: 3 } }],
  champion: { current: ANA, computed: BLAS, status: "provisional" },
  championship: {
    id: "c1",
    name: "Liga anual",
    state: "closed",
    changes: [{ ...BLAS, before: { rank: 2, total: 18 }, after: { rank: 1, total: 25 } }],
  },
  laterMatches: [{ id: "m2", round: 2, home: "Ana", away: "Ciro", played: true }],
  confirmPhrase: "ANULAR RESULTADO b1",
};
const TOURNAMENT = {
  id: "t1",
  name: "Copa",
  format: "league",
  mode: "deathmatch",
  state: "finished",
  entries: [],
  championReview: { status: "provisional", champion: ANA },
};
const REVIEW: Review = {
  tournament: { id: "t1", name: "Copa", state: "finished" },
  status: "provisional",
  version: 4,
  champion: ANA,
  computed: BLAS,
  participants: [ANA, BLAS, CIRO],
  canRatify: true,
  canRectify: true,
  seasonClosed: true,
  championship: {
    id: "c1",
    name: "Liga anual",
    state: "active",
    rows: [{ ...BLAS, rank: 1, total: 43, fromTournament: 25 }],
  },
  history: [
    {
      id: "4",
      status: "provisional",
      at: "2027-01-02T10:00:00.000Z",
      by: "Ada",
      reason: "Mapa equivocado",
      battleId: "b1",
      previous: ANA,
      champion: ANA,
      computed: BLAS,
    },
  ],
  confirmPhrases: { ratify: "RATIFICAR CAMPEÓN t1", rectify: "RECTIFICAR CAMPEÓN t1" },
};

let routes: Record<string, unknown>;
const posts = (path: string) => apiMock.mock.calls.filter((c) => c[0] === "POST" && c[1] === path).map((c) => c[2]);
const type = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } });
const text = (testId: string) => screen.getByTestId(testId).textContent ?? "";
const submit = () => screen.getByTestId("confirm-submit") as HTMLButtonElement;

beforeEach(() => {
  routes = {
    "GET /battles/b1": BATTLE,
    "POST /admin/battles/b1/annul/preview": PLAN,
    "POST /admin/battles/b1/annul": { battleId: "b1", annulled: true, championStatus: "provisional" },
    "GET /tournaments/t1": TOURNAMENT,
    "GET /admin/tournaments/t1/champion": REVIEW,
    "POST /admin/tournaments/t1/champion": REVIEW,
  };
  apiMock.mockReset();
  apiMock.mockImplementation(async (method: string, path: string) => {
    const r = routes[`${method} ${path}`];
    if (r === undefined) throw new Error(`sin respuesta para ${method} ${path}`);
    return r;
  });
});
afterEach(cleanup);

describe("v1x:A · anular un resultado", () => {
  it("sólo se ofrece a un administrador y en una batalla oficial terminada de un torneo, sin anular", async () => {
    for (const [who, extra, offered] of [
      [ADMIN, {}, true],
      [me(["user", "organizer"]), {}, false],
      [null, {}, false],
      [ADMIN, { official: false }, false],
      [ADMIN, { tournamentId: undefined }, false],
      [ADMIN, { status: "failed" }, false],
      [ADMIN, { annulled: true }, false],
    ] as const) {
      routes["GET /battles/b1"] = { ...BATTLE, ...extra };
      render(<BattleDetailPage id="b1" me={who} />);
      await waitFor(() => expect(screen.queryAllByText(/Cargando/)).toEqual([]));
      expect(!!screen.queryByTestId("annul-battle"), JSON.stringify([who?.roles, extra])).toBe(offered);
      expect(!!screen.queryByTestId("battle-annulled")).toBe("annulled" in extra);
      expect(!!screen.queryByText("oficial, anulada (no cuenta para el rating)")).toBe("annulled" in extra);
      cleanup();
    }
  });

  it("enseña todo lo que cambia antes de pedir motivo, frase y contraseña", async () => {
    render(<BattleDetailPage id="b1" me={ADMIN} />);
    fireEvent.click(await screen.findByTestId("annul-open"));
    await screen.findByTestId("annul-plan");
    expect(text("annul-ratings")).toBe("Elo del bot · Ana: 1016 → 1000Elo del equipo · Rojos: 990 → 1000");
    expect(text("annul-table")).toBe("Blas: 2.º con 3 → 1.º con 3");
    expect(text("annul-champion")).toMatch(/Ana.*provisional.*saldría Blas/);
    expect(text("annul-championship")).toMatch(/Liga anual.*ya está cerrado.*Blas: 2\.º con 18 → 1\.º con 25/);
    expect(text("annul-later")).toMatch(/No se rehacen.*Ronda 2: Ana – Ciro \(jugado\)/);

    type("confirm-phrase-input", PLAN.confirmPhrase);
    type("confirm-password-input", "x");
    expect(submit().disabled).toBe(true); // sin motivo
    type("annul-reason", " Mapa equivocado ");
    fireEvent.click(submit());
    await waitFor(() => expect(screen.queryByTestId("annul-plan")).toBeNull());
    expect(posts("/admin/battles/b1/annul")).toEqual([
      { reason: "Mapa equivocado", confirmPhrase: PLAN.confirmPhrase, password: "x" },
    ]);
    // La ficha se recarga justo después de cerrarse el panel.
    await waitFor(() => expect(apiMock.mock.calls.filter((c) => c[1] === "/battles/b1").length).toBeGreaterThan(1));
  });
});

describe("v1x:A · Elo sin devolver", () => {
  it("se puede reintentar mientras falte, y sólo entonces", async () => {
    routes["GET /battles/b1"] = { ...BATTLE, annulled: true, ratingReturnPending: false };
    render(<BattleDetailPage id="b1" me={ADMIN} />);
    await screen.findByTestId("battle-annulled");
    expect(screen.queryByTestId("rating-return")).toBeNull();
    cleanup();
    routes["GET /battles/b1"] = { ...BATTLE, annulled: true, ratingReturnPending: true };
    routes["POST /admin/battles/b1/annul/retry"] = { battleId: "b1", queued: true };
    render(<BattleDetailPage id="b1" me={ADMIN} />);
    fireEvent.click(await screen.findByTestId("rating-return-retry"));
    await waitFor(() => expect(text("rating-return")).toContain("Encargado"));
    expect(posts("/admin/battles/b1/annul/retry")).toHaveLength(1);
  });
});

describe("v1x:A · campeón provisional", () => {
  it("todos ven el estado; la revisión, sólo un administrador; y firme no se enseña nada", async () => {
    for (const [status, shown] of [
      ["provisional", "provisional"],
      ["ratified", "confirmado"],
      ["rectified", "rectificado"],
    ]) {
      routes["GET /tournaments/t1"] = { ...TOURNAMENT, championReview: { status, champion: ANA } };
      render(<TournamentDetailPage id="t1" me={null} />);
      expect((await screen.findByTestId("champion-status")).textContent).toContain(`Campeón: Ana ${shown}`);
      expect(screen.queryByTestId("champion-review")).toBeNull();
      cleanup();
    }
    routes["GET /tournaments/t1"] = { ...TOURNAMENT, championReview: null };
    render(<TournamentDetailPage id="t1" me={ADMIN} />);
    await screen.findByText("Copa", { exact: false, selector: "h2, h1" });
    expect(screen.queryByTestId("champion-status")).toBeNull();
    expect(screen.queryByTestId("champion-review")).toBeNull();
  });

  it("rectificar propone al que sale hoy, no ofrece al actual y dice que no mueve puntos", async () => {
    render(<TournamentDetailPage id="t1" me={me(["admin"], true)} />);
    expect((await screen.findByTestId("champion-history")).textContent).toMatch(/Ada.*Motivo: Mapa equivocado/);
    fireEvent.click(screen.getByTestId("champion-rectify"));
    const choice = screen.getByTestId("champion-choice") as HTMLSelectElement;
    expect(choice.value).toBe("b");
    expect([...choice.options].map((o) => o.textContent)).toEqual([
      "Elige un participante",
      "Blas (el que sale hoy)",
      "Ciro",
    ]);
    expect(text("confirm-impact-summary")).toContain("temporada cerrada");
    expect(text("champion-championship")).toContain("Blas: 25 por este torneo; 1.º con 43");
    type("champion-reason", "Revisado");
    type("confirm-phrase-input", REVIEW.confirmPhrases.rectify);
    type("confirm-password-input", "x");
    type("confirm-totp-input", "123456");
    fireEvent.click(submit());
    await waitFor(() => expect(screen.queryByTestId("confirm-destructive")).toBeNull());
    expect(posts("/admin/tournaments/t1/champion")).toEqual([
      {
        decision: "rectify",
        version: 4,
        championId: "b",
        reason: "Revisado",
        confirmPhrase: REVIEW.confirmPhrases.rectify,
        password: "x",
        totp: "123456",
      },
    ]);
  });

  it("si no sale ninguno no propone a nadie, y ratificar no manda campeón", async () => {
    routes["GET /admin/tournaments/t1/champion"] = { ...REVIEW, computed: null, championship: null };
    render(<TournamentDetailPage id="t1" me={ADMIN} />);
    fireEvent.click(await screen.findByTestId("champion-rectify"));
    expect((screen.getByTestId("champion-choice") as HTMLSelectElement).value).toBe("");
    type("champion-reason", "Revisado");
    type("confirm-phrase-input", REVIEW.confirmPhrases.rectify);
    type("confirm-password-input", "x");
    expect(submit().disabled).toBe(true);
    fireEvent.click(screen.getByTestId("confirm-cancel"));
    fireEvent.click(screen.getByTestId("champion-ratify"));
    type("champion-reason", "Revisado");
    type("confirm-phrase-input", REVIEW.confirmPhrases.ratify);
    type("confirm-password-input", "x");
    fireEvent.click(submit());
    await waitFor(() => expect(posts("/admin/tournaments/t1/champion")).toHaveLength(1));
    expect(posts("/admin/tournaments/t1/champion")[0]).not.toHaveProperty("championId");
  });
});
