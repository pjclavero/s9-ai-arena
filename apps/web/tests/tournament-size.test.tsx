// @vitest-environment jsdom
/**
 * TD-085 · Tamaño de un torneo en la web (API simulada): previsualización al crear, validación con los límites que da la
 * API, ficha y ajustes. El servidor se prueba en apps/api/src/tournament-size.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("../src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/api.js")>()),
  api: vi.fn(),
}));

import { api, ApiRequestError } from "../src/api.js";
import { TournamentSettings } from "../src/pages/TournamentOptions.js";
import { durationText } from "../src/pages/TournamentSizePreview.js";
import { TournamentsPage } from "../src/pages/TournamentsPage.js";
import { SettingsPage } from "../src/pages/admin/SettingsPage.js";

const apiMock = api as unknown as ReturnType<typeof vi.fn>;
const ME = { id: "u1", displayName: "Ana", email: "a@a.es", roles: ["admin"], twoFactorEnabled: false };
let posts: Record<string, unknown>[] = [];

function serve(creationLimits?: { maxRoundsPerPairing: number; maxBattles: number }) {
  apiMock.mockImplementation(async (method: string, path: string, body?: Record<string, unknown>) => {
    if (method === "POST") {
      posts.push(body!);
      return { id: "t9" };
    }
    return path.startsWith("/tournaments") ? { items: [], creationLimits } : { items: [] };
  });
}
const LIMITS = { maxRoundsPerPairing: 10, maxBattles: 150 };
const text = (id: string) => screen.getByTestId(id).textContent ?? "";
const fill = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });
const choose = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const submit = () => {
  fireEvent.change(screen.getByLabelText("nombre del torneo"), { target: { value: "Copa" } });
  fireEvent.click(screen.getByTestId("create-tournament"));
};
async function open(limits?: typeof LIMITS) {
  serve(limits);
  render(<TournamentsPage me={ME} />);
  if (limits) await screen.findByTestId("tournament-size-fits");
}

beforeEach(() => {
  posts = [];
});
afterEach(() => {
  cleanup();
  apiMock.mockReset();
  window.location.hash = "";
});

describe("TD-085 · previsualización al crear", () => {
  it("TD085_WEB_TOTAL el total sigue al formato, a los participantes y a las partidas", async () => {
    await open(LIMITS);
    expect(text("tournament-size-total")).toBe("Con 8 participantes: 7 batallas (límite por torneo: 150).");
    choose("formato", "round_robin");
    expect(text("tournament-size-total")).toContain("28 batallas");
    fill("tournament-rounds", "3");
    expect(text("tournament-size-total")).toContain("84 batallas");
    fill("tournament-expected", "5");
    expect(text("tournament-size-total")).toContain("Con 5 participantes: 30 batallas");
    choose("formato", "double_elimination");
    expect(text("tournament-size-total")).toContain("entre 24 y 27 batallas");
    choose("formato", "teams");
    expect(text("tournament-size-total")).toContain("Con 5 equipos: 30 batallas");
  });

  it("TD085_WEB_CABEN dice cuántos caben y avisa al pasarse, sin impedir crear: el número es una previsión", async () => {
    await open(LIMITS);
    choose("formato", "round_robin");
    expect(text("tournament-size-fits")).toContain("hasta 17 participantes");
    expect(screen.getByTestId("tournament-size-fits").className).not.toContain("warn");
    fill("tournament-expected", "18");
    expect(screen.getByTestId("tournament-size-fits").className).toContain("warn");
    submit();
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(Object.keys(posts[0]).sort()).toEqual(["broadcast", "format", "mode", "name", "rulesetId"]);
  });

  it("TD085_WEB_DURACION la duración se marca como estimación y sale de lo medido en ese modo", async () => {
    await open(LIMITS);
    // 7 × 157 s y 7 × 349 s
    expect(text("tournament-size-duration")).toMatch(/^Duración estimada: 18 min, y hasta 41 min /);
    expect(text("tournament-size-duration")).toContain("orientativa");
    choose("modo", "team_deathmatch");
    expect(text("tournament-size-duration")).toMatch(/estimada: 40 min, y hasta 61 min .* 11 batallas/);
    expect(durationText(150 * 522)).toBe("21,8 h");
    expect(durationText(1)).toBe("1 min");
  });

  it("TD085_WEB_INCOMPLETO con un número que no vale no inventa un total", async () => {
    await open(LIMITS);
    for (const bad of ["", "1", "dos", "2.5"]) {
      fill("tournament-expected", bad);
      expect(text("tournament-size-total"), bad).toContain("Escribe al menos 2");
      expect(screen.queryByTestId("tournament-size-duration")).toBeNull();
    }
  });
});

describe("TD-085 · validación en el formulario", () => {
  it("TD085_WEB_PARTIDAS el máximo es el que dice la API: uno más no se envía y se explica en el campo", async () => {
    await open({ maxRoundsPerPairing: 4, maxBattles: 150 });
    fill("tournament-rounds", "5");
    submit();
    const rounds = screen.getByTestId("tournament-rounds");
    await waitFor(() => expect(rounds.getAttribute("aria-invalid")).toBe("true"));
    expect(screen.getByRole("alert").textContent).toContain("entre 1 y 4");
    expect(posts).toEqual([]);
    fill("tournament-rounds", "4");
    submit();
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0].roundsPerPairing).toBe(4);
  });

  it("TD085_WEB_MINIMO si no cabe ni un torneo de 2, lo dice y no se envía", async () => {
    await open({ maxRoundsPerPairing: 50, maxBattles: 10 });
    fill("tournament-rounds", "11");
    expect(text("tournament-size-fits")).toContain("no cabe ni un torneo de 2");
    submit();
    expect((await screen.findByRole("alert")).textContent).toContain("límite de 10 batallas");
    expect(posts).toEqual([]);
  });

  it("TD085_WEB_AVISO_PARTIDAS con más partidas de las permitidas avisa, en vez de decir cuántos caben", async () => {
    await open(LIMITS);
    fill("tournament-rounds", "10");
    expect(text("tournament-size-fits")).toContain("caben hasta 16 participantes");
    fill("tournament-rounds", "11");
    expect(text("tournament-size-fits")).toContain("como mucho 10 partidas por enfrentamiento");
    expect(text("tournament-size-fits")).not.toContain("caben");
    expect(screen.getByTestId("tournament-size-fits").className).toContain("warn");
  });

  it("TD085_WEB_REFRESCA si la API rechaza el tamaño, pide los límites de ahora y conserva lo escrito", async () => {
    for (const error of ["rounds_per_pairing_too_high", "tournament_too_many_battles"]) {
      let limits = LIMITS;
      apiMock.mockImplementation(async (method: string) => {
        if (method !== "POST") return { items: [], creationLimits: limits };
        limits = { maxRoundsPerPairing: 3, maxBattles: 20 };
        throw new ApiRequestError(400, { error, message: "No cabe" });
      });
      render(<TournamentsPage me={ME} />);
      await screen.findByTestId("tournament-size-fits");
      fill("tournament-rounds", "5");
      submit();
      await waitFor(() => expect(text("tournament-size-fits")).toContain("como mucho 3 partidas"));
      expect(screen.getByText("No cabe")).toBeTruthy();
      expect((screen.getByTestId("tournament-rounds") as HTMLInputElement).value).toBe("5");
      cleanup();
    }
  });

  it("TD085_WEB_SIN_LIMITES una API que no los da: se enseña el total y decide ella", async () => {
    await open();
    expect(text("tournament-size-total")).toBe("Con 8 participantes: 7 batallas.");
    expect(screen.queryByTestId("tournament-size-fits")).toBeNull();
    fill("tournament-rounds", "99");
    submit();
    await waitFor(() => expect(posts).toHaveLength(1));
  });
});

describe("TD-085 · ficha y ajustes", () => {
  it("TD085_WEB_FICHA enseña las batallas con lo inscrito y el límite del torneo", () => {
    const battlePlan = { participants: 8, minBattles: 14, maxBattles: 15, limit: 150 };
    render(<TournamentSettings tournament={{ battlePlan }} />);
    expect(text("tournament-settings-battles")).toBe("entre 14 y 15 batallas con 8 inscritos (límite: 150)");
    cleanup();
    render(<TournamentSettings tournament={{ battlePlan: { ...battlePlan, participants: 1 } }} />);
    expect(text("tournament-settings-battles")).toContain("se sabrá con 2 inscritos o más");
    cleanup();
    render(<TournamentSettings tournament={{ format: "teams", battlePlan: { ...battlePlan, participants: 1 } }} />);
    expect(text("tournament-settings-battles")).toContain("se sabrá con 2 equipos inscritos o más");
    cleanup();
    render(<TournamentSettings tournament={{}} />);
    expect(screen.queryByTestId("tournament-settings-battles")).toBeNull();
  });

  it("TD085_WEB_AJUSTES los dos límites están en la tarjeta «Límites», con sus márgenes", async () => {
    const setting = (key: string, min: number, max: number, value: number) => ({
      key,
      type: "integer",
      min,
      max,
      default: value,
      value,
      version: 0,
      source: "default",
      consumer: "api",
      apply: "hot",
      description: key,
      envCeiling: null,
      sensitive: false,
      options: null,
    });
    apiMock.mockResolvedValue({
      settings: [
        setting("tournaments.max_battles", 10, 500, 150),
        setting("tournaments.max_rounds_per_pairing", 1, 50, 10),
      ],
    });
    render(<SettingsPage me={ME as never} />);
    const card = (await screen.findByTestId("limits-setting")).textContent;
    expect(card).toContain("Partidas por enfrentamiento en un torneo");
    expect(card).toContain("De 1 a 50; de fábrica, 10");
    expect(card).toContain("Batallas por torneo");
    expect(card).toContain("De 10 a 500; de fábrica, 150");
    expect(screen.queryByTestId("setting-row-tournaments.max_battles")).toBeNull();
  });
});
