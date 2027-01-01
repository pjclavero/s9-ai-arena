// @vitest-environment jsdom
/**
 * V1 ADM-8 · Pantalla «Estado y avisos» (API simulada): avisos con su enlace a la pantalla que los resuelve, servicios
 * caídos o desconocidos pintados como tales sin romper el resto, 403 con mensaje claro y sin «null»/«undefined».
 * Mutantes en scripts/adm8-mutants.py (WEB8_*).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

vi.mock("../src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/api.js")>()),
  api: vi.fn(),
}));

import { api } from "../src/api.js";
import { StatusPage, reasonText, type AdminOverview } from "../src/pages/admin/StatusPage.js";
import { ADMIN_SECTIONS } from "../src/admin-nav.js";

const apiMock = api as unknown as ReturnType<typeof vi.fn>;
const ME = { id: "me", displayName: "Ana", email: "ana@x.es", roles: ["admin"], twoFactorEnabled: true } as never;

function overview(p: Partial<AdminOverview> = {}): AdminOverview {
  return {
    generatedAt: "2026-11-29T10:00:00.000Z",
    overall: "ok",
    services: [
      { id: "database", label: "Base de datos", state: "ok", reason: null, lastSeenAt: "2026-11-29T10:00:00.000Z" },
      { id: "worker", label: "Worker de torneos", state: "ok", reason: null, lastSeenAt: "2026-11-29T09:59:40.000Z" },
      { id: "backup", label: "Copias de seguridad", state: "unknown", reason: "not_observable", lastSeenAt: null },
    ],
    alerts: [],
    version: {
      api: { commit: "0123456789abcdef", builtAt: null },
      worker: { commit: null, startedAt: null },
      migrations: { applied: 30, expected: 30, latest: "033_service_heartbeats", pending: [], unknown: [] },
    },
    queue: {
      needsReview: 0,
      needsReviewNew24h: 0,
      queued: 0,
      running: 0,
      oldestReadySeconds: null,
      stuckBattles: 0,
      leaseExpiredBattles: 0,
    },
    tournaments: { running: 0, stuck: [], stuckTruncated: false },
    storage: {
      replays: { usedBytes: 1024, quotaBytes: 20 * 1024 ** 3, ratio: 0, state: "ok" },
      trash: { count: 0, bytes: 0 },
      physical: {
        state: "ok",
        totalBytes: 100 * 1024 ** 3,
        availableBytes: 60 * 1024 ** 3,
        minFreeBytes: 5 * 1024 ** 3,
        reason: null,
      },
    },
    backup: {
      observable: false,
      lastSuccessAt: null,
      lastFinishedAt: null,
      lastExitCode: null,
      outcome: null,
      executorAlive: null,
    },
    janitor: { enabled: false, lastFinishedAt: null, heartbeatAt: null, settingsReadable: true },
    streamer: { reachable: false, state: null },
    admins: { active: 1, withoutTwoFactor: 0 },
    ...p,
  };
}

afterEach(() => {
  cleanup();
  apiMock.mockReset();
});

describe("ADM-8 · pantalla Estado y avisos", () => {
  it("WEB8_AVISOS: cada aviso con su enlace a la pantalla que lo resuelve; sin avisos, lo dice", async () => {
    apiMock.mockResolvedValueOnce(
      overview({
        overall: "degraded",
        alerts: [
          {
            id: "worker_no_heartbeat",
            severity: "critical",
            title: "El worker de torneos no late",
            message: "m1",
            href: "#/queue",
            action: "Ver batallas y cola",
          },
          {
            id: "admin_no_2fa",
            severity: "warning",
            title: "El único administrador no tiene 2FA",
            message: "m2",
            href: "#/account",
            action: "Ir a Mi cuenta",
          },
        ],
      }),
    );
    render(<StatusPage me={ME} />);
    const link = await screen.findByTestId("alert-worker_no_heartbeat-link");
    expect(link.getAttribute("href")).toBe("#/queue");
    expect(screen.getByTestId("alert-worker_no_heartbeat").textContent).toContain("Crítico");
    expect(screen.getByTestId("alert-admin_no_2fa-link").getAttribute("href")).toBe("#/account");
    expect(screen.queryByTestId("status-no-alerts")).toBeNull();
    cleanup();
    apiMock.mockResolvedValueOnce(overview());
    render(<StatusPage me={ME} />);
    expect((await screen.findByTestId("status-no-alerts")).textContent).toContain("No hay avisos");
  });

  it("F3_05 el resultado de la última copia y la cola se leen en palabras, no con el estado interno", async () => {
    const backup = { ...overview().backup, observable: true, lastFinishedAt: "2026-11-29T04:15:00.000Z" };
    for (const [outcome, word] of [
      ["success", "correcta"],
      ["partial", "incompleta"],
      ["failure", "fallida"],
    ]) {
      apiMock.mockResolvedValueOnce(overview({ backup: { ...backup, outcome } }));
      render(<StatusPage me={ME} />);
      const text = (await screen.findByTestId("status-backup")).textContent;
      expect(text).toContain(`(${word})`);
      expect(text).not.toContain(outcome);
      expect(screen.getByTestId("status-queue").textContent).not.toContain("needs_review");
      cleanup();
    }
  });

  it("WEB8_DEGRADADO: un servicio caído se pinta como caído con su motivo y el resto sigue visible", async () => {
    apiMock.mockResolvedValueOnce(
      overview({
        overall: "down",
        services: [
          { id: "database", label: "Base de datos", state: "ok", reason: null, lastSeenAt: null },
          { id: "replay-service", label: "Servicio de replays", state: "down", reason: "timeout", lastSeenAt: null },
          { id: "streamer", label: "Streamer", state: "down", reason: "http_503", lastSeenAt: null },
        ],
        queue: null,
      }),
    );
    render(<StatusPage me={ME} />);
    const row = await screen.findByTestId("service-replay-service");
    expect(row.getAttribute("data-state")).toBe("down");
    expect(row.textContent).toContain("caído");
    expect(row.textContent).toContain("no responde a tiempo");
    expect(screen.getByTestId("service-streamer").textContent).toContain("HTTP 503");
    expect(screen.getByTestId("status-overall").textContent).toContain("Hay servicios caídos");
    // El resto de bloques se sigue pintando.
    expect(screen.getByTestId("status-migrations").textContent).toContain("30 de 30");
    expect(screen.getByTestId("status-storage")).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/\bundefined\b|\bnull\b|NaN|\[object Object\]/);
  });

  it("WEB8_403: sin permiso se muestra el error, no una pantalla vacía", async () => {
    apiMock.mockRejectedValueOnce(Object.assign(new Error("Requiere rol admin"), { status: 403 }));
    render(<StatusPage me={ME} />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/permiso|admin/i);
    expect(screen.queryByTestId("status-page")).toBeNull();
  });

  it("WEB8_NAV: la entrada «Estado y avisos» consume getAdminOverview y exige admin", () => {
    const s = ADMIN_SECTIONS.find((x) => x.href === "#/status");
    expect(s).toMatchObject({ label: "Estado y avisos", operations: ["getAdminOverview"], minRole: "admin" });
    expect(reasonText("not_observable")).toContain("no observable");
    expect(reasonText(null)).toBe("");
  });

  it("LOTEB_WEB_PANEL: las batallas retenidas por el modo se cuentan aparte, con enlace a Ajustes", async () => {
    apiMock.mockResolvedValue(overview({ queue: { ...overview().queue!, queued: 3, heldByMode: 2 } }));
    render(<StatusPage me={ME} />);
    const held = await screen.findByTestId("status-queue-held");
    expect(held.textContent).toContain("2 de captura de bandera esperando");
    expect(held.querySelector("a")!.getAttribute("href")).toBe("#/settings");
  });
});
