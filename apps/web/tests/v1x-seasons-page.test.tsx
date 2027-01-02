// @vitest-environment jsdom
/** v1x:A · Administración → Temporadas, con la API simulada: lista, alta, vista previa, bloqueos y confirmación. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("../src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/api.js")>()),
  api: vi.fn(),
}));

import { api } from "../src/api.js";
import { SeasonsPage, type AdminSeason, type SeasonPlan } from "../src/pages/competition/SeasonsPage.js";

const apiMock = api as unknown as ReturnType<typeof vi.fn>;
const ME = {
  id: "me",
  displayName: "Ana",
  email: "ana@example.test",
  roles: ["admin"],
  twoFactorEnabled: false,
} as never;

const V1: AdminSeason = {
  id: "season-1",
  name: "Temporada de la V1",
  kind: "official",
  state: "active",
  startsAt: "2026-11-01T10:00:00.000Z",
  closedAt: null,
  rulesSummary: { initial: 1000, k: 24, points: { win: 3, draw: 1, loss: 0 }, tiebreakers: ["points", "seed"] },
  ratingProfileId: null,
  version: 4,
  tournaments: 3,
  battles: 33,
  rankedBots: 8,
  convertedAt: null,
  closeReason: null,
};
const DRAFT: AdminSeason = {
  ...V1,
  id: "season-2",
  name: "Primavera",
  state: "draft",
  startsAt: null,
  rulesSummary: null,
  version: 1,
  tournaments: 0,
  battles: 0,
  rankedBots: 0,
};
const plan = (extra: Partial<SeasonPlan>): SeasonPlan => ({
  action: "activate",
  season: DRAFT,
  allowed: true,
  problem: null,
  blockers: [],
  unfinished: [],
  closes: V1,
  tournaments: 0,
  battles: 0,
  rankedBots: 0,
  leavesNoOfficial: false,
  confirmPhrase: "ACTIVAR Primavera",
  ...extra,
});
let list = { currentSeasonId: "season-1" as string | null, items: [DRAFT, V1] };
let answer: (path: string, body: unknown) => unknown;
const sent = (suffix: string) => apiMock.mock.calls.find((c) => c[0] !== "GET" && String(c[1]).endsWith(suffix));
const type = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } });

beforeEach(() => {
  list = { currentSeasonId: "season-1", items: [DRAFT, V1] };
  answer = () => ({});
  apiMock.mockReset();
  apiMock.mockImplementation(async (method: string, path: string, body: unknown) =>
    method === "GET" ? list : answer(path, body),
  );
});
afterEach(cleanup);

describe("v1x:A · Administración → Temporadas", () => {
  it("enseña tipo, estado, uso y cómo puntúa cada una", async () => {
    render(<SeasonsPage me={ME} />);
    const row = (await screen.findByTestId("season-row-season-1")).textContent!;
    expect(row).toContain("Abierta");
    expect(row).toContain("3 torneos, 33 batallas");
    expect(row).toContain("Victoria 3, empate 1, derrota 0. Desempates: orden de inscripción. Rating inicial 1000");
    expect(screen.getByTestId("season-row-season-2").textContent).toContain("Sin fecha prevista");
    // Un borrador sólo se abre; una oficial abierta se cierra o pasa a pruebas.
    expect(screen.queryByTestId("season-close-season-2")).toBeNull();
    expect(screen.queryByTestId("season-activate-season-1")).toBeNull();
    expect(screen.queryByTestId("seasons-no-current")).toBeNull();
  });

  it("avisa si no hay ninguna oficial abierta, y un fallo de carga se anuncia", async () => {
    list = { currentSeasonId: null, items: [{ ...V1, kind: "test" }] };
    render(<SeasonsPage me={ME} />);
    expect((await screen.findByTestId("seasons-no-current")).textContent).toContain("el ranking público está vacío");
    expect(screen.queryByTestId("season-convert-season-1")).toBeNull(); // ya es de pruebas
    cleanup();
    apiMock.mockRejectedValue(new Error("caída"));
    render(<SeasonsPage me={ME} />);
    expect((await screen.findByRole("alert")).textContent).toContain("No se pudo cargar");
  });

  it("crea un borrador y recarga la lista", async () => {
    render(<SeasonsPage me={ME} />);
    await screen.findByTestId("seasons-table");
    type("season-name", "Verano");
    type("season-kind", "test");
    type("season-start", "2027-06-01");
    fireEvent.click(screen.getByTestId("season-save"));
    expect((await screen.findByTestId("seasons-notice")).textContent).toContain("Borrador «Verano» creado");
    expect(sent("/admin/seasons")![2]).toEqual({ name: "Verano", kind: "test", startsAt: "2027-06-01T00:00:00Z" });
    await waitFor(() => expect(apiMock.mock.calls.filter((c) => c[0] === "GET")).toHaveLength(2));
  });

  it("al abrir una, dice cuál se cierra y manda justo lo que enseñó la vista previa", async () => {
    answer = (path) => (path.endsWith("/preview") ? plan({}) : {});
    render(<SeasonsPage me={ME} />);
    fireEvent.click(await screen.findByTestId("season-activate-season-2"));
    expect((await screen.findByTestId("confirm-impact-summary")).textContent).toContain(
      "«Temporada de la V1» se cierra en el mismo momento",
    );
    type("confirm-phrase-input", "ACTIVAR Primavera");
    type("confirm-password-input", "secreta");
    fireEvent.click(screen.getByTestId("confirm-submit"));
    expect((await screen.findByTestId("seasons-notice")).textContent).toContain("«Primavera» abierta");
    expect(sent("/activate")!.slice(2)).toEqual([
      { version: 1, confirmPhrase: "ACTIVAR Primavera", password: "secreta", closesSeasonId: "season-1" },
      { reauth: true },
    ]);
  });

  it("si no se puede cerrar, enseña qué torneos lo impiden y no ofrece confirmar", async () => {
    answer = () =>
      plan({
        action: "close",
        season: V1,
        allowed: false,
        problem: { error: "season_has_live_tournaments", message: "«Temporada de la V1» no se puede cerrar" },
        blockers: [
          { kind: "tournament", id: "t1", name: "Copa", state: "open", battles: 0 },
          { kind: "result", id: "t2", name: "Liga", state: "finished", battles: 1 },
          { kind: "championship", id: "c1", name: "Gran Premio", state: "active", battles: 0 },
          { kind: "annulment", id: "b7", name: "Trofeo", state: "finished", battles: 1 },
        ],
      });
    render(<SeasonsPage me={ME} />);
    fireEvent.click(await screen.findByTestId("season-close-season-1"));
    const items = [...(await screen.findByTestId("season-blockers")).querySelectorAll("li")].map((l) => l.textContent);
    expect(items[0]).toContain("Copa");
    expect(items[1]).toContain("falta aplicar el resultado de 1 batalla.");
    expect(items[3]).toContain("falta devolver el Elo");
    expect(screen.getByText("Trofeo").getAttribute("href")).toBe("#/battles/b7");
    expect(screen.getByText("Gran Premio").getAttribute("href")).toBe("#/championships");
    expect(screen.getByText("Copa").getAttribute("href")).toBe("#/tournaments/t1");
    expect(screen.queryByTestId("confirm-destructive")).toBeNull();
  });

  it("pasar a pruebas exige motivo, avisa de que el ranking se vacía y permite ponerle otro nombre", async () => {
    answer = (path) =>
      path.endsWith("/preview")
        ? plan({
            action: "convert",
            season: V1,
            closes: null,
            leavesNoOfficial: true,
            confirmPhrase: "PASAR",
            unfinished: [
              { kind: "tournament", id: "t1", name: "Copa", state: "open" },
              { kind: "championship", id: "c1", name: "Gran Premio", state: "active" },
            ],
          })
        : {};
    render(<SeasonsPage me={ME} />);
    fireEvent.click(await screen.findByTestId("season-convert-season-1"));
    expect((await screen.findByTestId("confirm-impact-summary")).textContent).toContain("se queda vacío");
    const pending = [...screen.getByTestId("season-unfinished").querySelectorAll("li")].map((l) => l.textContent);
    expect(pending).toEqual(["Copa: inscripciones abiertas", "Gran Premio: campeonato en juego"]);
    type("confirm-phrase-input", "PASAR");
    type("confirm-password-input", "secreta");
    expect((screen.getByTestId("confirm-submit") as HTMLButtonElement).disabled).toBe(true);
    type("season-reason", "eran pruebas");
    type("season-new-name", "Pruebas de la V1");
    fireEvent.click(screen.getByTestId("confirm-submit"));
    await screen.findByTestId("seasons-notice");
    expect(sent("/convert")![2]).toMatchObject({ version: 4, reason: "eran pruebas", name: "Pruebas de la V1" });
  });
});
