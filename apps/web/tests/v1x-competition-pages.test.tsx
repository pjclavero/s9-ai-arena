// @vitest-environment jsdom
/** v1x:A · Temporadas fuera de Administración (ranking, alta y ficha de torneo, ficha del bot) y campeonatos. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("../src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/api.js")>()),
  api: vi.fn(),
}));

import { api } from "../src/api.js";
import { RankingPage } from "../src/pages/RankingPage.js";
import { BotRatingSection } from "../src/pages/BotRatingSection.js";
import { ChampionshipsPage } from "../src/pages/competition/ChampionshipsPage.js";
import {
  CompetitionFields,
  DEFAULT_COMPETITION,
  TournamentCompetitionLine,
  competitionBody,
} from "../src/pages/competition/TournamentCompetition.js";
import type { Season } from "../src/pages/competition/seasons.js";
import { V1_RULES } from "../../../packages/competition/templates.js";

const apiMock = api as unknown as ReturnType<typeof vi.fn>;
const season = (id: string, name: string, extra: Partial<Season> = {}): Season => ({
  id,
  name,
  kind: "official",
  state: "active",
  startsAt: "2027-01-01T00:00:00.000Z",
  closedAt: null,
  rulesSummary: null,
  ratingProfileId: null,
  version: 1,
  ...extra,
});
const SPRING = season("season-2", "Primavera");
const OLD = season("season-3", "Invierno", { state: "closed", closedAt: "2026-12-01T12:00:00.000Z" });
const TESTS = season("season-1", "Pruebas de la V1", { kind: "test" });
const row = (botName: string) => ({ rank: 1, botId: botName, botName, rating: 1000, wins: 1, losses: 0, draws: 0 });

let routes: Record<string, unknown>;
const calls = (method: string) => apiMock.mock.calls.filter((c) => c[0] === method);
const choose = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } });
const optionsOf = (testId: string) =>
  [...screen.getByTestId(testId).querySelectorAll("option")].map((o) => o.textContent);

beforeEach(() => {
  routes = { "GET /seasons": { currentSeasonId: "season-2", items: [SPRING, OLD] } };
  apiMock.mockReset();
  apiMock.mockImplementation(async (method: string, path: string) => {
    const r = routes[`${method} ${path}`];
    if (r === undefined) throw new Error(`sin respuesta para ${method} ${path}`);
    return r;
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("v1x:A · ranking por temporada", () => {
  it("enseña la vigente y, al elegir otra, pide la suya y dice que está cerrada", async () => {
    routes["GET /standings?mode=deathmatch&seasonId=season-2"] = [row("Nuevo")];
    routes["GET /standings?mode=deathmatch&seasonId=season-3"] = [row("Antiguo")];
    render(<RankingPage />);
    expect((await screen.findByTestId("ranking-row")).textContent).toContain("Nuevo");
    expect(optionsOf("ranking-season")).toEqual(["Primavera", "Invierno (cerrada)"]);
    choose("ranking-season", "season-3");
    await waitFor(() => expect(screen.getByTestId("ranking-row").textContent).toContain("Antiguo"));
    expect(screen.getByTestId("ranking-season-note").textContent).toContain("Cerrada el");
  });

  it("sin ninguna abierta lo dice, y enseña la última cerrada o ninguna, pero no una de pruebas", async () => {
    routes["GET /seasons"] = { currentSeasonId: null, items: [TESTS, OLD] };
    routes["GET /standings?mode=deathmatch&seasonId=season-3"] = [row("Antiguo")];
    render(<RankingPage />);
    expect((await screen.findByTestId("ranking-row")).textContent).toContain("Antiguo");
    expect(screen.getByTestId("ranking-no-season")).toBeTruthy();
    cleanup();
    apiMock.mockClear();
    routes["GET /seasons"] = { currentSeasonId: null, items: [TESTS] };
    render(<RankingPage />);
    expect((await screen.findByTestId("ranking-no-season")).textContent).toContain("cuando se abra la siguiente");
    expect(calls("GET").map((c) => c[1])).toEqual(["/seasons"]);
    expect(optionsOf("ranking-season")).toEqual(["Elige una", "Pruebas de la V1 (de pruebas)"]);
  });

  it("si fallan las temporadas, enseña la vigente y lo avisa", async () => {
    delete routes["GET /seasons"];
    routes["GET /standings?mode=deathmatch"] = [row("Nuevo")];
    render(<RankingPage />);
    expect((await screen.findByTestId("ranking-row")).textContent).toContain("Nuevo");
    expect(screen.getByTestId("ranking-seasons-failed")).toBeTruthy();
  });
});

describe("v1x:A · torneos y ficha del bot", () => {
  it("al crear, sólo viaja lo que se aparta de un torneo oficial en la vigente", async () => {
    expect(competitionBody(DEFAULT_COMPETITION)).toEqual({});
    expect(competitionBody({ seasonId: "season-1", purpose: "friendly" })).toEqual({
      seasonId: "season-1",
      purpose: "friendly",
    });
    routes["GET /seasons"] = { currentSeasonId: "season-2", items: [SPRING, OLD, TESTS] };
    const onChange = vi.fn();
    render(<CompetitionFields value={DEFAULT_COMPETITION} onChange={onChange} />);
    await screen.findByTestId("tournament-season");
    expect(optionsOf("tournament-season")).toEqual(["Primavera", "Pruebas de la V1 (de pruebas)"]); // sin la cerrada
    choose("tournament-purpose", "test");
    expect(onChange).toHaveBeenCalledWith({ seasonId: "", purpose: "test" });
    expect((screen.getByTestId("tournament-season") as HTMLSelectElement).required).toBe(false);
    cleanup();
    // Sin oficial abierta hay que elegir una de pruebas, y se dice por qué.
    routes["GET /seasons"] = { currentSeasonId: null, items: [TESTS] };
    render(<CompetitionFields value={DEFAULT_COMPETITION} onChange={onChange} />);
    expect((await screen.findByTestId("tournament-no-season")).textContent).toContain(
      "No hay ninguna temporada oficial",
    );
    expect((screen.getByTestId("tournament-season") as HTMLSelectElement).required).toBe(true);
  });

  it("la ficha dice dónde cuenta y sólo deja cambiar de temporada a quien gestiona un torneo sin jugar", async () => {
    routes["GET /seasons"] = { currentSeasonId: "season-2", items: [SPRING, TESTS] };
    routes["PUT /tournaments/t1/season"] = {};
    const t = { id: "t1", purpose: "friendly" as const, season: SPRING, seasonLocked: false, viewerCanManage: true };
    const onChanged = vi.fn();
    render(<TournamentCompetitionLine tournament={t} onChanged={onChanged} />);
    expect(screen.getByTestId("tournament-competition").textContent).toBe(
      "Temporada: Primavera · Amistoso: no cambia el rating ni la clasificación",
    );
    await screen.findByTestId("tournament-new-season");
    choose("tournament-new-season", "season-1");
    fireEvent.click(screen.getByTestId("tournament-season-save"));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(calls("PUT")[0]).toEqual(["PUT", "/tournaments/t1/season", { seasonId: "season-1" }]);
    for (const other of [{ seasonLocked: true }, { viewerCanManage: false }]) {
      cleanup();
      apiMock.mockClear();
      render(<TournamentCompetitionLine tournament={{ ...t, ...other }} onChanged={onChanged} />);
      expect(screen.getByTestId("tournament-competition")).toBeTruthy();
      expect(apiMock).not.toHaveBeenCalled();
    }
  });

  it("el historial del bot nombra las temporadas y no llama vigente a una que no lo es", async () => {
    routes["GET /bots/b1/rating-history?seasonId=current&mode=deathmatch"] = {
      seasonId: "season-1",
      mode: "deathmatch",
      rating: 1000,
      events: [],
      seasons: ["season-1", "season-3"],
      seasonDetails: [TESTS, OLD],
    };
    render(<BotRatingSection botId="b1" />);
    await screen.findByTestId("bot-rating-empty");
    expect(optionsOf("bot-rating-season")).toEqual(["Pruebas de la V1 (de pruebas)", "Invierno (cerrada)"]);
  });
});

describe("v1x:A · campeonatos", () => {
  const CUP = {
    id: "c1",
    seasonId: "season-2",
    name: "Gran Premio",
    state: "draft",
    participantKind: "bot",
    template: null,
    templateName: null,
    rules: null,
    version: 3,
    tournaments: [
      { tournamentId: "t1", name: "Uno", state: "open", stage: 1 },
      { tournamentId: "t2", name: "Dos", state: "open", stage: 2 },
    ],
  };
  const T = { id: "t3", name: "Tres", state: "open", format: "league", seasonId: "season-2", purpose: "official" };
  const admin = { id: "me", roles: ["admin"] } as never;
  const template = (
    templateId: string,
    name: string,
    kind: string,
    bestResults: number | null,
    scope = "platform",
  ) => ({
    templateId,
    name,
    kind,
    scope,
    version: 2,
    archived: false,
    scoring: { ...V1_RULES, byPosition: [25, 18], bestResults },
  });
  beforeEach(() => {
    routes["GET /rule-templates"] = {
      items: [
        template("p1", "Por puestos", "championship", 6),
        template("p2", "Liga", "league", null),
        template("p3", "De otro", "championship", 2, "organizer"),
      ],
    };
  });

  it("la clasificación enseña la cuenta, lo descartado y lo que aún no suma; la de un bot privado, no", async () => {
    const line = { rank: 1, wins: 2, draws: 0, losses: 0, scoreDiff: 3, tiebreak: null, classified: true };
    routes["GET /championships"] = {
      items: [{ ...CUP, state: "active", templateName: "Por puestos", template: { templateId: "p1", version: 2 } }],
    };
    routes["GET /championships/c1/table"] = {
      frozen: true,
      scoring: template("p1", "", "", 1).scoring,
      battlesWithoutStats: 0,
      rows: [
        {
          ...line,
          name: "Alfa",
          participantId: "b1",
          total: 50,
          participations: 2,
          contributions: [
            { ref: "t1", label: "Uno · puesto 2", raw: 18, multiplied: 18, counted: false },
            { ref: "t2", label: "Dos · puesto 1 · ×2", raw: 25, multiplied: 50, counted: true },
          ],
        },
        { ...line, rank: 2, name: "Bot privado", participantId: null, total: 36, participations: 1, contributions: [] },
      ],
      skipped: [{ tournamentId: "t3", label: "Tres", reason: "not_finished", state: "open" }],
    };
    render(<ChampionshipsPage me={null} />);
    fireEvent.click(await screen.findByTestId("championship-table-c1"));
    const table = await screen.findByTestId("championship-standings");
    expect(table.textContent).toContain("Plantilla Por puestos, versión 2. Fijadas al abrir el campeonato");
    expect(screen.getByTestId("championship-skipped").textContent).toBe("Tres · inscripciones abiertas");
    fireEvent.click(screen.getByLabelText("Ver la cuenta de Alfa"));
    expect([...screen.getByTestId("points-detail").querySelectorAll("li")].map((l) => l.textContent)).toEqual([
      "Uno · puesto 2: 18 · descartado, no suma",
      "Dos · puesto 1 · ×2: 25 → 50",
    ]);
    fireEvent.click(screen.getByLabelText("Ver la cuenta de Bot privado"));
    expect(screen.getByTestId("points-detail").textContent).toContain("su cuenta no se enseña");
  });

  it("en uno cerrado, un administrador ve qué se anuló después; los demás, no", async () => {
    const closed = { ...CUP, state: "closed", tournaments: [] };
    const late = [{ battleId: "b9", tournamentId: "t1", at: "2027-01-02T10:00:00.000Z" }];
    for (const [me, annulledAfterClose, shown] of [
      [admin, late, true],
      [admin, [], false],
      [null, undefined, false],
    ] as const) {
      routes["GET /championships"] = { items: [{ ...closed, annulledAfterClose }] };
      render(<ChampionshipsPage me={me} />);
      await screen.findByTestId("championship-c1");
      const notice = screen.queryByTestId("championship-annulled-c1");
      expect(!!notice).toBe(shown);
      if (shown) expect(notice!.querySelector("a")!.getAttribute("href")).toBe("#/battles/b9");
      cleanup();
    }
  });

  it("las reglas se eligen en el borrador, sólo entre las de campeonato, y abierto ya no se ofrecen", async () => {
    routes["GET /championships"] = { items: [CUP] };
    routes["PUT /championships/c1/rules"] = CUP;
    render(<ChampionshipsPage me={admin} />);
    const form = await screen.findByTestId("championship-rules");
    const select = form.querySelector("select")!;
    expect([...select.options].map((o) => o.value)).toEqual(["", "p1"]);
    fireEvent.change(select, { target: { value: "p1" } });
    expect(form.textContent).toContain("Cuentan los 6 mejores resultados");
    fireEvent.click(screen.getByTestId("championship-rules-save"));
    await waitFor(() => expect(calls("PUT")).toHaveLength(1));
    expect(calls("PUT")[0].slice(1)).toEqual([
      "/championships/c1/rules",
      { version: 3, templateId: "p1", templateVersion: 2 },
    ]);
    cleanup();
    routes["GET /championships"] = { items: [{ ...CUP, state: "active" }] };
    render(<ChampionshipsPage me={admin} />);
    await screen.findByTestId("championship-close-c1");
    expect(screen.queryByTestId("championship-rules")).toBeNull();
  });

  it("quien no es administrador los ve sin botones", async () => {
    routes["GET /championships"] = { items: [CUP] };
    render(<ChampionshipsPage me={null} />);
    const card = await screen.findByTestId("championship-c1");
    expect([...card.querySelectorAll("li")].map((l) => l.textContent)).toEqual([
      "Uno · inscripciones abiertas",
      "Dos · inscripciones abiertas",
    ]);
    // Sólo puede mirar la clasificación.
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["Ver la clasificación y las reglas"]);
    expect(screen.queryByTestId("championship-create")).toBeNull();
  });

  it("se eligen y ordenan los torneos que encajan, y se guarda la lista entera con la versión leída", async () => {
    routes["GET /championships"] = { items: [CUP] };
    routes["GET /tournaments?limit=100"] = {
      items: [
        { ...T, championshipId: null },
        { ...T, id: "x1", name: "Amistoso", purpose: "friendly", championshipId: null },
        { ...T, id: "x2", name: "De otro", championshipId: "c9" },
        { ...T, id: "x3", name: "De otra temporada", seasonId: "season-3", championshipId: null },
      ],
      nextCursor: "p2",
    };
    routes["GET /tournaments?limit=100&cursor=p2"] = {
      items: [{ ...T, id: "x4", name: "Equipos", format: "teams", championshipId: null }],
    };
    routes["PUT /championships/c1/tournaments"] = CUP;
    render(<ChampionshipsPage me={admin} />);
    fireEvent.click(await screen.findByTestId("championship-edit-c1"));
    await screen.findByTestId("stage-picker");
    expect(optionsOf("stage-add")).toHaveLength(2);
    choose("stage-add", "t3");
    fireEvent.click(screen.getByLabelText("Subir Tres"));
    fireEvent.click(screen.getByLabelText("Quitar Uno"));
    fireEvent.click(screen.getByTestId("stage-save"));
    await waitFor(() => expect(calls("PUT")).toHaveLength(1));
    expect(calls("PUT")[0].slice(1)).toEqual([
      "/championships/c1/tournaments",
      { version: 3, tournamentIds: ["t3", "t2"] },
    ]);
  });

  it("se le puede cambiar el nombre", async () => {
    routes["GET /championships"] = { items: [CUP] };
    routes["PATCH /championships/c1"] = CUP;
    render(<ChampionshipsPage me={admin} />);
    fireEvent.click(await screen.findByTestId("championship-rename-c1"));
    choose("championship-new-name", "Gran Premio de Verano");
    fireEvent.click(screen.getByTestId("championship-rename-save"));
    await waitFor(() => expect(calls("PATCH")).toHaveLength(1));
    expect(calls("PATCH")[0].slice(1)).toEqual(["/championships/c1", { version: 3, name: "Gran Premio de Verano" }]);
    await waitFor(() => expect(screen.queryByTestId("championship-new-name")).toBeNull());
  });

  it("abrir pide confirmación, y un rechazo se enseña y recarga", async () => {
    routes["GET /championships"] = { items: [CUP] };
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValue(true);
    render(<ChampionshipsPage me={admin} />);
    fireEvent.click(await screen.findByTestId("championship-open-c1"));
    expect(calls("POST")).toEqual([]);
    fireEvent.click(screen.getByTestId("championship-open-c1"));
    await screen.findByTestId("championship-error");
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(calls("POST")[0].slice(1)).toEqual(["/championships/c1/state", { version: 3, state: "active" }]);
    await waitFor(() => expect(calls("GET").filter((c) => c[1] === "/championships")).toHaveLength(2));
  });
});
