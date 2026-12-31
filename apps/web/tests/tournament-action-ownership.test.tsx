// @vitest-environment jsdom
/**
 * #291 · Web: «Cerrar inscripciones» sólo para quien gestiona el torneo (lo dice la API
 * con `viewerCanManage`: dueño o staff). La inscripción del propio bot sigue para todos.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../src/api.js", () => ({
  api: vi.fn(),
  setToken: vi.fn(),
  getToken: vi.fn(() => "tok"),
  onSessionExpired: vi.fn(),
  bootstrapSession: vi.fn(),
  logout: vi.fn(),
  ApiRequestError: class extends Error {},
}));

import { api } from "../src/api.js";
import { CLOSE_CONFIRM_TEXT, TournamentDetailPage } from "../src/pages/TournamentDetailPage.js";

const apiMock = api as unknown as ReturnType<typeof vi.fn>;
const ME = { id: "u1", displayName: "Ana", email: "a@a.es", roles: ["user", "organizer"], twoFactorEnabled: false };
let calls: { method: string; path: string }[];

function mockDetail(extra: Record<string, unknown>) {
  apiMock.mockImplementation(async (method: string, path: string) => {
    calls.push({ method, path });
    if (path === "/tournaments/t1")
      return { id: "t1", name: "Copa 291", format: "round_robin", mode: "deathmatch", state: "open", ...extra };
    if (path === "/tournaments/t1/battles") return { items: [] };
    if (path.startsWith("/bots?ownerId=") || path.startsWith("/teams?")) return { items: [] };
    if (method === "POST" && path === "/tournaments/t1/actions/close-entries") return {};
    throw new Error(`inesperado: ${method} ${path}`);
  });
}

afterEach(cleanup);
beforeEach(() => {
  apiMock.mockReset();
  calls = [];
});

describe("#291 · Cerrar inscripciones según viewerCanManage", () => {
  it("TW-291-1 quien gestiona el torneo ve el botón y cierra", async () => {
    mockDetail({ viewerCanManage: true });
    render(<TournamentDetailPage id="t1" me={ME} />);
    const btn = await screen.findByTestId("close-entries");
    // V-07 · sin confirmar no se cierra: no se puede deshacer.
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await userEvent.click(btn);
    expect(confirm).toHaveBeenCalledWith(CLOSE_CONFIRM_TEXT);
    expect(calls.filter((c) => c.method === "POST")).toEqual([]);
    confirm.mockReturnValue(true);
    await userEvent.click(btn);
    confirm.mockRestore();
    await waitFor(() =>
      expect(calls).toContainEqual({ method: "POST", path: "/tournaments/t1/actions/close-entries" }),
    );
    // SEED264_WEB_CLOSE · el cierre fija las semillas; no se dice que ya estén publicadas.
    expect(await screen.findByText(/semillas fijadas\. Se publicarán al terminar el torneo/)).toBeTruthy();
  });

  for (const [label, extra] of [
    ["viewerCanManage=false (organizador ajeno, user)", { viewerCanManage: false }],
    ["sin viewerCanManage (API antigua o anónimo)", {}],
  ] as const) {
    it(`TW-291-2 ${label}: no hay botón, pero sí la inscripción del propio bot`, async () => {
      mockDetail(extra);
      render(<TournamentDetailPage id="t1" me={ME} />);
      expect(await screen.findByRole("button", { name: "Inscribir" })).toBeTruthy();
      expect(screen.queryByTestId("close-entries")).toBeNull();
      expect(screen.queryByRole("button", { name: "Cerrar inscripciones" })).toBeNull();
    });
  }

  for (const viewerCanManage of [true, false]) {
    it(`TW-291-3 torneo por equipos con viewerCanManage=${viewerCanManage}: el botón sólo sale a quien gestiona`, async () => {
      mockDetail({ viewerCanManage, format: "teams", mode: "team_deathmatch", rules: { params: { teamSize: 2 } } });
      render(<TournamentDetailPage id="t1" me={ME} />);
      expect(await screen.findByTestId("team-entry-form")).toBeTruthy();
      expect(screen.queryAllByRole("button", { name: "Cerrar inscripciones" })).toHaveLength(viewerCanManage ? 1 : 0);
    });
  }
});
