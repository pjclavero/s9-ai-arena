// @vitest-environment jsdom
/** v1x · Pantallas de los tres Elo (#/ratings) y de los perfiles (#/rating-profiles). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

vi.mock("../src/api.js", async () => ({
  ...(await vi.importActual<typeof import("../src/api.js")>("../src/api.js")),
  api: vi.fn(),
}));
import { api } from "../src/api.js";
import { ApiRequestError } from "../src/errors.js";
import { parseView, RatingsPage, type History, type Ladder } from "../src/pages/competition/RatingsPage.js";
import {
  RatingProfilesPage,
  type Comparison,
  type Profile,
  type ProfilesView,
} from "../src/pages/competition/RatingProfilesPage.js";

const apiMock = api as unknown as ReturnType<typeof vi.fn>;
afterEach(cleanup);
beforeEach(() => {
  apiMock.mockReset();
  window.location.hash = "";
});

const ladder: Ladder = {
  seasonId: "season-1",
  profile: null,
  total: 3,
  rows: [
    {
      rank: 1,
      subjectId: "t1",
      name: "Rojos",
      version: null,
      rating: 1012.34,
      wins: 1,
      losses: 0,
      draws: 0,
      status: "ranked",
    },
    {
      rank: null,
      subjectId: null,
      name: "Bot privado",
      version: null,
      rating: 1000,
      wins: 1,
      losses: 1,
      draws: 0,
      status: "provisional",
    },
  ],
};
/** Las temporadas vienen de `GET /seasons`; lo demás, de `reply`. */
const SEASONS = {
  currentSeasonId: "season-1",
  items: [
    { id: "season-1", name: "Primavera", kind: "official", state: "active" },
    { id: "season-0", name: "Invierno", kind: "official", state: "closed" },
  ],
};
function serveRatings(reply: () => unknown) {
  apiMock.mockImplementation(async (_method: string, path: string) => (path === "/seasons" ? SEASONS : reply()));
}
const teamHistory: History = {
  seasonId: "season-1",
  subject: { name: "Rojos", version: null },
  rating: 1020,
  base: { value: 1008, fromSeasonId: "season-0", inherited: 1008 },
  events: [
    {
      battleId: "b1",
      before: 1008,
      delta: 12,
      after: 1020,
      reverted: false,
      at: "2027-01-01T10:00:00Z",
      botVersion: null,
      rival: { teamId: "t2", name: "Azules" },
      members: [
        { botId: "x", name: "Uno", version: 2 },
        { botId: null, name: "Bot privado", version: null },
      ],
    },
  ],
};

describe("#/ratings", () => {
  it("la dirección manda; lo que no se entiende cae en lo habitual", () => {
    expect(parseView("#/ratings?scope=team&season=s2&mode=team_deathmatch&subject=t1")).toEqual({
      scope: "team",
      season: "s2",
      mode: "team_deathmatch",
      subject: "t1",
    });
    expect(parseView("#/ratings?scope=toString&mode=__proto__")).toMatchObject({ scope: "bot", mode: "deathmatch" });
  });

  it("lista de equipos: puesto, enlace al historial, y sin enlace para un bot privado", async () => {
    serveRatings(() => ladder);
    render(<RatingsPage route="#/ratings?scope=team&mode=team_deathmatch" />);
    const rows = await screen.findAllByTestId("ratings-row");
    expect(apiMock).toHaveBeenCalledWith("GET", "/ratings?scope=team&seasonId=current&mode=team_deathmatch");
    expect([...rows[0].querySelectorAll("td")].map((td) => td.textContent)).toEqual(["1", "Rojos", "1012.3", "1-0-0"]);
    expect(within(rows[0]).getByRole("link").getAttribute("href")).toContain("subject=t1");
    expect(rows[1].textContent).toContain("Provisional");
    expect(within(rows[1]).queryByRole("link")).toBeNull();
    expect(screen.getByText("Se ven los 2 primeros de 3.")).toBeTruthy();
  });

  it("historial de equipo: de dónde partió, rival y quién jugó", async () => {
    serveRatings(() => teamHistory);
    render(<RatingsPage route="#/ratings?scope=team&subject=t1" />);
    const row = await screen.findByTestId("ratings-event");
    expect(apiMock.mock.calls.map((c) => c[1])).toContain(
      "/ratings/history?scope=team&seasonId=current&mode=deathmatch&subjectId=t1",
    );
    expect(row.textContent).toContain("Azules");
    expect(row.textContent).toContain("Uno v2, Bot privado");
    expect(row.textContent).toContain("+12");
    expect(screen.getByTestId("ratings-base").textContent).toBe("Empezó la temporada con 1008, heredado de Invierno.");
  });

  it("cambiar la temporada cambia la dirección y conserva lo demás", async () => {
    serveRatings(() => ladder);
    render(<RatingsPage route="#/ratings?scope=bot_version" />);
    await screen.findAllByTestId("ratings-row");
    const names = [...screen.getByTestId("ratings-season").querySelectorAll("option")].map((o) => o.textContent);
    expect(names).toEqual(["Primavera (la vigente)", "Invierno (cerrada)"]);
    fireEvent.change(screen.getByTestId("ratings-season"), { target: { value: "season-0" } });
    expect(parseView(window.location.hash)).toMatchObject({ scope: "bot_version", season: "season-0" });
  });

  it("vacía lo dice; un fallo se anuncia y no parece una lista vacía", async () => {
    serveRatings(() => ({ ...ladder, rows: [], total: 0 }));
    const { unmount } = render(<RatingsPage route="#/ratings?scope=team" />);
    expect((await screen.findByTestId("ratings-empty")).textContent).toContain("Ningún equipo");
    unmount();
    serveRatings(() => ({ ...ladder, seasonId: null, rows: [], total: 0 }));
    const second = render(<RatingsPage route="#/ratings" />);
    expect((await screen.findByTestId("ratings-empty")).textContent).toContain("ninguna temporada oficial abierta");
    second.unmount();
    serveRatings(() => {
      throw new ApiRequestError(500, { message: "x" });
    });
    render(<RatingsPage route="#/ratings" />);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.queryByTestId("ratings-empty")).toBeNull();
  });
});

const base: Profile = {
  id: "p1",
  name: "Invierno",
  version: 3,
  initial: 1000,
  k: 24,
  modes: ["team_deathmatch"],
  teamSizes: [4],
  minBattles: 0,
  inactivityDays: null,
  carry: { policy: "reset" },
  assignable: true,
  examples: { evenWin: 12, previous: 1200, opensAt: 1000 },
};
const profiles: ProfilesView = {
  profiles: [
    base,
    {
      ...base,
      id: "p2",
      name: "Mitad",
      assignable: false,
      carry: { policy: "partial", fraction: 0.5, fromSeasonId: "season-0" },
      examples: { evenWin: 12, previous: 1200, opensAt: 1100 },
    },
  ],
  seasons: [
    {
      seasonId: "season-2",
      name: "Verano",
      kind: "official",
      state: "draft",
      active: false,
      locked: false,
      profile: base,
    },
    {
      seasonId: "season-1",
      name: "Primavera",
      kind: "official",
      state: "active",
      active: true,
      locked: true,
      profile: null,
    },
  ],
  limits: {
    name: 64,
    initial: { min: 100, max: 3000 },
    k: { min: 1, max: 100 },
    modes: ["deathmatch", "team_deathmatch"],
    teamSizes: [1, 2, 3, 4],
    minBattles: { min: 0, max: 1000 },
    inactivityDays: { min: 1, max: 3650 },
    fraction: { min: 0.05, max: 0.95 },
  },
  defaults: { initial: 1000, k: 24 },
};
/** Responde a la lectura de la página; `other`, a lo demás. */
function serve(other: (method: string, path: string, body: unknown) => unknown = () => null) {
  apiMock.mockImplementation(async (method: string, path: string, body: unknown) =>
    method === "GET" && path === "/admin/rating-profiles" ? profiles : other(method, path, body),
  );
}

describe("#/rating-profiles", () => {
  it("crear parte de 1000 y 24 y manda lo elegido", async () => {
    serve();
    render(<RatingProfilesPage />);
    fireEvent.click(await screen.findByTestId("rating-profile-new"));
    const form = within(screen.getByTestId("rating-profile-form"));
    expect((form.getByLabelText("Elo inicial") as HTMLInputElement).value).toBe("1000");
    expect((form.getByLabelText("K") as HTMLInputElement).value).toBe("24");
    fireEvent.change(form.getByLabelText("Nombre"), { target: { value: "Nuevo" } });
    fireEvent.click(form.getByLabelText("1 contra 1"));
    fireEvent.click(form.getByTestId("rating-profile-save"));
    await waitFor(() => expect(screen.queryByTestId("rating-profile-form")).toBeNull());
    expect(apiMock).toHaveBeenCalledWith("POST", "/admin/rating-profiles", {
      name: "Nuevo",
      initial: 1000,
      k: 24,
      modes: ["deathmatch", "team_deathmatch"],
      teamSizes: [2, 3, 4],
      minBattles: 0,
      inactivityDays: null,
      carry: { policy: "reset" },
    });
  });

  it("si otro lo cambió, se dice y el formulario conserva lo escrito", async () => {
    serve(() => {
      throw new ApiRequestError(409, { error: "version_conflict", message: "El perfil cambió mientras lo mirabas" });
    });
    render(<RatingProfilesPage />);
    fireEvent.click(await screen.findByLabelText("Editar Invierno"));
    const form = within(screen.getByTestId("rating-profile-form"));
    fireEvent.change(form.getByLabelText("K"), { target: { value: "30" } });
    fireEvent.click(form.getByTestId("rating-profile-save"));
    expect((await screen.findByTestId("rating-profiles-error")).textContent).toContain("El perfil cambió");
    expect((form.getByLabelText("K") as HTMLInputElement).value).toBe("30");
    expect(apiMock.mock.calls.find((c) => c[0] === "PUT")![2]).toMatchObject({ version: 3, k: 30 });
  });

  it("la herencia parcial se ve como propuesta y no se ofrece a las temporadas", async () => {
    serve();
    render(<RatingProfilesPage />);
    expect(await screen.findAllByTestId("rating-profile-pending")).toHaveLength(1);
    const form = within(screen.getByTestId("rating-season-form"));
    const options = [...form.getByLabelText("Perfil").querySelectorAll("option")].map((o) => o.textContent);
    expect(options).toEqual(["Reglas de siempre (1000 y la K del torneo)", "Invierno"]);
    const seasons = [...form.getByLabelText("Temporada").querySelectorAll("option")].map((o) => o.textContent);
    expect(seasons).toEqual(["Verano"]); // la que ya tiene batallas no se ofrece
    fireEvent.change(form.getByLabelText("Perfil"), { target: { value: "p1" } });
    fireEvent.click(form.getByTestId("rating-season-save"));
    await waitFor(() =>
      expect(apiMock).toHaveBeenCalledWith("PUT", "/admin/rating-seasons/season-2", {
        profileId: "p1",
        profileVersion: 3,
      }),
    );
  });

  it("comparar: enseña cada diferencia, y al cambiar la temporada el resultado anterior se retira", async () => {
    const empty = { battles: 2, subjects: 2, total: 0, differences: [] };
    const result: Comparison = {
      ok: false,
      beforeScopes: 4,
      outsideProfile: 2,
      scopes: [
        { scope: "bot", ...empty },
        { scope: "bot_version", ...empty },
        {
          scope: "team",
          ...empty,
          total: 1,
          differences: [{ kind: "rating", name: "Rojos", battleId: null, stored: "1", recomputed: "1012" }],
        },
      ],
    };
    serve(() => result);
    render(<RatingProfilesPage />);
    fireEvent.click(await screen.findByTestId("rating-compare-run"));
    const row = await screen.findByTestId("rating-difference");
    expect(row.textContent).toContain("Rojos");
    expect(screen.getByTestId("rating-compare-status").textContent).toBe("Diferencias: 1.");
    expect(screen.getByTestId("rating-compare-before").textContent).toContain("anteriores a los otros dos: 4.");
    expect(screen.getByTestId("rating-compare-outside").textContent).toContain("perfil de la temporada: 2.");
    expect(apiMock).toHaveBeenLastCalledWith("GET", "/admin/ratings/compare?seasonId=season-1&mode=deathmatch");
    const panel = within(screen.getByTestId("rating-compare"));
    fireEvent.change(panel.getByLabelText("Temporada"), { target: { value: "season-2" } });
    expect(screen.queryByTestId("rating-difference")).toBeNull();
  });
});
