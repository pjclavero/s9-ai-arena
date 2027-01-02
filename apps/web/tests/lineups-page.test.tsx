// @vitest-environment jsdom
/** v1x:D · Pantalla de alineaciones: capitán, miembro, quien organiza y alguien que sólo mira. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../src/api.js", async (original) => ({ ...(await original<object>()), api: vi.fn() }));
import { api, ApiRequestError } from "../src/api.js";
import { LineupsPage } from "../src/pages/competition/LineupsPage.js";
import { emptySidesText } from "../src/battle-result.js";
import { BattlesBoard } from "../src/pages/TournamentDetailPage.js";
import { teamCapsText, timeLeft, when } from "../src/pages/competition/lineup-model.js";

const T = "t-1";
const TEAM = "team-1";
const bots = ["Alfa", "Beta", "Gamma"];
const ref = (i: number) => ({ botId: `b${i}`, version: 1 });
const choice = { starters: [0, 1].map((i) => ({ slot: i + 1, bot: ref(i) })), reserves: [ref(2)] };
const policy = {
  policy: "strategic",
  starters: 2,
  maxReserves: 1,
  lockMinutesBefore: 10,
  maxChanges: null,
  allow: { code: false, chassis: false, weapons: false, equipment: false },
  reveal: "at_start",
  scope: "any_match",
  windows: {},
  firstMatchAt: null,
  roundIntervalMinutes: 60,
};
const view = (extra: object = {}) => ({
  tournament: { id: T, name: "Copa", state: "running", mode: "team_deathmatch" },
  team: { id: TEAM, name: "Rojos" },
  serverTime: "2027-01-10T10:00:00Z",
  policy,
  canEdit: true,
  roster: bots.map((name, i) => ({
    botId: `b${i}`,
    name,
    reserve: i === 2,
    own: true,
    versions: [{ version: 1, unavailable: null }],
  })),
  reservesEditable: false,
  reservesVersion: 0,
  default: { editable: true, lineup: null, fallback: choice },
  matches: [
    {
      matchId: "m1",
      round: 1,
      side: "home",
      opponent: "Azules",
      startsAt: "2027-01-10T12:15:00Z",
      lockAt: "2027-01-10T12:05:00Z",
      locked: false,
      started: false,
      editable: true,
      lineup: null,
    },
  ],
  history: [],
  ...extra,
});

let calls: { method: string; path: string; body?: any }[];
let answers: Record<string, unknown>;
beforeEach(() => {
  calls = [];
  answers = {
    "GET /tournaments?limit=100": { items: [{ id: T, name: "Copa", format: "teams" }] },
    "GET /teams?limit=100": { items: [{ id: TEAM, name: "Rojos", isMember: true, bots: [] }] },
    [`GET /tournaments/${T}`]: { mapPool: ["mvp-arena-01"], viewerCanManage: false },
    [`GET /tournaments/${T}/roster-policy`]: { tournamentId: T, teamSize: 2, policy, version: 1, editable: false },
    [`GET /tournaments/${T}/matches`]: { matches: [{ id: "m1", round: 1, slot: "R1M1" }] },
    [`GET /tournaments/${T}/teams/${TEAM}/lineups`]: view(),
    [`GET /teams/${TEAM}/lineup-presets`]: { items: [] },
    "GET /formations": { items: [] },
  };
  vi.mocked(api).mockImplementation(async (method: string, path: string, body?: unknown) => {
    calls.push({ method, path, body });
    const a = answers[`${method} ${path}`];
    if (a instanceof Error) throw a;
    if (a === undefined) throw new Error(`petición inesperada: ${method} ${path}`);
    return a as never;
  });
});
afterEach(cleanup);
const show = () => render(<LineupsPage route={`#/lineups?tournament=${T}`} />);

describe("pantalla de alineaciones", () => {
  it("el capitán ve el plazo, cambia un titular por el suplente y lo guarda", async () => {
    const user = userEvent.setup();
    const save = `PUT /tournaments/${T}/teams/${TEAM}/lineups/m1`;
    answers[save] = view();
    show();
    const card = within(await screen.findByTestId("lineup-match-m1"));
    expect(card.getByText(/faltan 2 h y 5 min/)).toBeTruthy();
    await user.click(card.getByRole("button", { name: "Preparar" }));
    const button = card.getByRole("button", { name: "Guardar alineación" }) as HTMLButtonElement;
    await user.selectOptions(card.getByLabelText("Titular 2"), "b2@1");
    expect(button.disabled).toBe(true);
    expect(card.getByText("Gamma aparece dos veces")).toBeTruthy();
    await user.selectOptions(card.getByLabelText("Suplente 1"), "b1@1");
    await user.click(button);
    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(await screen.findByText("Cambios guardados.")).toBeTruthy();
    expect(calls.find((c) => c.method === "PUT")!.body).toEqual({
      starters: [
        { slot: 1, botId: "b0", version: 1 },
        { slot: 2, botId: "b2", version: 1 },
      ],
      reserves: [{ botId: "b1", version: 1 }],
      formationId: null,
      version: 0,
    });
  });

  it("elige una formación del equipo que valga, y conserva la copia de una borrada", async () => {
    const user = userEvent.setup();
    const slot = (n: number) => ({ slot: n, forward: 0, right: n, heading: 0, turretHeading: 0 });
    const form = (id: string, extra: object = {}) => ({
      id,
      ownerTeamId: TEAM,
      name: `Forma ${id}`,
      shape: "custom",
      slots: [slot(1), slot(2)],
      map: null,
      version: 1,
      ...extra,
    });
    answers["GET /formations"] = {
      items: [
        form("buena"),
        form("ajena", { ownerTeamId: null }),
        form("corta", { slots: [slot(1)] }),
        form("mapa", { map: { mapId: "m", mapVersion: 1 } }),
      ],
    };
    const formation = { formationId: "vieja", name: "Cuña", version: 2 };
    const lineup = { ...choice, formationId: "vieja", formation, state: "draft", resolution: null, version: 3 };
    answers[`GET /tournaments/${T}/teams/${TEAM}/lineups`] = view({
      default: { editable: true, lineup: { ...lineup, issues: [] }, fallback: choice },
    });
    const save = `/tournaments/${T}/teams/${TEAM}/lineups/default`;
    answers[`PUT ${save}`] = view();
    show();
    const panel = within(await screen.findByTestId("lineup-default"));
    const select = (await panel.findByLabelText("Formación de salida")) as HTMLSelectElement;
    await panel.findByRole("option", { name: "Forma buena" });
    expect([...select.options].map((o) => o.text)).toEqual([
      "La de la preparación del torneo",
      "Forma buena",
      "Cuña (copia guardada)",
    ]);
    expect(select.value).toBe("vieja");
    await user.selectOptions(select, "buena");
    await user.click(panel.getByRole("button", { name: "Guardar alineación" }));
    await waitFor(() => expect(calls.some((c) => c.path === save)).toBe(true));
    expect(calls.find((c) => c.path === save)!.body).toMatchObject({ formationId: "buena", version: 3 });
  });

  it("si llega tarde, enseña el motivo del servidor y no dice que se guardó", async () => {
    const user = userEvent.setup();
    answers[`PUT /tournaments/${T}/teams/${TEAM}/lineups/default`] = new ApiRequestError(409, {
      error: "lineup_locked",
      message: "El plazo ya ha pasado: la alineación está bloqueada",
    } as never);
    show();
    const panel = within(await screen.findByTestId("lineup-default"));
    await user.click(panel.getByRole("button", { name: "Guardar alineación" }));
    expect((await panel.findByTestId("form-error")).textContent).toContain("El plazo ya ha pasado");
    expect(screen.queryByText("Cambios guardados.")).toBeNull();
  });

  it("bloqueada: sin botones, con la sustitución explicada", async () => {
    const lineup = {
      starters: [
        { slot: 1, bot: ref(0) },
        { slot: 2, bot: ref(2) },
      ],
      reserves: [],
      formationId: null,
      state: "locked",
      resolution: { source: "default", substitutions: [{ out: "b1", in: "b2", reason: "over_budget" }] },
      version: 1,
      issues: [],
    };
    const match = { ...view().matches[0], locked: true, editable: false, lineup };
    answers[`GET /tournaments/${T}/teams/${TEAM}/lineups`] = view({ matches: [match] });
    show();
    const card = within(await screen.findByTestId("lineup-match-m1"));
    expect(card.getByText("Alineación bloqueada")).toBeTruthy();
    expect(card.getByText(/Gamma sustituye a Beta: no cumple los límites del torneo/)).toBeTruthy();
    expect(card.queryByRole("button")).toBeNull();
  });

  it("un miembro que no es capitán no puede cambiar nada", async () => {
    const match = { ...view().matches[0], editable: false };
    answers[`GET /tournaments/${T}/teams/${TEAM}/lineups`] = view({
      canEdit: false,
      default: { editable: false, lineup: null, fallback: choice },
      matches: [match],
    });
    show();
    await screen.findByTestId("lineup-match-m1");
    expect(screen.queryByRole("button", { name: /Guardar|Preparar|Cambiar/ })).toBeNull();
  });

  it("quien mira sin equipo sólo sabe cuándo se revela", async () => {
    const user = userEvent.setup();
    answers["GET /teams?limit=100"] = { items: [] };
    answers[`GET /tournaments/${T}/matches/m1/lineups`] = {
      startsAt: "2027-01-10T12:15:00Z",
      lockAt: "2027-01-10T12:05:00Z",
      reveal: "at_start",
      revealed: false,
      teams: [],
    };
    show();
    await user.click(await screen.findByRole("button", { name: /Jornada 1/ }));
    expect(await screen.findByText(/son secretas hasta que empiece la batalla/)).toBeTruthy();
    expect(calls.some((c) => c.path.includes("/teams/"))).toBe(false);
  });

  it("quien organiza activa las alineaciones con fechas y partes", async () => {
    const user = userEvent.setup();
    answers["GET /teams?limit=100"] = { items: [] };
    answers[`GET /tournaments/${T}`] = { viewerCanManage: true };
    const path = `/tournaments/${T}/roster-policy`;
    answers[`GET ${path}`] = { tournamentId: T, teamSize: 2, policy: null, version: 0, editable: true };
    answers[`PUT ${path}`] = {};
    show();
    const form = within(await screen.findByRole("form", { name: "Cambiar las reglas de alineación" }));
    expect(screen.getByText(/no usa alineaciones/)).toBeTruthy();
    expect(form.queryByLabelText("Armas")).toBeNull();
    await user.selectOptions(form.getByLabelText("Tipo de inscripción"), "evolving");
    await user.click(form.getByLabelText("Armas"));
    await user.click(form.getByRole("button", { name: "Guardar reglas" }));
    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(calls.find((c) => c.method === "PUT")!.body).toMatchObject({
      version: 0,
      policy: { policy: "evolving", allow: { weapons: true }, windows: {}, maxReserves: 2, maxChanges: null },
    });
  });

  it("una batalla de torneo por jugar dice que la alineación es secreta, no que falte nadie", () => {
    const secret = "alineación secreta hasta que empiece la batalla";
    render(
      <BattlesBoard
        battles={[{ id: "x", status: "scheduled", round: 1, mode: "team_deathmatch", participants: [] }]}
      />,
    );
    expect(screen.getByText(secret)).toBeTruthy();
    expect(screen.queryByText("batalla sin participantes")).toBeNull();
    expect(emptySidesText("scheduled", false)).toBe("batalla sin participantes");
    expect(emptySidesText("failed", true)).toBe("batalla sin participantes");
  });

  it("sin nada que ver, un torneo terminado no promete batallas; una anulada lo dice", () => {
    const { rerender } = render(<BattlesBoard battles={[]} />);
    expect(screen.getByText(/se generan al cerrar las inscripciones/)).toBeTruthy();
    rerender(<BattlesBoard battles={[]} ended />);
    expect(screen.getByText("No hay batallas que puedas ver.")).toBeTruthy();
    const battle = { id: "x", status: "finished", round: 1, mode: "deathmatch", participants: [], annulled: true };
    rerender(<BattlesBoard battles={[battle]} ended />);
    expect(screen.getByTestId("finished-battles").textContent).toContain("(anulada)");
    expect(screen.getByTestId("battle-feed").textContent).toMatch(/1 terminada$/);
  });

  it("[LIM_WEB_EQUIPO] dice cuánto pueden sumar los titulares, y nada si el torneo no limita al equipo", () => {
    const caps = { botCredits: 1000, botMassKg: 2000, teamCredits: null, teamMassKg: null };
    expect(teamCapsText(caps)).toBe("");
    expect(teamCapsText(undefined)).toBe("");
    expect(teamCapsText({ ...caps, teamCredits: 3000, teamMassKg: 9000 })).toContain("3000 créditos y 9000 kg");
    expect(teamCapsText({ ...caps, teamMassKg: 9000 })).toContain("hasta 9000 kg.");
  });

  it("las reglas dicen cuándo empieza de verdad la primera jornada, y cuentan en singular", async () => {
    const planned = { ...policy, lockMinutesBefore: 1, firstMatchAt: "2027-01-10T08:00:00Z" };
    answers[`GET /tournaments/${T}/roster-policy`] = { tournamentId: T, teamSize: 2, policy: planned, version: 1 };
    show();
    const rules = async () => (await screen.findByTestId("roster-policy")).textContent;
    await waitFor(async () => expect(await rules()).toContain(`Primer enfrentamiento: ${when(planned.firstMatchAt)}`));
    expect(await rules()).toContain("hasta 1 suplente");
    expect(await rules()).toContain("1 minuto antes");
    cleanup();
    answers[`GET /tournaments/${T}/matches/m1/lineups`] = { startsAt: "2027-01-10T08:11:00Z" };
    show();
    await waitFor(async () =>
      expect(await rules()).toContain(`Primer enfrentamiento: ${when("2027-01-10T08:11:00Z")}`),
    );
  });

  it("dice el tiempo que falta en palabras", () => {
    const from = "2027-01-10T10:00:00Z";
    expect(timeLeft(from, "2027-01-12T13:00:00Z")).toBe("2 días y 3 h");
    expect(timeLeft(from, "2027-01-10T10:00:30Z")).toBe("menos de 1 min");
    expect(timeLeft(from, "2027-01-10T11:00:00Z")).toBe("1 h");
  });
});
