// @vitest-environment jsdom
/**
 * Administración web, lote A (API simulada): W-02 retirar una versión, W-03 versiones no elegibles, W-04 clasificación
 * por equipos, W-16 cola completa y W-21 opciones del torneo. W-05 está en lote-a-display-name.test.tsx y el
 * comportamiento real del servidor en apps/api/src/admin-web-lote-a.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

vi.mock("../src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/api.js")>()),
  api: vi.fn(),
}));

import { api } from "../src/api.js";
import { BotsPage, retireVersionConfirmText } from "../src/pages/BotsPage.js";
import { TournamentDetailPage } from "../src/pages/TournamentDetailPage.js";
import { tournamentOptionsBody, EMPTY_TOURNAMENT_OPTIONS } from "../src/pages/TournamentOptions.js";
import { TournamentsPage } from "../src/pages/TournamentsPage.js";
import { BattleQueuePage } from "../src/pages/admin/BattleQueuePage.js";
import { EligibilityPage } from "../src/pages/admin/EligibilityPage.js";
import { atBotSection } from "./bot-panel-helpers.js";
import { CATALOG_VERSION, loadCatalog } from "../../../packages/module-catalog/loadCatalog.js";

const apiMock = api as unknown as ReturnType<typeof vi.fn>;
const ME = { id: "u1", displayName: "Ana", email: "a@a.es", roles: ["admin"], twoFactorEnabled: false };
type Handler = (path: string, body?: unknown) => unknown;
let calls: { method: string; path: string; body?: unknown }[] = [];

/** Rutas simuladas por `MÉTODO ruta` (sin query); lo no simulado falla. */
function serve(routes: Record<string, Handler>) {
  apiMock.mockImplementation(async (method: string, path: string, body?: unknown) => {
    calls.push({ method, path, body });
    const h = routes[`${method} ${path.split("?")[0]}`];
    if (!h) throw new Error(`sin simular: ${method} ${path}`);
    return h(path, body);
  });
}
const posts = () => calls.filter((c) => c.method === "POST");
const httpError = (status: number, message: string) =>
  Object.assign(new Error(message), { status, body: { error: "x", message } });

beforeEach(() => {
  calls = [];
});
afterEach(() => {
  cleanup();
  apiMock.mockReset();
  vi.restoreAllMocks();
  window.location.hash = "";
});

// ------------------------------------------------------------------ W-16

const battle = (id: string) => ({
  id,
  status: "finished",
  failureKind: "none",
  tournament: null,
  mode: "deathmatch",
  runAttempts: 1,
  lease: { state: "none", expiresAt: null },
  createdAt: "2026-12-01T09:00:00.000Z",
  job: null,
  actions: { cancel: true, requeue: false, discard: false },
  confirmPhrases: { cancel: `CANCELAR ${id}` },
});
const job = (id: string) => ({
  id,
  kind: "settle_tournament",
  status: "needs_review",
  attempts: 1,
  maxAttempts: 3,
  errorClass: null,
  lastError: null,
  adminRequeues: 0,
  battleId: null,
  tournamentId: null,
  lock: { held: false, lockedAt: null },
  runAfter: null,
  createdAt: "2026-12-01T09:00:00.000Z",
  updatedAt: "2026-12-01T09:00:00.000Z",
  actions: { requeue: false, discard: true },
  confirmPhrases: { requeue: "R", discard: "D" },
});
/** Listado paginado de mentira: el cursor es el índice de la página. */
const paged =
  <T,>(pages: T[][]): Handler =>
  (path) => {
    const n = Number(new URLSearchParams(path.split("?")[1]).get("cursor") ?? 0);
    return { items: pages[n], ...(n + 1 < pages.length ? { nextCursor: String(n + 1) } : {}) };
  };
const rows = (prefix: string) =>
  Array.from(document.querySelectorAll(`tr[data-testid^="${prefix}"]`)).map((r) =>
    r.getAttribute("data-testid")!.slice(prefix.length),
  );

describe("W-16 · Batallas y cola completas", () => {
  it("W16_WEB_RECORRE cada lista se recorre por su cuenta, sin repetir ni perder lo cargado", async () => {
    serve({
      "GET /admin/battles": paged([[battle("b1"), battle("b2")], [battle("b3")], [battle("b4")]]),
      "GET /admin/jobs": paged([[job("j1")], [job("j2")]]),
    });
    render(<BattleQueuePage me={ME} />);
    expect((await screen.findByTestId("battles-count")).textContent).toContain("2 batallas; hay más");
    fireEvent.click(screen.getByTestId("battles-more"));
    await waitFor(() => expect(rows("admin-battle-")).toEqual(["b1", "b2", "b3"]));
    expect(rows("admin-job-")).toEqual(["j1"]);
    fireEvent.click(screen.getByTestId("battles-more"));
    await waitFor(() => expect(rows("admin-battle-")).toEqual(["b1", "b2", "b3", "b4"]));
    expect(screen.queryByTestId("battles-more")).toBeNull();
    // El botón pulsado desaparece con la última página: el foco va al recuento.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("battles-count")));
    expect(screen.getByTestId("battles-count").textContent).toContain("no hay más");
    fireEvent.click(screen.getByTestId("jobs-more"));
    await waitFor(() => expect(rows("admin-job-")).toEqual(["j1", "j2"]));
    // La página siguiente lleva el mismo filtro que la primera.
    expect(calls.at(-1)!.path).toBe("/admin/jobs?limit=50&status=needs_review&cursor=1");
  });

  it("W16_WEB_FILTRO al filtrar se vuelve a la primera página con el filtro nuevo", async () => {
    serve({
      "GET /admin/battles": paged([[battle("b1")], [battle("b2")]]),
      "GET /admin/jobs": paged([[job("j1")]]),
    });
    render(<BattleQueuePage me={ME} />);
    fireEvent.click(await screen.findByTestId("battles-more"));
    await waitFor(() => expect(rows("admin-battle-")).toEqual(["b1", "b2"]));
    fireEvent.change(screen.getByTestId("filter-status"), { target: { value: "failed" } });
    fireEvent.click(screen.getByTestId("filter-apply"));
    await waitFor(() => expect(rows("admin-battle-")).toEqual(["b1"]));
    expect(calls.filter((c) => c.path.startsWith("/admin/battles")).at(-1)!.path).toBe(
      "/admin/battles?limit=50&status=failed",
    );
  });

  it("W16_WEB_TRAS_ACCION tras una acción se recarga lo que ya estaba a la vista, no sólo la primera página", async () => {
    serve({
      "GET /admin/battles": paged([[battle("b1")], [battle("b2")]]),
      "GET /admin/jobs": paged([[job("j1")]]),
      "POST /admin/battles/b2/cancel": () => ({ changed: true, stopping: false }),
    });
    render(<BattleQueuePage me={ME} />);
    fireEvent.click(await screen.findByTestId("battles-more"));
    fireEvent.click(await screen.findByTestId("cancel-b2"));
    fireEvent.change(screen.getByTestId("confirm-phrase-input"), { target: { value: "CANCELAR b2" } });
    fireEvent.change(screen.getByTestId("confirm-password-input"), { target: { value: "pw" } });
    const before = calls.length;
    fireEvent.click(screen.getByTestId("confirm-submit"));
    await screen.findByTestId("queue-notice");
    await waitFor(() =>
      expect(
        calls
          .slice(before)
          .filter((c) => c.path.startsWith("/admin/battles?"))
          .map((c) => c.path),
      ).toEqual(["/admin/battles?limit=50", "/admin/battles?limit=50&cursor=1"]),
    );
    await waitFor(() => expect(rows("admin-battle-")).toEqual(["b1", "b2"]));
  });

  it("W16_WEB_ERROR si falla la página siguiente se dice y se conserva lo cargado", async () => {
    let fail = true;
    const pages = paged([[battle("b1")], [battle("b2")]]);
    serve({
      "GET /admin/battles": (path) => {
        if (fail && path.includes("cursor=")) throw httpError(503, "servicio caído");
        return pages(path);
      },
      "GET /admin/jobs": paged([[job("j1")]]),
    });
    render(<BattleQueuePage me={ME} />);
    fireEvent.click(await screen.findByTestId("battles-more"));
    await screen.findByTestId("battles-more-error");
    expect(rows("admin-battle-")).toEqual(["b1"]);
    fail = false;
    fireEvent.click(screen.getByTestId("battles-more"));
    await waitFor(() => expect(rows("admin-battle-")).toEqual(["b1", "b2"]));
    expect(screen.queryByTestId("battles-more-error")).toBeNull();
  });

  it("W16_WEB_FOCO mientras carga, el botón conserva el foco y no repite la petición", async () => {
    let release: (v: unknown) => void = () => {};
    serve({
      "GET /admin/battles": (path) =>
        path.includes("cursor=") ? new Promise((r) => (release = r)) : { items: [battle("b1")], nextCursor: "1" },
      "GET /admin/jobs": paged([[job("j1")]]),
    });
    render(<BattleQueuePage me={ME} />);
    const more = (await screen.findByTestId("battles-more")) as HTMLButtonElement;
    more.focus();
    fireEvent.click(more);
    await waitFor(() => expect(more.getAttribute("aria-disabled")).toBe("true"));
    // `disabled` haría que el navegador soltara el foco.
    expect(more.disabled).toBe(false);
    expect(more.textContent).toContain("Cargando más");
    fireEvent.click(more);
    expect(calls.filter((c) => c.path.includes("cursor="))).toHaveLength(1);
    release({ items: [battle("b2")], nextCursor: "2" });
    await waitFor(() => expect(rows("admin-battle-")).toEqual(["b1", "b2"]));
    expect(document.activeElement).toBe(screen.getByTestId("battles-more"));
    expect(more.getAttribute("aria-disabled")).toBe("false");
  });

  it("W16_WEB_FOCO_TRAS_ERROR si la página falló, un filtro posterior no mueve el foco al recuento", async () => {
    serve({
      "GET /admin/battles": (path) => {
        if (path.includes("cursor=")) throw httpError(503, "servicio caído");
        return path.includes("status=failed")
          ? { items: [battle("nueva")] }
          : { items: [battle("vieja")], nextCursor: "1" };
      },
      "GET /admin/jobs": paged([[job("j1")]]),
    });
    render(<BattleQueuePage me={ME} />);
    fireEvent.click(await screen.findByTestId("battles-more"));
    await screen.findByTestId("battles-more-error");
    fireEvent.change(screen.getByTestId("filter-status"), { target: { value: "failed" } });
    const apply = screen.getByTestId("filter-apply");
    apply.focus();
    fireEvent.click(apply);
    await waitFor(() => expect(rows("admin-battle-")).toEqual(["nueva"]));
    expect(screen.queryByTestId("battles-more")).toBeNull();
    expect(document.activeElement).toBe(apply);
  });

  it("W16_WEB_TARDIA una página pedida con el filtro anterior no se mezcla con la lista nueva", async () => {
    let release: (v: unknown) => void = () => {};
    serve({
      "GET /admin/battles": (path) => {
        if (path.includes("cursor=")) return new Promise((r) => (release = r));
        return path.includes("status=failed")
          ? { items: [battle("nueva")] }
          : { items: [battle("vieja")], nextCursor: "1" };
      },
      "GET /admin/jobs": paged([[job("j1")]]),
    });
    render(<BattleQueuePage me={ME} />);
    fireEvent.click(await screen.findByTestId("battles-more"));
    fireEvent.change(screen.getByTestId("filter-status"), { target: { value: "failed" } });
    fireEvent.click(screen.getByTestId("filter-apply"));
    await waitFor(() => expect(rows("admin-battle-")).toEqual(["nueva"]));
    release({ items: [battle("tardía")] });
    await new Promise((r) => setTimeout(r, 20));
    expect(rows("admin-battle-")).toEqual(["nueva"]);
  });
});

// ------------------------------------------------------------------ W-02

describe("W-02 · retirar una versión desde el bot", () => {
  let versions: { botId: string; version: number; state: string; runtime: string; loadoutRevision: number }[];
  let retire: Handler;
  const v = (version: number, state: string) => ({
    botId: "b1",
    version,
    state,
    runtime: "python",
    loadoutRevision: 1,
  });
  const show = (ownerId = "u1") => {
    const bot = { id: "b1", name: "Rayo", ownerId, visibility: "public", latestPublishedVersion: 2 };
    serve({
      "GET /bots": () => ({ items: ownerId === "u1" ? [bot] : [] }),
      "GET /bots/b1": () => bot,
      "GET /bots/b1/versions": () => versions,
      "GET /bots/b1/loadouts": () => [],
      ...Object.fromEntries([1, 2, 3].map((n) => [`GET /bots/b1/versions/${n}/builds`, () => []])),
      "POST /bots/b1/versions/2/actions/retire": (path) => retire(path),
    });
    atBotSection("b1", "versiones");
    render(<BotsPage me={ME} catalog={loadCatalog()} catalogVersion={CATALOG_VERSION} budgetCredits={1000} />);
  };
  beforeEach(() => {
    versions = [v(1, "published"), v(2, "published"), v(3, "frozen")];
    retire = () => {
      versions = [v(1, "published"), v(2, "retired"), v(3, "frozen")];
      return versions[1];
    };
  });

  it("W02_WEB_RETIRA pide confirmación, retira ESA versión y dice cuál queda en batallas", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    show();
    fireEvent.click(await screen.findByTestId("retire-version-2"));
    expect(confirm.mock.calls[0][0]).toContain("¿Retirar v2?");
    // v3 está congelada y es la más alta que puede jugar: retirar v2 no cambia lo que usan las batallas nuevas.
    expect(confirm.mock.calls[0][0]).toContain("seguirán usando v3");
    await waitFor(() => expect(screen.getByTestId("bot-notice").textContent).toContain("En batallas: v3"));
    expect(posts().map((c) => c.path)).toEqual(["/bots/b1/versions/2/actions/retire"]);
    await waitFor(() => expect(screen.queryByTestId("retire-version-2")).toBeNull());
    expect(screen.getByTestId("in-battles-3")).toBeTruthy();
    expect(screen.queryByTestId("in-battles-1")).toBeNull();
  });

  it("W02_WEB_CONGELADA al retirar la única publicada, las batallas nuevas pasan a la congelada", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    versions = [v(1, "frozen"), v(2, "published")];
    retire = () => {
      versions = [v(1, "frozen"), v(2, "retired")];
      return versions[1];
    };
    show();
    expect(await screen.findByTestId("in-battles-2")).toBeTruthy();
    fireEvent.click(screen.getByTestId("retire-version-2"));
    expect(confirm.mock.calls[0][0]).toContain("a partir de ahora usarán v1");
    await waitFor(() => expect(screen.getByTestId("bot-notice").textContent).toContain("En batallas: v1"));
    expect(await screen.findByTestId("in-battles-1")).toBeTruthy();
    expect(screen.queryByTestId("in-battles-2")).toBeNull();
  });

  it("W02_WEB_DIAGNOSTICO tras un rechazo, la versión en juego se llama congelada o publicada según lo que sea", async () => {
    versions = [v(1, "frozen"), v(2, "rejected")];
    show();
    expect((await screen.findByTestId("build-diagnosis-not-published")).textContent).toContain(
      "Sigue en juego la v1 congelada.",
    );
    cleanup();
    versions = [v(1, "published"), v(2, "rejected")];
    show();
    expect((await screen.findByTestId("build-diagnosis-not-published")).textContent).toContain(
      "Sigue en juego la v1 publicada.",
    );
  });

  it("W02_WEB_CANCELA sin confirmar no se envía nada", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(false);
    show();
    fireEvent.click(await screen.findByTestId("retire-version-2"));
    expect(posts()).toEqual([]);
  });

  it("W02_WEB_SOLO_PUBLICADAS una congelada no se ofrece; quien no es dueño no ve el botón", async () => {
    show();
    await screen.findByTestId("retire-version-1");
    expect(screen.queryByTestId("retire-version-3")).toBeNull();
    cleanup();
    show("otra-cuenta");
    await screen.findByTestId("version-row-2");
    expect(screen.queryByTestId("retire-version-2")).toBeNull();
  });

  it("W02_WEB_409 si la versión cambió de estado entre medias, se dice y se recarga la tabla", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    retire = () => {
      versions = [v(1, "published"), v(2, "frozen"), v(3, "frozen")];
      throw httpError(409, "La versión está congelada");
    };
    show();
    fireEvent.click(await screen.findByTestId("retire-version-2"));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "No se pudo retirar v2: La versión está congelada",
    );
    await screen.findByTestId("frozen-badge-2");
    expect(screen.queryByTestId("bot-notice")).toBeNull();
  });

  it("W02_WEB_TEXTO la confirmación explica torneos, equipos, batallas programadas y lo que no cambia", () => {
    const last = retireVersionConfirmText(2, 2, undefined);
    expect(last).toMatch(/no queda otra que pueda jugar/);
    for (const t of [/No se puede deshacer/, /torneo/, /equipo/, /descalificado/, /ya jugadas/])
      expect(last).toMatch(t);
    expect(retireVersionConfirmText(1, 2, 2)).toContain("seguirán usando v2");
  });
});

// ------------------------------------------------------------------ W-03

describe("W-03 · versiones no elegibles", () => {
  const item = (botId: string, version: number, currentValidation: string, ownerId = "dueño-1") => ({
    botId,
    botName: `Bot ${botId}`,
    version,
    state: version === 1 ? "published" : "frozen",
    ownerId,
    eligible: currentValidation === "VALID",
    currentValidation,
    violations: currentValidation === "VALID" ? [] : [{ code: "c", category: "x", message: `detalle ${botId}` }],
  });
  const inventory = (items: unknown[]) => ({
    "GET /admin/bot-version-eligibility": () => ({
      generatedAt: "2026-12-24T10:00:00.000Z",
      summary: { totalPublishedVersions: items.length },
      items,
    }),
  });
  const ITEMS = [
    item("a", 1, "VALID"),
    item("b", 1, "INVALID_AMMO"),
    item("b", 2, "MISSING_AMMO"),
    item("c", 1, "INVALID_AMMO", "dueño-2"),
  ];

  it("W03_WEB_LISTA salen todas las no elegibles, con su motivo, y ninguna elegible", async () => {
    serve(inventory(ITEMS));
    render(<EligibilityPage />);
    await screen.findByTestId("eligibility-table");
    expect(rows("not-eligible-")).toEqual(["b-1", "b-2", "c-1"]);
    const row = screen.getByTestId("not-eligible-b-1");
    expect(row.textContent).toContain("Munición incompatible");
    expect(row.textContent).toContain("detalle b");
    expect(within(row).getByRole("link", { name: "Bot b" }).getAttribute("href")).toBe("#/bots/b");
    expect(screen.getByTestId("eligibility-count").textContent).toContain("3 de 3 no elegibles, sobre 4");
  });

  it("W03_WEB_FILTRA por motivo, por bot y por dueño", async () => {
    serve(inventory(ITEMS));
    render(<EligibilityPage />);
    const reason = await screen.findByTestId("eligibility-reason");
    expect(Array.from((reason as HTMLSelectElement).options).map((o) => o.value)).toEqual([
      "",
      "INVALID_AMMO",
      "MISSING_AMMO",
    ]);
    fireEvent.change(reason, { target: { value: "INVALID_AMMO" } });
    expect(rows("not-eligible-")).toEqual(["b-1", "c-1"]);
    fireEvent.change(screen.getByTestId("eligibility-text"), { target: { value: "DUEÑO-2" } });
    expect(rows("not-eligible-")).toEqual(["c-1"]);
    fireEvent.change(screen.getByTestId("eligibility-text"), { target: { value: "bot b" } });
    expect(rows("not-eligible-")).toEqual(["b-1"]);
    fireEvent.change(screen.getByTestId("eligibility-text"), { target: { value: "nada" } });
    expect(screen.getByTestId("eligibility-empty").textContent).toContain("con estos filtros");
  });

  it("W03_WEB_VACIO_Y_ERROR sin ninguna lo dice; un fallo no se pinta como lista vacía", async () => {
    serve(inventory([ITEMS[0]]));
    render(<EligibilityPage />);
    expect((await screen.findByTestId("eligibility-empty")).textContent).toContain("son elegibles");
    cleanup();
    serve({
      "GET /admin/bot-version-eligibility": () => {
        throw httpError(403, "sólo administradores");
      },
    });
    render(<EligibilityPage />);
    expect((await screen.findByRole("alert")).textContent).toContain("sólo administradores");
    expect(screen.queryByTestId("eligibility-empty")).toBeNull();
  });
});

describe("W-03 · Actualizar", () => {
  it("W03_WEB_ACTUALIZA conserva el foco y lo que se ve; si falla lo dice, y al recuperarse el aviso se va", async () => {
    let fail = false;
    serve({
      "GET /admin/bot-version-eligibility": () => {
        if (fail) throw httpError(503, "servicio caído");
        return { generatedAt: "2026-12-24T10:00:00.000Z", summary: { totalPublishedVersions: 7 }, items: [] };
      },
    });
    render(<EligibilityPage />);
    const refresh = await screen.findByTestId("eligibility-refresh");
    refresh.focus();
    fail = true;
    fireEvent.click(refresh);
    expect((await screen.findByTestId("eligibility-stale")).textContent).toContain("servicio caído");
    expect(screen.getByTestId("eligibility-count").textContent).toContain("sobre 7 versiones");
    expect(document.activeElement).toBe(refresh);
    fail = false;
    fireEvent.click(refresh);
    await waitFor(() => expect(screen.queryByTestId("eligibility-stale")).toBeNull());
    expect(document.activeElement).toBe(refresh);
  });
});

// ------------------------------------------------------------------ W-04 y ficha de W-21

const standing = (rank: number, teamName: string | undefined, points: number) => ({
  rank,
  teamId: `t${rank}`,
  teamName,
  points,
  wins: 4,
  losses: 2,
  draws: 1,
  played: 7,
  byes: 3,
  technical: 5,
  scoreDiff: -6,
  seed: rank,
});
const tournament = (extra: Record<string, unknown> = {}) => ({
  id: "t1",
  name: "Copa",
  format: "teams",
  mode: "team_deathmatch",
  state: "running",
  entryCount: 4,
  mapPool: [],
  ...extra,
});
const detail = (t: unknown, standings: Handler) => ({
  "GET /tournaments/t1": () => t,
  "GET /tournaments/t1/battles": () => ({ items: [] }),
  "GET /tournaments/t1/team-standings": standings,
});

describe("W-04 · clasificación por equipos en la ficha", () => {
  it("W04_WEB_IGUAL mismas filas, mismo orden y mismos valores que la API, también sin sesión", async () => {
    // El orden de la API manda aunque los puntos no lo sigan (desempates y torneos antiguos).
    serve(detail(tournament(), () => [standing(1, "Zeta", 3), standing(2, "Alfa", 9), standing(3, undefined, 0)]));
    render(<TournamentDetailPage id="t1" me={null} />);
    const cells = (await screen.findAllByTestId("team-standing")).map((r) =>
      Array.from(r.querySelectorAll("td")).map((c) => c.textContent),
    );
    expect(cells).toEqual([
      ["1", "Zeta", "3", "4-2-1", "7", "3", "5", "-6"],
      ["2", "Alfa", "9", "4-2-1", "7", "3", "5", "-6"],
      ["3", "Sin equipo", "0", "4-2-1", "7", "3", "5", "-6"],
    ]);
  });

  it("W04_WEB_SOLO_EQUIPOS en un torneo individual ni se pide ni se pinta", async () => {
    serve(detail(tournament({ format: "league", mode: "deathmatch" }), () => []));
    render(<TournamentDetailPage id="t1" me={null} />);
    await screen.findByTestId("tournament-settings");
    expect(screen.queryByTestId("team-standings")).toBeNull();
    expect(calls.some((c) => c.path.endsWith("/team-standings"))).toBe(false);
  });

  it("W04_WEB_VACIO_Y_ERROR vacía lo dice; si falla, avisa y el resto de la ficha sigue", async () => {
    serve(detail(tournament(), () => []));
    render(<TournamentDetailPage id="t1" me={null} />);
    await screen.findByTestId("team-standings-empty");
    cleanup();
    serve(
      detail(tournament(), () => {
        throw httpError(500, "fallo de prueba");
      }),
    );
    render(<TournamentDetailPage id="t1" me={null} />);
    expect((await screen.findByRole("alert")).textContent).toContain("la clasificación por equipos");
    expect(screen.getByTestId("tournament-state")).toBeTruthy();
  });

  it("W04_WEB_DESFASADA si falla el refresco se dice y se conserva la tabla; al recuperarse, se quita", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let fail = false;
      serve(
        detail(tournament(), () => {
          if (fail) throw httpError(503, "servicio caído");
          return [standing(1, "Zeta", 3)];
        }),
      );
      render(<TournamentDetailPage id="t1" me={null} />);
      await screen.findByTestId("team-standing");
      expect(screen.queryByTestId("team-standings-stale")).toBeNull();
      fail = true;
      await act(() => vi.advanceTimersByTimeAsync(31_000));
      expect((await screen.findByTestId("team-standings-stale")).textContent).toContain("No se pudo actualizar");
      expect(screen.getByTestId("team-standing").textContent).toContain("Zeta");
      fail = false;
      await act(() => vi.advanceTimersByTimeAsync(31_000));
      await waitFor(() => expect(screen.queryByTestId("team-standings-stale")).toBeNull());
    } finally {
      vi.useRealTimers();
    }
  });
});

// ------------------------------------------------------------------ W-21

describe("W-21 · opciones del torneo", () => {
  const map = (mapId: string, version = 1, extra: Record<string, unknown> = {}) => ({
    mapId,
    name: mapId,
    version,
    state: "published",
    ...extra,
  });
  const routes = (created: Handler = () => ({ id: "t9" })) => ({
    "GET /tournaments": () => ({ items: [] }),
    "GET /maps": (path: string) =>
      path.includes("cursor=")
        ? { items: [map("zona-2")] }
        : {
            items: [
              map("arena-1", 2),
              map("arena-1", 1),
              map("retirado", 1, { retired: true }),
              map("borrador", 1, { state: "draft" }),
            ],
            nextCursor: "p2",
          },
    "POST /tournaments": created,
  });
  const fill = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });
  const submit = () => {
    fireEvent.change(screen.getByLabelText("nombre del torneo"), { target: { value: "Copa" } });
    fireEvent.click(screen.getByTestId("create-tournament"));
  };

  it("W21_WEB_ENVIA los cuatro campos viajan con los tipos del contrato", async () => {
    serve(routes());
    render(<TournamentsPage me={ME} />);
    fireEvent.click(await screen.findByTestId("tournament-map-zona-2"));
    fireEvent.click(screen.getByTestId("tournament-map-arena-1"));
    fill("tournament-budget", "750");
    fill("tournament-rounds", "3");
    fill("tournament-closes-at", "2027-01-15T18:30");
    submit();
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0].body).toMatchObject({
      mapPool: ["zona-2", "arena-1"],
      budgetCredits: 750,
      roundsPerPairing: 3,
      entriesCloseAt: new Date("2027-01-15T18:30").toISOString(),
    });
  });

  it("LIM_WEB_ENVIA el límite de masa viaja en `limits`; los de equipo sólo se ofrecen en los torneos por equipos", async () => {
    serve(routes());
    render(<TournamentsPage me={ME} />);
    await screen.findByTestId("tournament-map-arena-1");
    expect(screen.queryByTestId("tournament-teamCredits")).toBeNull();
    fill("tournament-botMassKg", "1500");
    submit();
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0].body).toMatchObject({ limits: { botMassKg: 1500 } });
  });

  it("LIM_WEB_REGLAS lo que no cuenta no se envía, y lo que no puede ser se dice en su campo", () => {
    const body = (o: object, format = "teams") =>
      tournamentOptionsBody({ ...EMPTY_TOURNAMENT_OPTIONS, ...o }, { format });
    const all = { botMassKg: "900", teamCredits: "3000", teamMassKg: "3600" };
    expect(body(all).body).toEqual({ limits: { botMassKg: 900, teamCredits: 3000, teamMassKg: 3600 } });
    expect(body(all, "league").body).toEqual({ limits: { botMassKg: 900 } });
    for (const [o, field] of [
      [{ botMassKg: "499" }, "botMassKg"],
      [{ teamMassKg: "40001" }, "teamMassKg"],
      [{ teamCredits: "300.5" }, "teamCredits"],
      [{ botMassKg: "901", teamMassKg: "900" }, "botMassKg"],
      [{ budget: "901", teamCredits: "900" }, "teamCredits"],
    ] as const)
      expect(body(o).error?.field, JSON.stringify(o)).toBe(field);
  });

  it("W21_WEB_MAPAS se ofrecen todos los publicados sin retirar, una vez cada uno", async () => {
    serve(routes());
    render(<TournamentsPage me={ME} />);
    await screen.findByTestId("tournament-map-arena-1");
    const ids = Array.from(document.querySelectorAll('[data-testid^="tournament-map-"][type="checkbox"]'));
    expect(ids.map((e) => e.getAttribute("data-testid"))).toEqual(["tournament-map-arena-1", "tournament-map-zona-2"]);
  });

  it("W21_WEB_VACIO sin rellenarlos no se envía ninguno: el alta de siempre no cambia", async () => {
    serve(routes());
    render(<TournamentsPage me={ME} />);
    await screen.findByTestId("tournament-map-arena-1");
    submit();
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(Object.keys(posts()[0].body as object).sort()).toEqual(["broadcast", "format", "mode", "name", "rulesetId"]);
  });

  it("W21_WEB_VALIDA como la API: no se envía, se explica en el campo y el foco va a él", async () => {
    serve(routes());
    render(<TournamentsPage me={ME} />);
    await screen.findByTestId("tournament-map-arena-1");
    fill("tournament-budget", "199");
    submit();
    const budget = screen.getByTestId("tournament-budget");
    await waitFor(() => expect(document.activeElement).toBe(budget));
    expect(budget.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("alert").textContent).toContain("entre 200 y 5000");
    expect(posts()).toEqual([]);
    // Corregido, se envía.
    fill("tournament-budget", "200");
    submit();
    await waitFor(() => expect(posts()).toHaveLength(1));
  });

  it.each([
    ["budget", "5001"],
    ["budget", "2e3"],
    ["budget", "300.5"],
    ["rounds", "0"],
    ["rounds", "1.5"],
    ["rounds", "-1"],
    ["rounds", "2147483648"],
  ] as const)("W21_WEB_LIMITES %s = %s se rechaza", (field, value) => {
    expect(tournamentOptionsBody({ ...EMPTY_TOURNAMENT_OPTIONS, [field]: value }).error?.field).toBe(field);
  });

  it("W21_WEB_SIN_MAPAS si no cargan los mapas se dice y se puede crear igual", async () => {
    serve({
      ...routes(),
      "GET /maps": () => {
        throw httpError(503, "servicio caído");
      },
    });
    render(<TournamentsPage me={ME} />);
    expect((await screen.findByTestId("tournament-maps-error")).textContent).toContain("servicio caído");
    submit();
    await waitFor(() => expect(posts()).toHaveLength(1));
  });

  it("W21_WEB_FICHA el torneo enseña lo que guardó y, si no se fijó, qué se aplica", async () => {
    const closesAt = "2027-01-15T18:30:00.000Z";
    serve(
      detail(
        tournament({
          mapPool: ["arena-1", "zona-2"],
          budgetCredits: 750,
          limits: { botMassKg: 1500, teamCredits: null, teamMassKg: null },
          roundsPerPairing: 3,
          entriesCloseAt: closesAt,
        }),
        () => [],
      ),
    );
    render(<TournamentDetailPage id="t1" me={null} />);
    expect((await screen.findByTestId("tournament-settings-maps")).textContent).toBe("arena-1, zona-2");
    expect(screen.getByTestId("tournament-settings-budget").textContent).toBe("750 créditos");
    expect(screen.getByTestId("tournament-settings-botMassKg").textContent).toBe("1500");
    expect(screen.queryByTestId("tournament-settings-teamCredits")).toBeNull();
    expect(screen.getByTestId("tournament-settings-rounds").textContent).toBe("3");
    expect(screen.getByTestId("tournament-settings-closes-at").textContent).toBe(new Date(closesAt).toLocaleString());
    cleanup();
    serve(detail(tournament(), () => []));
    render(<TournamentDetailPage id="t1" me={null} />);
    expect((await screen.findByTestId("tournament-settings-maps")).textContent).toContain("predeterminado");
    expect(screen.getByTestId("tournament-settings-closes-at").textContent).toBe("sin fecha");
  });
});
