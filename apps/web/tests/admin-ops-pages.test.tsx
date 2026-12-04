// @vitest-environment jsdom
/**
 * R8.6/R8.7/R8.9 · Pantallas admin de ops (solo lectura):
 *  - System muestra conteos, invariantes de runtime y la capacidad REAL de ejecutar
 *    batallas (latido del tournament-worker, DIAG-1), separada de las banderas de CI;
 *  - Audit lista eventos y NUNCA se pinta vacía ante un fallo (role=alert + reintento);
 *  - Roles muestra la matriz endpoint→rol y filtra.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, fireEvent, cleanup, within } from "@testing-library/react";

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
import { SystemPage } from "../src/pages/SystemPage.js";
import { AuditPage } from "../src/pages/AuditPage.js";
import { RolesPage } from "../src/pages/RolesPage.js";

const apiMock = api as unknown as ReturnType<typeof vi.fn>;
const ME = { id: "u1", displayName: "Ana", email: "a@a.es", roles: ["admin"], twoFactorEnabled: false };

const STATUS = {
  env: "test",
  commit: "abc123",
  databaseOk: true,
  realRunnerEnabled: false,
  smokeDigestConfigured: false,
  battlesByStatus: { scheduled: 2, finished: 5 },
  buildsByStatus: { passed: 3 },
  botVersionsByState: { published: 4, draft: 1 },
  readyBots: 4,
  publishedMaps: 2,
  runtimePolicy: {
    privileged: false,
    dockerSocketMounted: false,
    seccompEnforced: true,
    digestRequired: true,
    signatureRequired: true,
    networkMode: "arena",
  },
};

afterEach(cleanup);
beforeEach(() => apiMock.mockReset());

const BEAT = "2026-12-04T17:00:00.000Z";
const exec = (state: "ok" | "stale" | "no_heartbeat" | "unknown") => ({
  executor: "tournament-worker",
  state,
  lastHeartbeatAt: state === "ok" || state === "stale" ? BEAT : null,
  workerCommit: "966ba1b",
  heartbeatMaxAgeSeconds: 120,
});

describe("R8.6 SystemPage", () => {
  it("muestra conteos e invariantes", async () => {
    apiMock.mockResolvedValue({ ...STATUS, battleExecution: exec("ok") });
    render(<SystemPage me={ME} />);
    expect(await screen.findByText("abc123")).toBeTruthy();
    expect(screen.getByText("scheduled: 2")).toBeTruthy();
    // readyBots
    expect(screen.getAllByText("4").length).toBeGreaterThan(0);
  });

  // DIAG-1 · Regresión del caso REAL de producción (04-dic): worker latiendo y batallas
  // jugándose, pero sin S9_RUN_REAL_DOCKER_E2E/SMOKE_BOT_DIGEST (banderas del arnés de CI)
  // ni NODE_ENV. Antes: «Las batallas no se pueden ejecutar» y «unknown» como valores.
  it("DIAG-1 · producción real: worker vivo + banderas de CI apagadas ⇒ NO dice que no se ejecuten", async () => {
    apiMock.mockResolvedValue({
      ...STATUS,
      env: null,
      commit: "966ba1b380e3f7e9be3d6097d8ec6a5b5c920747",
      realRunnerEnabled: false,
      smokeDigestConfigured: false,
      battleExecution: exec("ok"),
    });
    render(<SystemPage me={ME} />);
    const state = await screen.findByTestId("battle-execution-state");
    expect(state.textContent).toMatch(/worker de torneos activo/);
    // TD-075 · el latido no demuestra que el ejecutor esté cableado: no se afirma «operativa».
    expect(state.textContent).not.toMatch(/operativa/);
    expect(screen.queryByTestId("execution-unavailable")).toBeNull();
    expect(document.body.textContent).not.toMatch(/no se pueden ejecutar/);
    expect(screen.getByTestId("deployed-commit").textContent).toBe("966ba1b380e3f7e9be3d6097d8ec6a5b5c920747");
    // null = no declarado, sin la cadena «unknown» como si fuera un valor.
    expect(screen.getByTestId("deployed-env").textContent).toBe("no declarado");
    expect(document.body.textContent).not.toMatch(/unknown/);
    // Las banderas de CI se muestran, pero SEPARADAS y explicadas como pruebas automáticas.
    const ci = screen.getByTestId("ci-test-config");
    expect(ci.textContent).toMatch(/Runner real de pruebas E2E/);
    expect(ci.textContent).toMatch(/desactivado/);
    expect(screen.getByText(/No indica si las batallas se ejecutan/)).toBeTruthy();
  });

  it("DIAG-1 · el aviso de batallas detenidas sale SÓLO con evidencia (latido caducado)", async () => {
    apiMock.mockResolvedValue({ ...STATUS, realRunnerEnabled: true, battleExecution: exec("stale") });
    render(<SystemPage me={ME} />);
    const warn = await screen.findByTestId("execution-unavailable");
    expect(warn.textContent).toMatch(/no late desde/);
    expect(warn.textContent).toMatch(/es probable que las batallas estén detenidas/);
    expect(warn.textContent).toContain(BEAT);
    expect(warn.textContent).not.toMatch(/Battle execution|unavailable|environment/);
  });

  it.each([
    ["unknown", /no se puede determinar/],
    ["no_heartbeat", /sin latido registrado/],
  ] as const)("DIAG-1 · estado %s: se describe tal cual y SIN aviso de fallo", async (s, text) => {
    apiMock.mockResolvedValue({ ...STATUS, battleExecution: exec(s) });
    render(<SystemPage me={ME} />);
    expect((await screen.findByTestId("battle-execution-state")).textContent).toMatch(text);
    expect(screen.queryByTestId("execution-unavailable")).toBeNull();
  });

  it("DIAG-1 · API anterior (sin battleExecution): «no se puede determinar», nunca «no se ejecutan»", async () => {
    apiMock.mockResolvedValue(STATUS);
    render(<SystemPage me={ME} />);
    expect((await screen.findByTestId("battle-execution-state")).textContent).toMatch(/no se puede determinar/);
    expect(screen.queryByTestId("execution-unavailable")).toBeNull();
  });

  it("un fallo de carga se anuncia con role=alert y reintento", async () => {
    apiMock.mockRejectedValueOnce(new Error("api caída")).mockResolvedValueOnce(STATUS);
    render(<SystemPage me={ME} />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("No se pudo cargar el estado del sistema");
    fireEvent.click(within(alert).getByRole("button", { name: "Reintentar" }));
    expect(await screen.findByText("abc123")).toBeTruthy();
  });
});

describe("R8.7 AuditPage", () => {
  it("lista eventos de auditoría", async () => {
    apiMock.mockResolvedValue([
      { id: "1", action: "map.published", target: "map:arena-01@1", at: "2026-07-18T10:00:00.000Z" },
    ]);
    render(<AuditPage me={ME} />);
    expect(await screen.findByText("map.published")).toBeTruthy();
    expect(screen.getByText("map:arena-01@1")).toBeTruthy();
  });

  it("un fallo NUNCA se pinta como lista vacía (role=alert + reintento)", async () => {
    apiMock.mockRejectedValueOnce(new Error("gateway")).mockResolvedValueOnce([]);
    render(<AuditPage me={ME} />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("No se pudo cargar la auditoría");
    expect(screen.queryByText("No hay eventos de auditoría todavía.")).toBeNull();
    fireEvent.click(within(alert).getByRole("button", { name: "Reintentar" }));
    await screen.findByText("No hay eventos de auditoría todavía.");
  });
});

describe("R8.9 RolesPage", () => {
  const MATRIX = {
    roles: [
      { name: "visitor", rank: 0 },
      { name: "admin", rank: 6 },
    ],
    endpoints: [
      { operationId: "listBots", method: "GET", path: "/bots", minRole: "visitor" },
      { operationId: "getSystemStatus", method: "GET", path: "/system/status", minRole: "admin" },
    ],
  };

  it("muestra roles y la matriz endpoint→rol, y filtra", async () => {
    apiMock.mockResolvedValue(MATRIX);
    render(<RolesPage me={ME} />);
    expect(await screen.findByText("/system/status")).toBeTruthy();
    expect(screen.getByText("/bots")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("filtrar-endpoints"), { target: { value: "system" } });
    expect(screen.getByText("/system/status")).toBeTruthy();
    expect(screen.queryByText("/bots")).toBeNull();
  });
});
