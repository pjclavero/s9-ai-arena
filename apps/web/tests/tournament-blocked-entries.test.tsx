// @vitest-environment jsdom
/**
 * Web: excluir desde la ficha las inscripciones que no compiten y bloquean el cierre. Sólo para quien puede
 * administrar el torneo, con confirmación, sin doble envío, con el resultado anunciado y el foco en él; al
 * terminar, la lista se refresca y se puede cerrar.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, waitFor, cleanup, fireEvent } from "@testing-library/react";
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
import { TournamentDetailPage } from "../src/pages/TournamentDetailPage.js";
import { blockReasonText, excludeConfirmText, type BlockedEntry } from "../src/pages/TournamentBlockedEntries.js";

const apiMock = api as unknown as ReturnType<typeof vi.fn>;
const ME = { id: "u1", displayName: "Ana", email: "a@a.es", roles: ["user", "organizer"], twoFactorEnabled: false };

const entry = (entryId: string, over: Partial<BlockedEntry> = {}): BlockedEntry => ({
  entryId,
  reason: "entries_not_eligible",
  botName: `Bot-${entryId}`,
  teamName: null,
  ...over,
});
const conflict = (error: string, message: string) =>
  Object.assign(new Error(message), { status: 409, body: { error } });

/** Servidor de mentira: `t` es lo que devuelve la ficha; `onPost` decide cada acción. */
function serve(t: Record<string, unknown>, onPost: (path: string, body: unknown) => unknown = () => ({})) {
  const state = { t, failDetail: false };
  apiMock.mockImplementation(async (method: string, path: string, body?: unknown) => {
    if (method === "GET" && path === "/tournaments/t1") {
      if (state.failDetail) throw new Error("sin conexión");
      return {
        id: "t1",
        name: "Copa",
        format: "league",
        mode: "deathmatch",
        state: "open",
        viewerCanManage: true,
        ...state.t,
      };
    }
    if (method === "GET" && path === "/tournaments/t1/battles") return { items: [] };
    if (method === "GET" && path === "/tournaments/t1/actions/dry-run") return { run: null };
    if (method === "GET" && path.startsWith("/bots?")) return { items: [] };
    if (method === "POST") return onPost(path, body);
    throw new Error(`inesperado: ${method} ${path}`);
  });
  return state;
}
const posts = () => apiMock.mock.calls.filter((c) => c[0] === "POST");
const excludePath = (id: string) => `/tournaments/t1/entries/${id}/actions/exclude`;
const show = () => render(<TournamentDetailPage id="t1" me={ME} />);

beforeEach(() => {
  apiMock.mockReset();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Ficha del torneo · excluir inscripciones que no compiten", () => {
  it("TBE-1 cierre rechazado → excluir con confirmación → la lista se refresca y el torneo se cierra", async () => {
    const s = serve({ nonCompetingEntries: [] }, (path) => {
      if (path === excludePath("e1")) {
        s.t = { nonCompetingEntries: [] };
        return { excluded: true };
      }
      if ((s.t.nonCompetingEntries as unknown[]).length > 0 || !closedOnce) {
        closedOnce = true;
        s.t = { nonCompetingEntries: [entry("e1")] };
        throw conflict("entries_not_eligible", "1 inscripción(es) usan una versión que ya no compite");
      }
      s.t = { state: "closed" };
      return {};
    });
    let closedOnce = false;
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    show();
    const live = await screen.findByTestId("blocked-entries-announce");
    expect(live.textContent).toBe("");
    await userEvent.click(await screen.findByTestId("close-entries"));
    // El 409 refresca la ficha: aparece la lista, con el motivo.
    const row = await screen.findByTestId("blocked-entry");
    expect(row.textContent).toContain("Bot-e1");
    expect(row.textContent).toContain(blockReasonText("entries_not_eligible", null));
    expect(screen.getByRole("alert").textContent).toContain("ya no compite");
    // La aparición de la lista se anuncia en una región viva que YA estaba montada antes del rechazo.
    expect(live.isConnected).toBe(true);
    expect(live.getAttribute("aria-live")).toBe("polite");
    await waitFor(() => expect(live.textContent).toContain("«Inscripciones que no compiten»"));

    confirm.mockReturnValue(false);
    const btn = screen.getByRole("button", { name: "Excluir a Bot-e1" });
    await userEvent.click(btn);
    expect(confirm).toHaveBeenCalledWith(excludeConfirmText(entry("e1"), null));
    expect(posts().map((c) => c[1])).not.toContain(excludePath("e1")); // sin confirmar no se envía

    confirm.mockReturnValue(true);
    await userEvent.click(btn);
    const ok = await screen.findByText("Inscripción excluida: Bot-e1");
    expect(ok.getAttribute("role")).toBe("status");
    await waitFor(() => expect(document.activeElement).toBe(ok));
    // Sin nada que excluir no se promete el cierre: se recuerda el mínimo.
    expect((await screen.findByTestId("blocked-entries-none")).textContent).toContain("al menos 2 inscritos");
    expect(live.textContent).toBe("");
    expect(screen.queryByTestId("blocked-entry")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull(); // el rechazo anterior ya no vale
    const body = posts().find((c) => c[1] === excludePath("e1"))![2] as { reason: string };
    expect(body.reason.length).toBeGreaterThan(0);
    expect(body.reason.length).toBeLessThanOrEqual(256);

    await userEvent.click(screen.getByTestId("close-entries"));
    await waitFor(() => expect(screen.getByTestId("tournament-state").dataset.state).toBe("closed"));
  });

  it("TBE-2 quien no administra no ve la lista ni el botón, aunque la respuesta los trajera", async () => {
    serve({ viewerCanManage: false, nonCompetingEntries: [entry("e1")] });
    show();
    await screen.findByTestId("tournament-state");
    expect(screen.queryByTestId("blocked-entries")).toBeNull();
    expect(screen.queryByRole("button", { name: /Excluir/ })).toBeNull();
  });

  it("TBE-3 quien administra sin nada que excluir tampoco ve la sección", async () => {
    serve({ nonCompetingEntries: [] });
    show();
    await screen.findByTestId("tournament-state");
    expect(screen.queryByTestId("blocked-entries")).toBeNull();
  });

  it("TBE-4 dos clics seguidos: UNA confirmación y UN envío; mientras tanto, los botones desactivados", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    serve({ nonCompetingEntries: [entry("e1"), entry("e2")] }, () => gate);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    show();
    const btn = await screen.findByRole("button", { name: "Excluir a Bot-e1" });
    // Los dos clics en el MISMO turno: antes de que React pinte `disabled`.
    const { act } = await import("@testing-library/react");
    act(() => {
      btn.click();
      btn.click();
    });
    expect(posts()).toHaveLength(1);
    expect(confirm).toHaveBeenCalledTimes(1);
    for (const b of screen.getAllByRole("button", { name: /^Excluir a/ }))
      expect((b as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Excluir a Bot-e2" }));
    expect(posts()).toHaveLength(1);
    release();
    await screen.findByText("Inscripción excluida: Bot-e1");
  });

  it("TBE-5 si la API rechaza, se anuncia (alert con foco), la fila sigue y la ficha se vuelve a pedir", async () => {
    serve({ nonCompetingEntries: [entry("e1")] }, () => {
      throw conflict("entry_changed", "La inscripción cambió mientras se procesaba: vuelve a revisarla");
    });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    show();
    await userEvent.click(await screen.findByRole("button", { name: "Excluir a Bot-e1" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("cambió mientras se procesaba");
    await waitFor(() => expect(document.activeElement).toBe(alert));
    expect((screen.getByRole("button", { name: "Excluir a Bot-e1" }) as HTMLButtonElement).disabled).toBe(false);
    expect(apiMock.mock.calls.filter((c) => c[1] === "/tournaments/t1")).toHaveLength(2);
  });

  it("TBE-6 por equipos: avisa de que el equipo queda a medias y, al refrescar, ofrece excluir al resto", async () => {
    const team = { format: "teams", mode: "team_deathmatch", rules: { params: { teamSize: 2 } } };
    const a = entry("e1", { teamName: "Alfa", botName: null });
    const b = entry("e2", { teamName: "Alfa", reason: "rules_team_size" });
    const s = serve({ ...team, nonCompetingEntries: [a] }, () => {
      s.t = { ...team, nonCompetingEntries: [b] };
      return {};
    });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    show();
    expect((await screen.findByTestId("blocked-entries-team-note")).textContent).toContain("equipos de 2 bots");
    await userEvent.click(
      screen.getByRole("button", { name: "Excluir a Bot privado (inscripción e1), del equipo Alfa" }),
    );
    expect(confirm.mock.calls[0][0]).toContain("tendrás que excluirlos también");
    await screen.findByRole("button", { name: "Excluir a Bot-e2, del equipo Alfa" });
    expect(screen.getByTestId("blocked-entry").textContent).toContain("los 2 bots que piden las reglas");
    expect(screen.queryByTestId("blocked-entries-none")).toBeNull();
  });

  it("TBE-7 excluida pero sin poder refrescar: lo dice y no afirma que ya se pueda cerrar", async () => {
    const s = serve({ nonCompetingEntries: [entry("e1")] }, () => {
      s.failDetail = true;
      return {};
    });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    show();
    await userEvent.click(await screen.findByRole("button", { name: "Excluir a Bot-e1" }));
    await screen.findByTestId("blocked-entries-stale");
    expect(screen.queryByTestId("blocked-entries-none")).toBeNull();
    s.failDetail = false;
    s.t = { nonCompetingEntries: [] };
    await userEvent.click(screen.getByRole("button", { name: "Actualizar la lista" }));
    await screen.findByTestId("blocked-entries-none");
    // El botón pulsado ya no existe: el foco va al resultado.
    const done = screen.getByText("Lista actualizada");
    await waitFor(() => expect(document.activeElement).toBe(done));
  });

  it("TBE-8 un 404 al excluir: «ya no estaba inscrita», sin error, y la ficha se vuelve a pedir", async () => {
    const s = serve({ nonCompetingEntries: [entry("e1")] }, () => {
      s.t = { nonCompetingEntries: [] };
      throw Object.assign(new Error("No existe o no es visible para el solicitante"), {
        status: 404,
        body: { error: "not_found" },
      });
    });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    show();
    await userEvent.click(await screen.findByRole("button", { name: "Excluir a Bot-e1" }));
    const gone = await screen.findByText("Bot-e1: ya no estaba inscrita");
    expect(gone.getAttribute("role")).toBe("status");
    expect(screen.queryByRole("alert")).toBeNull();
    await screen.findByTestId("blocked-entries-none");
    expect(apiMock.mock.calls.filter((c) => c[1] === "/tournaments/t1")).toHaveLength(2);
  });
});
