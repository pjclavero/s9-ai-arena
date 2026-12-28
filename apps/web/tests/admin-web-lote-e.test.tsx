// @vitest-environment jsdom
/**
 * V1 · Administración web, lote E, con la API simulada: nombre y puntuación de un bot, integridad de un replay,
 * simulación de un torneo, replays públicos sin sesión, lista completa de la limpieza, reglas de plataforma, límites y
 * exportación e importación. Carga, vacío, error, 409 y foco.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("../src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/api.js")>()),
  api: vi.fn(),
  bootstrapSession: vi.fn(async () => null),
}));
vi.mock("../src/portable.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/portable.js")>()),
  exportPackage: vi.fn(),
  importPackage: vi.fn(),
}));

import { CATALOG_VERSION, loadCatalog } from "../../../packages/module-catalog/loadCatalog.js";
import { api } from "../src/api.js";
import { App } from "../src/App.js";
import { exportPackage, importPackage, type ImportReport } from "../src/portable.js";
import { BotRatingSection, RATING_ROWS } from "../src/pages/BotRatingSection.js";
import { BotRenameForm } from "../src/pages/BotRenameForm.js";
import { computeLive } from "../src/pages/LoadoutEditor.js";
import { PortableSection } from "../src/pages/PortableSection.js";
import { ReplayVerify, verifyOutcome } from "../src/pages/ReplayVerify.js";
import { TournamentDryRun } from "../src/pages/TournamentDryRun.js";
import { TournamentSettings } from "../src/pages/TournamentOptions.js";
import { CleanupPlanItems } from "../src/pages/admin/CleanupPlanItems.js";
import { PlatformRulesPanel } from "../src/pages/admin/PlatformRulesPanel.js";
import { SettingsPage, type SystemSetting } from "../src/pages/admin/SettingsPage.js";

const apiMock = api as unknown as ReturnType<typeof vi.fn>;
type Handler = (body?: unknown, path?: string) => unknown;
function route(handlers: Record<string, Handler>) {
  apiMock.mockImplementation(async (method: string, path: string, body?: unknown) => {
    const handler = handlers[`${method} ${path.split("?")[0]}`];
    if (!handler) throw new Error(`sin simular: ${method} ${path}`);
    return handler(body, path);
  });
}
const calls = (method: string, prefix = "") =>
  apiMock.mock.calls.filter((c) => c[0] === method && String(c[1]).startsWith(prefix));
const httpError = (status: number, error: string, message: string) =>
  Object.assign(new Error(message), { status, body: { error, message } });
const fail = (e: Error) => () => {
  throw e;
};
const change = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } });
const click = (testId: string) => fireEvent.click(screen.getByTestId(testId));
const text = (testId: string) => screen.getByTestId(testId).textContent;

beforeEach(() => {
  apiMock.mockReset();
  window.localStorage.clear();
  window.history.replaceState(null, "", "/");
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("W-22 · cambiar el nombre de un bot", () => {
  it("WEB_RENAME envía el nombre recortado y avisa a la ficha; repetido, dice por qué y conserva lo escrito", async () => {
    const onRenamed = vi.fn();
    let answer: Handler = () => ({ name: "Nuevo" });
    route({ "PATCH /bots/b1": (body) => answer(body) });
    render(<BotRenameForm botId="b1" name="Antiguo" onRenamed={onRenamed} />);
    change("bot-rename-input", "  Nuevo ");
    click("bot-rename-save");
    await waitFor(() => expect(onRenamed).toHaveBeenCalledWith("Nuevo"));
    expect(calls("PATCH")[0][2]).toEqual({ name: "Nuevo" });
    expect(text("bot-rename-saved")).toContain("«Nuevo»");

    answer = fail(httpError(409, "bot_name_taken", "Ya tienes un bot llamado «Otro»: elige otro nombre."));
    change("bot-rename-input", "Otro");
    click("bot-rename-save");
    expect(await screen.findByText(/Ya tienes un bot llamado «Otro»/)).toBeTruthy();
    expect((screen.getByTestId("bot-rename-input") as HTMLInputElement).value).toBe("Otro");
    expect(document.activeElement).toBe(screen.getByTestId("bot-rename-input"));
    expect(onRenamed).toHaveBeenCalledTimes(1);
  });

  it("WEB_RENAME_EMPTY un nombre vacío no llega a la API", () => {
    render(<BotRenameForm botId="b1" name="Antiguo" onRenamed={vi.fn()} />);
    change("bot-rename-input", "   ");
    click("bot-rename-save");
    expect(apiMock).not.toHaveBeenCalled();
    expect(screen.getByTestId("bot-rename-input").getAttribute("aria-invalid")).toBe("true");
  });
});

describe("W-06 · puntuación del bot", () => {
  const event = (n: number, extra = {}) => ({
    battleId: `bat-${n}`,
    botVersion: 2,
    before: 1500,
    delta: n === 1 ? -7.04 : 10,
    after: 1510,
    reverted: false,
    at: "2026-12-01T10:00:00.000Z",
    ...extra,
  });
  const history = (events: unknown[]) => ({
    seasonId: "season-1",
    mode: "deathmatch",
    rating: 1510.25,
    seasons: ["season-1", "2025"],
    events,
  });
  const PATH = "GET /bots/b1/rating-history";

  it("WEB_RATING la más reciente primero, por tramos, y con la temporada y el modo elegidos", async () => {
    const events = Array.from({ length: RATING_ROWS + 1 }, (_, i) => event(i + 1, i === 0 ? { reverted: true } : {}));
    route({ [PATH]: () => history(events) });
    render(<BotRatingSection botId="b1" />);
    const rows = await screen.findAllByTestId("bot-rating-row");
    expect(rows).toHaveLength(RATING_ROWS);
    expect(rows[0].innerHTML).toContain(`#/battles/bat-${RATING_ROWS + 1}`);
    click("bot-rating-more");
    const last = screen.getAllByTestId("bot-rating-row").at(-1)!;
    expect(last.textContent).toContain("-7 (anulado)");
    expect(screen.queryByTestId("bot-rating-more")).toBeNull();
    change("bot-rating-season", "2025");
    change("bot-rating-mode", "zone_control");
    await waitFor(() => {
      const q = new URLSearchParams(String(calls("GET").at(-1)![1]).split("?")[1]);
      expect([q.get("seasonId"), q.get("mode")]).toEqual(["2025", "zone_control"]);
    });
  });

  it("WEB_RATING_EMPTY sin cambios lo dice; un fallo no se confunde con «sin cambios»", async () => {
    let answer: Handler = () => history([]);
    route({ [PATH]: () => answer() });
    render(<BotRatingSection botId="b1" />);
    expect(await screen.findByTestId("bot-rating-empty")).toBeTruthy();
    answer = fail(httpError(500, "internal", "falló"));
    change("bot-rating-season", "2025");
    expect(await screen.findByTestId("resource-error-la-puntuación")).toBeTruthy();
    expect(screen.queryByTestId("bot-rating-empty")).toBeNull();
  });
});

describe("W-07 · integridad de un replay", () => {
  it("WEB_VERIFY_OUTCOME sólo se llama «alterado» a lo que lo está", () => {
    const outcome = (reason: string) => verifyOutcome({ matches: false, valid: false, reason });
    expect(verifyOutcome({ matches: true, valid: true })).toBe("correct");
    for (const r of ["checksum_mismatch", "final_state_hash_mismatch_with_db", "corrupt_file: crc_mismatch"])
      expect(outcome(r), r).toBe("altered");
    expect(verifyOutcome({ matches: false, divergedAtTick: 9 })).toBe("altered");
    for (const r of [
      "corrupt_file: unreadable",
      "corrupt_file: unsupported_format",
      "corrupt_file: unsupported_algo",
      "corrupt_file: storage_io",
      "corrupt_file: storage_error",
      "corrupt_file: EIO",
      "corrupt_file: bad_recipe",
      "engine_version_mismatch",
      "truncated",
      "algo_nuevo",
    ])
      expect(outcome(r), r).toBe("unverifiable");
    expect(verifyOutcome({})).toBe("unverifiable");
  });

  it("WEB_VERIFY una pulsación, un resultado; un fallo de la petición no es un veredicto", async () => {
    let answer: Handler = () => ({ matches: true, valid: true });
    route({ "POST /replays/b1/verify": () => answer() });
    render(<ReplayVerify battleId="b1" />);
    click("replay-verify");
    click("replay-verify");
    await waitFor(() => expect(screen.getByTestId("replay-verify-result").dataset.outcome).toBe("correct"));
    expect(calls("POST")).toHaveLength(1);
    answer = fail(httpError(503, "unavailable", "caído"));
    click("replay-verify");
    expect(await screen.findByTestId("replay-verify-error")).toBeTruthy();
    expect(screen.getByTestId("replay-verify-result").dataset.outcome).toBeUndefined();
    // Ya hay otra en marcha: se dice en llano, no como «demasiadas peticiones».
    answer = fail(httpError(429, "verify_busy", "ocupado"));
    click("replay-verify");
    expect((await screen.findByTestId("replay-verify-busy")).textContent).toContain("de uno en uno");
    expect(screen.queryByTestId("replay-verify-error")).toBeNull();
  });
});

describe("W-08 · simular un torneo", () => {
  const PATH = "/tournaments/t1/actions/dry-run";
  const report = {
    complete: true,
    entrants: 4,
    usedExampleBots: false,
    matches: 3,
    simulatedBattles: 3,
    champion: "Alfa",
    finishedAt: "2026-12-20T10:00:00.000Z",
  };
  const run = (status: string, extra = {}) => ({ run: { status, requestedAt: "2026-12-20T09:59:00.000Z", ...extra } });

  it("WEB_DRYRUN pide, espera y enseña el informe diciendo que es inventado", async () => {
    let state: unknown = { run: null };
    route({
      [`GET ${PATH}`]: () => state,
      [`POST ${PATH}`]: () => {
        state = run("queued");
        return { status: "queued" };
      },
    });
    render(<TournamentDryRun tournamentId="t1" pollMs={20} />);
    expect(await screen.findByText(/todavía no se ha simulado/)).toBeTruthy();
    click("dry-run-start");
    await waitFor(() => expect(screen.getByTestId("dry-run-result").dataset.status).toBe("queued"));
    click("dry-run-start");
    expect(calls("POST")).toHaveLength(1);
    state = run("done", { report });
    await waitFor(() => expect(screen.getByTestId("dry-run-result").dataset.status).toBe("done"));
    expect(text("dry-run-result")).toMatch(/Ganador inventado: Alfa/);
    const reads = calls("GET").length;
    await act(() => new Promise((r) => setTimeout(r, 80)));
    expect(calls("GET")).toHaveLength(reads); // terminado: deja de preguntar
  });

  it("WEB_DRYRUN_STALE si falla el refresco se conserva lo último y se dice", async () => {
    let answer: Handler = () => run("running");
    route({ [`GET ${PATH}`]: () => answer() });
    render(<TournamentDryRun tournamentId="t1" pollMs={20} />);
    await screen.findByText(/esperando el informe/);
    answer = fail(httpError(502, "bad_gateway", "caído"));
    expect(await screen.findByTestId("dry-run-stale")).toBeTruthy();
    expect(screen.getByTestId("dry-run-result").dataset.status).toBe("running");
  });
});

describe("W-23 · replays públicos sin sesión", () => {
  const replay = (id: string) => ({
    id,
    status: "finished",
    mode: "deathmatch",
    mapName: "Mapa",
    createdAt: "2026-12-01T10:00:00.000Z",
    participants: [],
  });
  const open = (answer: Handler) => {
    route({ "GET /public/replays": answer, "GET /auth/registration": () => ({ open: true }) });
    window.history.replaceState(null, "", "#/replays");
    render(<App />);
  };

  it("WEB_PUBLIC_ON activados, el visitante ve la lista y puede pedir más", async () => {
    open((_b, path) =>
      path!.includes("cursor=")
        ? { enabled: true, items: [replay("r2")] }
        : { enabled: true, items: [replay("r1")], nextCursor: "c1" },
    );
    expect(await screen.findByTestId("public-replay-row")).toBeTruthy();
    expect(await screen.findByTestId("nav-public-replays")).toBeTruthy();
    click("public-replays-more");
    await waitFor(() => expect(screen.getAllByTestId("public-replay-row")).toHaveLength(2));
  });

  it("WEB_PUBLIC_OFF desactivados, ni enlace ni lista: el acceso de siempre", async () => {
    open(() => ({ enabled: false, items: [] }));
    await waitFor(() => expect(calls("GET", "/public/replays").length).toBeGreaterThan(0));
    await waitFor(() => expect(screen.queryByTestId("public-replays")).toBeNull());
    expect(screen.queryByTestId("nav-public-replays")).toBeNull();
    expect(screen.getByTestId("login-required")).toBeTruthy();
  });
});

describe("W-09 · lista completa de la limpieza", () => {
  const item = (n: number) => ({ battleId: `0000000${n}-aaaa`, class: "practice", bytes: 10, createdAt: null });
  it("WEB_CLEANUP se recorre hasta el final, con un fallo por medio y sin perder el foco", async () => {
    let answer: Handler = fail(httpError(500, "internal", "falló"));
    route({ "GET /admin/replays/cleanup/plans/p1/items": (b, p) => answer(b, p) });
    const plan = { planId: "p1", total: 3, items: [item(1)], nextCursor: "c1" } as never;
    render(<CleanupPlanItems plan={plan} />);
    expect(text("cleanup-items-count")).toBe("Se ven 1 de 3.");
    click("cleanup-items-more");
    expect(await screen.findByTestId("cleanup-items-error")).toBeTruthy();
    answer = (_b, path) => {
      expect(path).toContain("cursor=c1");
      return { items: [item(2), item(3)], nextCursor: null };
    };
    click("cleanup-items-more");
    await waitFor(() => expect(text("cleanup-items-count")).toBe("Lista completa: 3 replay(s)."));
    expect(screen.queryByTestId("cleanup-items-more")).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("cleanup-items-count"));
  });
});

describe("W-19 · reglas de plataforma", () => {
  const PATH = "/admin/platform-rules";
  const rules = (budgetCredits: number, revision: string, extra = {}) => ({
    budgetCredits,
    forbiddenCategories: [],
    revision,
    uniform: true,
    limits: { min: 200, max: 5000 },
    categories: ["weapon", "mine"],
    ...extra,
  });
  const previewOf = (b: { budgetCredits: number; forbiddenCategories: string[] }) => ({
    revision: "r1",
    changes: true,
    before: { budgetCredits: 1000, forbiddenCategories: [] },
    after: b,
    overwrites: [{ id: "x", name: "Captura", budgetCredits: 700, forbiddenCategories: ["mine"] }],
    affectedBots: { total: 51, items: [{ botId: "b1", name: "Alfa", reasons: ["supera el presupuesto"] }] },
  });

  it("WEB_RULES_OVERWRITES si las filas no eran iguales, enseña lo que se sobrescribe", async () => {
    let uniform = false;
    route({
      [`GET ${PATH}`]: () => rules(1000, "r1", { uniform }),
      [`POST ${PATH}/preview`]: (b) => previewOf(b as never),
    });
    const view = render(<PlatformRulesPanel />);
    await screen.findByTestId("platform-rules-mixed");
    click("platform-rules-preview");
    expect((await screen.findByTestId("platform-rules-overwrites")).textContent).toMatch(/Captura: 700 .*Minas/);
    view.unmount();
    uniform = true;
    render(<PlatformRulesPanel />);
    await screen.findByTestId("platform-rules-budget");
    click("platform-rules-preview");
    await screen.findByTestId("platform-rules-result");
    expect(screen.queryByTestId("platform-rules-overwrites")).toBeNull();
  });

  it("WEB_TOURNAMENT_FORBIDDEN la ficha dice qué categorías prohíbe el torneo, y calla si no prohíbe ninguna", () => {
    const view = render(<TournamentSettings tournament={{ rules: { forbiddenCategories: ["mine"] } }} />);
    expect(screen.getByTestId("tournament-settings-forbidden").textContent).toBe("Minas");
    view.rerender(<TournamentSettings tournament={{}} />);
    expect(screen.queryByTestId("tournament-settings-forbidden")).toBeNull();
  });

  it("WEB_RULES_FLOW sólo se guarda lo que enseñó la vista previa", async () => {
    let now = rules(1000, "r1");
    route({
      [`GET ${PATH}`]: () => now,
      [`POST ${PATH}/preview`]: (b) => previewOf(b as never),
      [`PUT ${PATH}`]: () => (now = rules(900, "r2")),
    });
    render(<PlatformRulesPanel />);
    await screen.findByTestId("platform-rules-budget");
    expect(screen.queryByTestId("platform-rules-save")).toBeNull();
    change("platform-rules-budget", "900");
    click("platform-rules-forbid-mine");
    click("platform-rules-preview");
    const result = await screen.findByTestId("platform-rules-result");
    expect(result.textContent).toMatch(/1000 → 900/);
    expect(result.textContent).toMatch(/51 bot\(s\)/);
    expect(result.textContent).toContain("…y 50 más.");
    expect(calls("PUT")).toHaveLength(0);
    // Cambiar un valor retira la vista previa: hay que volver a pedirla.
    change("platform-rules-budget", "901");
    expect(screen.queryByTestId("platform-rules-save")).toBeNull();
    change("platform-rules-budget", "900");
    click("platform-rules-preview");
    fireEvent.click(await screen.findByTestId("platform-rules-save"));
    await waitFor(() => expect(text("platform-rules-notice")).toMatch(/guardadas/));
    expect(calls("PUT")[0][2]).toEqual({ budgetCredits: 900, forbiddenCategories: ["mine"], expectedRevision: "r1" });
    await waitFor(() => expect(screen.getByText(/Ahora: 900/)).toBeTruthy());
    expect(document.activeElement).toBe(screen.getByTestId("platform-rules-notice"));
  });

  it("WEB_RULES_409 si otra persona las cambió no se guarda y se enseñan las de ahora", async () => {
    let now = rules(1000, "r1");
    route({
      [`GET ${PATH}`]: () => now,
      [`POST ${PATH}/preview`]: (b) => previewOf(b as never),
      [`PUT ${PATH}`]: () => {
        now = rules(700, "r9");
        throw httpError(409, "version_conflict", "cambiaron");
      },
    });
    render(<PlatformRulesPanel />);
    await screen.findByTestId("platform-rules-budget");
    change("platform-rules-budget", "900");
    click("platform-rules-preview");
    fireEvent.click(await screen.findByTestId("platform-rules-save"));
    await waitFor(() => expect(text("platform-rules-notice")).toMatch(/Otro administrador/));
    await waitFor(() => expect((screen.getByTestId("platform-rules-budget") as HTMLInputElement).value).toBe("700"));
    expect(screen.queryByTestId("platform-rules-result")).toBeNull();
  });

  it("WEB_RULES_INVALID un presupuesto fuera de margen no llega a la API", async () => {
    route({ [`GET ${PATH}`]: () => rules(1000, "r1", { uniform: false }) });
    render(<PlatformRulesPanel />);
    await screen.findByTestId("platform-rules-budget");
    expect(screen.getByTestId("platform-rules-mixed")).toBeTruthy();
    for (const bad of ["", "199", "5001", "900.5"]) {
      change("platform-rules-budget", bad);
      click("platform-rules-preview");
      expect(await screen.findByText(/entre 200 y 5000/), bad).toBeTruthy();
    }
    expect(calls("POST")).toHaveLength(0);
  });

  it("WEB_RULES_EDITOR el editor avisa de una categoría prohibida igual que la API", () => {
    const modules = [{ slot: "turret_main", moduleId: "weapon.cannon@1", ammo: "ammo.ap@1" }];
    const draft = { catalogVersion: CATALOG_VERSION, chassis: "chassis.medium@1", modules };
    const codes = (forbidden?: "weapon"[]) =>
      computeLive(draft, loadCatalog(), 1000, forbidden).violations.map((v) => v.code);
    expect(codes()).not.toContain("category_forbidden_by_ruleset");
    expect(codes(["weapon"])).toContain("category_forbidden_by_ruleset");
  });
});

describe("W-20 · límites", () => {
  it("WEB_LIMITS se guardan desde su tarjeta y no se repiten en «Otros ajustes»", async () => {
    const limit = (value: number, version: number): SystemSetting =>
      ({
        key: "limits.registrations_per_minute",
        type: "integer",
        min: 1,
        max: 120,
        default: 30,
        value,
        version,
        consumer: "api",
        apply: "hot",
        description: "Registros por minuto",
        envCeiling: null,
        sensitive: false,
        options: null,
      }) as never;
    route({
      "GET /admin/settings": () => ({ settings: [limit(30, 0)] }),
      "PATCH /admin/settings": () => ({ settings: [limit(12, 1)] }),
    });
    render(<SettingsPage me={{ id: "me", roles: ["admin"] } as never} />);
    const card = await screen.findByTestId("limits-setting");
    expect(card.textContent).toMatch(/De 1 a 120; de fábrica, 30/);
    fireEvent.change(card.querySelector("input")!, { target: { value: "12" } });
    fireEvent.click(card.querySelector('button[type="submit"]')!);
    await waitFor(() =>
      expect(calls("PATCH")[0]?.[2]).toEqual({
        changes: [{ key: "limits.registrations_per_minute", value: 12, expectedVersion: 0 }],
      }),
    );
    expect(await screen.findByText(/Guardado: 12/)).toBeTruthy();
    expect(document.body.textContent).not.toContain("limits.registrations_per_minute");
  });
});

describe("W-18 · exportar e importar", () => {
  const exportMock = exportPackage as unknown as ReturnType<typeof vi.fn>;
  const importMock = importPackage as unknown as ReturnType<typeof vi.fn>;
  const reportOf = (extra: Partial<ImportReport> = {}): ImportReport => ({
    bots: [{ slug: "alfa", name: "Alfa", action: "created", versions: [{ version: 1, action: "would_create" }] }],
    teams: [],
    errors: [],
    exportNotes: { warnings: [] },
    ...extra,
  });
  const choose = () => {
    const file = new File(["x"], "mis-bots.tar");
    Object.defineProperty(file, "arrayBuffer", { value: async () => new ArrayBuffer(1) });
    fireEvent.change(screen.getByTestId("portable-file"), { target: { files: [file] } });
  };

  it("WEB_IMPORT primero la vista previa; sólo escribe al confirmar, y con las opciones elegidas", async () => {
    importMock.mockResolvedValueOnce(reportOf());
    render(<PortableSection />);
    choose();
    const preview = await screen.findByTestId("portable-preview");
    expect(preview.textContent).toMatch(/Se crearían 1 bot\(s\), 1 versión\(es\)/);
    expect(importMock.mock.calls.map((c) => c[2].dryRun)).toEqual([true]);
    click("portable-submit");
    importMock.mockResolvedValueOnce(reportOf({ errors: [{ scope: "bot:alfa", message: "no se pudo" }] }));
    click("portable-import");
    const result = await screen.findByTestId("portable-result");
    expect(importMock.mock.calls[1][2]).toEqual({ dryRun: false, submit: true, restoreVisibility: false });
    expect(result.dataset.errors).toBe("1");
    expect(result.textContent).toContain("no se pudo");
    importMock.mockResolvedValueOnce(reportOf());
    click("portable-resume");
    await waitFor(() => expect(screen.getByTestId("portable-result").dataset.errors).toBe("0"));
    expect(screen.queryByTestId("portable-resume")).toBeNull();
  });

  it("WEB_IMPORT_BAD un fichero que no vale dice por qué y no deja importar", async () => {
    importMock.mockRejectedValueOnce(new Error("El export supera el tope total (9 bytes). Ver --max-total-mb."));
    render(<PortableSection />);
    choose();
    // Sin la opción de la consola, que aquí no existe.
    expect((await screen.findByTestId("portable-import-error")).textContent).toBe(
      "El export supera el tope total (9 bytes).",
    );
    expect(screen.queryByTestId("portable-import")).toBeNull();
  });

  it("WEB_IMPORT_STOP detener corta el trabajo y ofrece continuar; salir de la página también lo corta", async () => {
    importMock.mockResolvedValueOnce(reportOf());
    const view = render(<PortableSection />);
    choose();
    await screen.findByTestId("portable-import");
    const clients: { isStopped: boolean; stop(): void }[] = [];
    importMock.mockImplementation(
      (client: { isStopped: boolean; stop(): void }) =>
        new Promise((_, reject) => {
          clients.push(client);
          const real = client.stop.bind(client);
          client.stop = () => {
            real();
            reject(new Error("Detenido."));
          };
        }),
    );
    click("portable-import");
    fireEvent.click(await screen.findByTestId("portable-stop"));
    expect((await screen.findByTestId("portable-result")).textContent).toContain("Importación detenida");
    click("portable-resume");
    await waitFor(() => expect(clients).toHaveLength(2));
    view.unmount();
    expect(clients[1].isStopped).toBe(true);
  });

  it("WEB_EXPORT descarga el fichero y cuenta lo que lleva; un fallo se dice", async () => {
    URL.createObjectURL = vi.fn(() => "blob:x");
    URL.revokeObjectURL = vi.fn();
    exportMock.mockResolvedValueOnce({
      parts: [new Uint8Array(3)],
      counts: { bots: 2, versions: 5, loadouts: 2, teams: 1 },
      warnings: ["un aviso"],
    });
    render(<PortableSection />);
    click("portable-export");
    const done = await screen.findByTestId("portable-exported");
    expect(done.textContent).toMatch(/2 bot\(s\), 5 versión\(es\)/);
    expect(done.textContent).toContain("un aviso");
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    exportMock.mockRejectedValueOnce(httpError(503, "unavailable", "caído"));
    click("portable-export");
    expect((await screen.findByTestId("portable-export-error")).textContent).toContain("caído");
    expect(screen.queryByTestId("portable-exported")).toBeNull();
  });
});
