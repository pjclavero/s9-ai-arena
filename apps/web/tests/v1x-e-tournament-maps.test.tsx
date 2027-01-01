// @vitest-environment jsdom
/** Mapas, bandos y salida de un torneo: quien organiza, quien participa y quien mira. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

vi.mock("../src/api.js", () => ({ api: vi.fn() }));
import { api, type Me } from "../src/api.js";
import { presetSlots } from "../../../packages/competition/formation.js";
import { TournamentMapsPage } from "../src/pages/competition/TournamentMapsPage.js";

const apiMock = api as unknown as ReturnType<typeof vi.fn>;
const me = { id: "u1", displayName: "U", email: "u@example.test", roles: ["user"] } as Me;
const pool = ["uno", "dos", "tres"];
let policy: Record<string, unknown>;
let setups: Record<string, unknown>[];
let decisions: Record<string, unknown>[];
let refuse: Error | null;

const setup = (over = {}) => ({
  participantId: "b1",
  name: "Zorro",
  bots: [{ slot: 1, botId: "b1", name: "Zorro", radiusM: 1.6 }],
  preferences: { favourites: [], vetoes: [], side: null },
  formation: null,
  formationByMap: {},
  mapWarnings: [],
  editable: true,
  version: 0,
  ...over,
});
const formation = (id: string, name: string, map: object | null = null) => ({
  id,
  name,
  map,
  ownerTeamId: null,
  shape: "line",
  slots: presetSlots("line", 1),
  version: 1,
});

beforeEach(() => {
  policy = { config: null, version: 0, pool, games: 3, editable: false };
  setups = [];
  decisions = [];
  refuse = null;
  apiMock.mockReset();
  apiMock.mockImplementation(async (method: string, path: string) => {
    if (method === "PUT") {
      if (refuse) throw refuse;
      return {};
    }
    if (path === "/tournaments/t1/map-policy") return policy;
    if (path === "/tournaments/t1/setups") return { items: setups };
    if (path === "/tournaments/t1/map-decisions") return { items: decisions };
    if (path === "/formations")
      return { items: [formation("f1", "Cuña"), formation("f2", "Para dos", { mapId: "dos", mapVersion: 1 })] };
    throw new Error(`petición inesperada: ${path}`);
  });
});
afterEach(cleanup);
const puts = () => apiMock.mock.calls.filter((c) => c[0] === "PUT").map((c) => [c[1], c[2]]);
const field = (name: string) => screen.getByLabelText(name) as HTMLSelectElement;
const optionsOf = (name: string) =>
  within(field(name))
    .getAllByRole("option")
    .map((o) => o.textContent);

it("quien organiza elige la política; lo que no puede ser se explica y no se guarda", async () => {
  policy.editable = true;
  render(<TournamentMapsPage id="t1" me={me} />);
  fireEvent.click(await screen.findByLabelText("Elegir cómo se reparten mapas y bandos"));
  fireEvent.change(field("Bando"), { target: { value: "opponent_of_map_choice" } });
  expect(screen.getByTestId("map-policy-problems").textContent).toContain("sólo sirve cuando un participante elige");
  const save = screen.getByRole("button", { name: "Guardar mapas y bandos" }) as HTMLButtonElement;
  expect(save.disabled).toBe(true);
  fireEvent.change(field("Mapa"), { target: { value: "fixed" } });
  fireEvent.change(field("Cuál"), { target: { value: "dos" } });
  // Al cambiar de idea no se manda el mapa fijo de antes.
  fireEvent.change(field("Mapa"), { target: { value: "veto" } });
  fireEvent.click(field("Mapa secreto hasta que empiece cada batalla"));
  fireEvent.click(save);
  await waitFor(() => expect(puts()).toHaveLength(1));
  expect(puts()[0]).toEqual([
    "/tournaments/t1/map-policy",
    { version: 0, config: { schema: 1, policy: "veto", sidePolicy: "opponent_of_map_choice", secret: true } },
  ]);
});

it("quien participa ordena favoritos y vetos y elige formaciones", async () => {
  policy.config = { schema: 1, policy: "veto", sidePolicy: "opponent_of_map_choice", secret: false };
  setups = [setup()];
  render(<TournamentMapsPage id="t1" me={me} />);
  await screen.findByText("Preparar Zorro");
  fireEvent.change(field("uno"), { target: { value: "fav" } });
  fireEvent.change(field("dos"), { target: { value: "fav" } });
  fireEvent.change(field("tres"), { target: { value: "veto" } });
  fireEvent.click(screen.getByRole("button", { name: "Subir dos" }));
  fireEvent.change(field("Bando, si te toca elegirlo"), { target: { value: "blue" } });
  expect(optionsOf("Formación para cualquier mapa")).toEqual(["Salida normal del mapa", "Cuña"]);
  expect(optionsOf("Sólo en dos")).toEqual(["La de cualquier mapa", "Cuña", "Para dos"]);
  fireEvent.change(field("Formación para cualquier mapa"), { target: { value: "f1" } });
  fireEvent.change(field("Sólo en dos"), { target: { value: "f2" } });
  fireEvent.click(screen.getByRole("button", { name: "Guardar preparación" }));
  await waitFor(() => expect(puts()).toHaveLength(1));
  expect(puts()[0]).toEqual([
    "/tournaments/t1/setups/b1",
    {
      version: 0,
      preferences: { favourites: ["dos", "uno"], vetoes: ["tres"], side: "blue" },
      formationId: "f1",
      formationByMap: { dos: "f2" },
    },
  ]);
});

it("un rechazo del servidor se ve y no se pierde lo escrito", async () => {
  policy.config = { schema: 1, policy: "veto", sidePolicy: "swap", secret: false };
  setups = [setup()];
  refuse = new Error("Las inscripciones están cerradas");
  render(<TournamentMapsPage id="t1" me={me} />);
  await screen.findByText("Preparar Zorro");
  fireEvent.change(field("uno"), { target: { value: "veto" } });
  fireEvent.click(screen.getByRole("button", { name: "Guardar preparación" }));
  expect((await screen.findByRole("alert")).textContent).toContain("Las inscripciones están cerradas");
  expect(field("uno").value).toBe("veto");
});

it("con mapa secreto no ofrece formaciones por mapa ni avisa de nada sobre los mapas", async () => {
  policy.config = { schema: 1, policy: "draw", sidePolicy: "swap", secret: true };
  setups = [
    setup({ mapWarnings: null, formation: { formationId: "borrada", name: "La de antes", version: 1 }, version: 2 }),
  ];
  decisions = [
    { battleId: "x1", round: 1, gameIndex: 1, homeTeam: "A", map: null, trace: null },
    {
      battleId: "x2",
      round: 1,
      gameIndex: 2,
      homeTeam: "B",
      map: { mapId: "uno", mapVersion: 1, name: "Mapa Uno" },
      trace: [
        { step: "draw", by: "system", mapId: "uno" },
        { step: "side_swap:blue", by: "system" },
      ],
    },
  ];
  render(<TournamentMapsPage id="t1" me={me} />);
  await screen.findByText("Preparar Zorro");
  expect(screen.queryByLabelText("Sólo en dos")).toBeNull();
  expect(screen.queryByTestId("setup-warnings")).toBeNull();
  expect(optionsOf("Formación para cualquier mapa")).toContain("La de antes (copia guardada)");
  const rows = within(await screen.findByTestId("map-decisions")).getAllByRole("listitem");
  expect(rows[0].textContent).toBe("Ronda 1, juego 1: mapa secreto · local en rojo");
  expect(rows[1].textContent).toContain("Mapa Uno · local en azul");
  expect(rows[1].textContent).toContain("uno: sale en el sorteo");
});

it("sin sesión se ve la política y no se pide nada privado", async () => {
  render(<TournamentMapsPage id="t1" me={null} />);
  await screen.findByTestId("map-policy");
  expect(apiMock.mock.calls.map((c) => c[1])).not.toContain("/tournaments/t1/setups");
  expect(screen.queryByRole("button", { name: /Guardar/ })).toBeNull();
});
