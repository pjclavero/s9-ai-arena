// @vitest-environment jsdom
/**
 * V1 ADM-2 + ADM-4b · Pantallas (API simulada):
 *  - «Ajustes del sistema»: las claves `worker.*` en su propia sección; una crítica pide reautenticación con el motivo
 *    del worker (no el de replays) y la envía en el PATCH.
 *  - «Batallas y cola»: un `generate_schedule` sin terminar tiene en su fila el botón «Torneo sin calendario»; el
 *    diagnóstico ofrece reintentar el calendario o cancelar el torneo con la frase del SERVIDOR.
 * Mutantes en scripts/adm2-adm4b-mutants.py.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("../src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/api.js")>()),
  api: vi.fn(),
}));

import { api } from "../src/api.js";
import { SettingsPage, type SystemSetting } from "../src/pages/admin/SettingsPage.js";
import { BattleQueuePage, type AdminJob, type StuckReport } from "../src/pages/admin/BattleQueuePage.js";

const apiMock = api as unknown as ReturnType<typeof vi.fn>;
const ME = { id: "me", displayName: "Ana", email: "ana@x.es", roles: ["admin"], twoFactorEnabled: false } as never;

afterEach(() => {
  cleanup();
  apiMock.mockReset();
});

const conc: SystemSetting = {
  key: "worker.concurrency",
  type: "integer",
  min: 1,
  max: 4,
  options: null,
  default: 1,
  consumer: "tournament-worker",
  apply: "hot",
  requiresRestart: false,
  sensitive: true,
  description: "Batallas simultáneas por worker",
  envCeiling: null,
  value: 1,
  source: "default",
  version: 0,
  updatedAt: null,
};
const quota: SystemSetting = {
  ...conc,
  key: "replays.quota.max_bytes",
  sensitive: false,
  max: 100,
  value: 10,
  default: 10,
};

describe("ADM-2 · Ajustes del worker", () => {
  it("WEB_AJUSTES_WORKER: sección propia y reautenticación con el motivo del worker", async () => {
    const patches: unknown[] = [];
    apiMock.mockImplementation(async (method: string, _p: string, body?: unknown) => {
      if (method === "GET") return { settings: [quota, conc] };
      patches.push(body);
      return {
        settings: [quota, { ...conc, value: 2, version: 1, source: "database" }],
        changed: [],
        pendingRestart: [],
      };
    });
    render(<SettingsPage me={ME} />);
    expect((await screen.findByTestId("settings-section-worker")).textContent).toMatch(/Servicio de batallas/);
    expect(screen.getByTestId("settings-section-replays")).toBeTruthy();
    expect(screen.getByTestId("setting-apply-worker.concurrency").getAttribute("data-apply")).toBe("hot");
    fireEvent.change(screen.getByTestId("setting-input-worker.concurrency"), { target: { value: "2" } });
    fireEvent.click(screen.getByTestId("setting-save-worker.concurrency"));
    const form = await screen.findByTestId("settings-reauth");
    expect(form.textContent).toMatch(/saturar la máquina/);
    expect(form.textContent).not.toMatch(/replays/);
    expect(patches).toEqual([]);
    fireEvent.change(screen.getByTestId("settings-reauth-password"), { target: { value: "pw" } });
    fireEvent.click(screen.getByTestId("settings-reauth-confirm"));
    await waitFor(() => expect(patches.length).toBe(1));
    expect(patches[0]).toEqual({
      changes: [{ key: "worker.concurrency", value: 2, expectedVersion: 0 }],
      password: "pw",
    });
  });
});

const TID = "cccccccc-3333-4333-8333-333333333333";
const JID = "dddddddd-4444-4444-8444-444444444444";
const SCHED_JOB: AdminJob = {
  id: JID,
  kind: "generate_schedule",
  status: "needs_review",
  attempts: 1,
  maxAttempts: 3,
  errorClass: null,
  lastError: "[unclassified] fallo",
  adminRequeues: 0,
  battleId: null,
  tournamentId: TID,
  lock: { held: false, lockedAt: null },
  runAfter: null,
  createdAt: "2026-11-29T09:00:00.000Z",
  updatedAt: "2026-11-29T09:05:00.000Z",
  actions: { requeue: true, discard: true },
  confirmPhrases: { requeue: "REENCOLAR dddddddd", discard: "DESCARTAR dddddddd" },
};
const schedule = (over: Partial<NonNullable<StuckReport["schedule"]>> = {}): StuckReport => ({
  tournament: { id: TID, name: "Copa", state: "closed" },
  stuckBattles: [],
  liveBattles: 0,
  waitingBattles: 0,
  failedBattlesPendingSettle: 0,
  matchesReadyToClose: 0,
  needsReviewJobs: [],
  canUnstick: false,
  confirmPhrase: "DESATASCAR TORNEO cccccccc",
  impact: "El torneo está cerrado y SIN calendario.",
  schedule: {
    job: { id: JID, status: "needs_review", attempts: 1, maxAttempts: 3, lastError: "[unclassified] fallo" },
    matches: 0,
    battles: 0,
    stuck: true,
    actions: { retry: true, cancel: true },
    retryBlockedBy: null,
    confirmPhrases: { retry: "REINTENTAR CALENDARIO cccccccc", cancel: "CANCELAR TORNEO cccccccc" },
    impact: "El torneo está cerrado y SIN calendario.",
    ...over,
  },
});
function route(handlers: Record<string, (body?: unknown, opts?: unknown) => unknown>) {
  apiMock.mockImplementation(async (method: string, path: string, body?: unknown, opts?: unknown) => {
    const h = handlers[`${method} ${path.split("?")[0]}`];
    if (!h) throw new Error(`sin simular: ${method} ${path}`);
    return h(body, opts);
  });
}
function confirmWith(phrase: string) {
  fireEvent.change(screen.getByTestId("confirm-phrase-input"), { target: { value: phrase } });
  fireEvent.change(screen.getByTestId("confirm-password-input"), { target: { value: "pw" } });
  fireEvent.click(screen.getByTestId("confirm-submit"));
}

describe("ADM-4b · torneo sin calendario en Batallas y cola", () => {
  it("WEB_CALENDARIO_REINTENTAR: botón en la fila ⇒ diagnóstico ⇒ reintentar con la frase del servidor", async () => {
    const calls: { body: unknown; opts: unknown }[] = [];
    route({
      "GET /admin/battles": () => ({ items: [] }),
      "GET /admin/jobs": () => ({ items: [SCHED_JOB] }),
      [`GET /admin/tournaments/${TID}/stuck`]: () => schedule(),
      [`POST /admin/tournaments/${TID}/schedule/retry`]: (body, opts) => {
        calls.push({ body, opts });
        return { status: "queued" };
      },
    });
    render(<BattleQueuePage me={ME} />);
    fireEvent.click(await screen.findByTestId(`schedule-${JID}`));
    expect(await screen.findByTestId("schedule-report")).toBeTruthy();
    expect(screen.queryByTestId("stuck-unstick")).toBeNull();
    fireEvent.click(screen.getByTestId("schedule-retry"));
    expect(screen.getByTestId("confirm-phrase").textContent).toBe("REINTENTAR CALENDARIO cccccccc");
    confirmWith("REINTENTAR CALENDARIO cccccccc");
    await waitFor(() => expect(screen.getByTestId("queue-notice").textContent).toMatch(/reencolado/));
    expect(calls).toEqual([
      { body: { password: "pw", confirmPhrase: "REINTENTAR CALENDARIO cccccccc" }, opts: { reauth: true } },
    ]);
  });

  it("WEB_CALENDARIO_CANCELAR: cancelar el torneo y, con calendario parcial, sólo cancelar", async () => {
    const calls: unknown[] = [];
    route({
      "GET /admin/battles": () => ({ items: [] }),
      "GET /admin/jobs": () => ({ items: [SCHED_JOB] }),
      [`GET /admin/tournaments/${TID}/stuck`]: () =>
        schedule({ matches: 2, actions: { retry: false, cancel: true }, retryBlockedBy: "schedule_partial" }),
      [`POST /admin/tournaments/${TID}/cancel`]: (body) => {
        calls.push(body);
        return { state: "cancelled" };
      },
    });
    render(<BattleQueuePage me={ME} />);
    fireEvent.click(await screen.findByTestId(`schedule-${JID}`));
    await screen.findByTestId("schedule-report");
    expect(screen.queryByTestId("schedule-retry")).toBeNull();
    expect(screen.getByTestId("schedule-retry-blocked").textContent).toMatch(/\(quedó un calendario a medias/);
    fireEvent.click(screen.getByTestId("schedule-cancel"));
    expect(screen.getByTestId("confirm-phrase").textContent).toBe("CANCELAR TORNEO cccccccc");
    confirmWith("CANCELAR TORNEO cccccccc");
    await waitFor(() => expect(screen.getByTestId("queue-notice").textContent).toMatch(/cancelado/));
    expect(calls).toEqual([{ password: "pw", confirmPhrase: "CANCELAR TORNEO cccccccc" }]);
  });

  it("WEB_CALENDARIO_SOLO_SIN_TERMINAR: un generate_schedule terminado no tiene botón", async () => {
    route({
      "GET /admin/battles": () => ({ items: [] }),
      "GET /admin/jobs": () => ({
        items: [
          { ...SCHED_JOB, status: "done" },
          { ...SCHED_JOB, id: "eeeeeeee-5555-4555-8555-555555555555", kind: "run_battle" },
        ],
      }),
    });
    render(<BattleQueuePage me={ME} />);
    await screen.findByTestId(`admin-job-${JID}`);
    expect(screen.queryByTestId(`schedule-${JID}`)).toBeNull();
    expect(screen.queryByTestId("schedule-eeeeeeee-5555-4555-8555-555555555555")).toBeNull();
  });
});
