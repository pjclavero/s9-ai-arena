// @vitest-environment jsdom
/**
 * V1 ADM-4 · Pantalla «Batallas y cola» (API simulada). UN admin: frase del SERVIDOR, contraseña, mensajes claros
 * (incluido `totp_code_reused`) y acciones sólo si el servidor las permite. Mutantes en scripts/adm4-mutants.py.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("../src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/api.js")>()),
  api: vi.fn(),
}));

import { api } from "../src/api.js";
import { TOTP_REUSED_MESSAGE } from "../src/errors.js";
import {
  BattleQueuePage,
  queueActionMessage,
  type AdminBattle,
  type AdminJob,
  type StuckReport,
} from "../src/pages/admin/BattleQueuePage.js";

const apiMock = api as unknown as ReturnType<typeof vi.fn>;
const ME = { id: "me", displayName: "Ana", email: "ana@x.es", roles: ["admin"], twoFactorEnabled: false } as never;
const ME_2FA = { ...(ME as object), twoFactorEnabled: true } as never;

const BID = "aaaaaaaa-1111-4111-8111-111111111111";
const JID = "bbbbbbbb-2222-4222-8222-222222222222";
const TID = "cccccccc-3333-4333-8333-333333333333";

const BATTLE: AdminBattle = {
  id: BID,
  status: "running",
  failureKind: "none",
  tournament: null,
  mode: "deathmatch",
  runAttempts: 1,
  lease: { state: "live", expiresAt: "2026-11-28T10:00:00.000Z" },
  createdAt: "2026-11-28T09:00:00.000Z",
  job: {
    id: JID,
    kind: "run_battle",
    status: "running",
    attempts: 1,
    maxAttempts: 3,
    errorClass: null,
    lastError: null,
    adminRequeues: 0,
  },
  actions: { cancel: true, requeue: false, discard: false },
  confirmPhrases: { cancel: "CANCELAR BATALLA aaaaaaaa" },
};
const JOB: AdminJob = {
  id: JID,
  kind: "run_battle",
  status: "needs_review",
  attempts: 3,
  maxAttempts: 3,
  errorClass: "infrastructure",
  lastError: "[engine_start_failure] fallo",
  adminRequeues: 0,
  battleId: BID,
  tournamentId: null,
  lock: { held: false, lockedAt: null },
  runAfter: null,
  createdAt: "2026-11-28T09:00:00.000Z",
  updatedAt: "2026-11-28T09:05:00.000Z",
  actions: { requeue: true, discard: true },
  confirmPhrases: { requeue: "REENCOLAR bbbbbbbb", discard: "DESCARTAR bbbbbbbb" },
};
const REPORT: StuckReport = {
  tournament: { id: TID, name: "Copa", state: "running" },
  stuckBattles: [{ id: BID, status: "scheduled", jobStatus: "needs_review" }],
  liveBattles: 0,
  waitingBattles: 1,
  failedBattlesPendingSettle: 0,
  matchesReadyToClose: 0,
  needsReviewJobs: [{ id: JID, kind: "run_battle", lastErrorCode: "engine_start_failure" }],
  canUnstick: true,
  confirmPhrase: "DESATASCAR TORNEO cccccccc",
  impact: "Se cerrarán 1 batalla(s) atascada(s) como fallidas SIN resultado.",
};

function route(handlers: Record<string, (body?: unknown, opts?: unknown) => unknown>) {
  apiMock.mockImplementation(async (method: string, path: string, body?: unknown, opts?: unknown) => {
    const key = `${method} ${path.split("?")[0]}`;
    const h = handlers[key];
    if (!h) throw new Error(`sin simular: ${key}`);
    return h(body, opts);
  });
}
const lists = (battles: AdminBattle[] = [BATTLE], jobs: AdminJob[] = [JOB]) => ({
  "GET /admin/battles": () => ({ items: battles }),
  "GET /admin/jobs": () => ({ items: jobs }),
});
function confirmWith(phrase: string, password = "pw", totp?: string) {
  fireEvent.change(screen.getByTestId("confirm-phrase-input"), { target: { value: phrase } });
  fireEvent.change(screen.getByTestId("confirm-password-input"), { target: { value: password } });
  if (totp) fireEvent.change(screen.getByTestId("confirm-totp-input"), { target: { value: totp } });
  fireEvent.click(screen.getByTestId("confirm-submit"));
}

afterEach(() => {
  cleanup();
  apiMock.mockReset();
});

describe("ADM-4 · pantalla Batallas y cola", () => {
  it("F3_05 modo, estados, tipos y clases en palabras en las dos tablas, el detalle y el diagnóstico", async () => {
    const failed: AdminBattle = {
      ...BATTLE,
      status: "failed",
      failureKind: "bot_timeout",
      tournament: { id: TID, name: "Copa" },
      job: { ...BATTLE.job!, status: "needs_review" },
    };
    route({
      ...lists([failed]),
      [`GET /admin/jobs/${JID}`]: () => ({
        ...JOB,
        lastError: null,
        failureCounts: {},
        battle: {
          id: BID,
          status: "scheduled",
          failureKind: "none",
          runAttempts: 3,
          lease: { state: "expired", expiresAt: null },
          startedAt: null,
          finishedAt: null,
        },
      }),
      [`GET /admin/tournaments/${TID}/stuck`]: () => ({
        ...REPORT,
        schedule: {
          job: { id: JID, status: "failed", attempts: 3, maxAttempts: 3, lastError: null },
          matches: 0,
          battles: 0,
          stuck: true,
          actions: { retry: false, cancel: true },
          retryBlockedBy: "requeue_limit",
          confirmPhrases: { retry: "R", cancel: "C" },
          impact: "",
        },
      }),
    });
    render(<BattleQueuePage me={ME} />);
    const battle = (await screen.findByTestId(`admin-battle-${BID}`)).textContent;
    for (const t of ["Deathmatch", "fallida · bot sin respuesta", "pendiente de revisión · 1/3"])
      expect(battle).toContain(t);
    const job = screen.getByTestId(`admin-job-${JID}`).textContent;
    for (const t of ["jugar batalla", "pendiente de revisión · 3/3"]) expect(job).toContain(t);
    fireEvent.click(screen.getAllByTestId(`detail-${JID}`)[0]);
    const detail = (await screen.findByTestId("job-detail")).textContent;
    for (const t of [
      "jugar batalla",
      "Estado: pendiente de revisión",
      "clase infraestructura",
      "programada",
      "vencido",
    ])
      expect(detail).toContain(t);
    fireEvent.click(screen.getByTestId(`diagnose-${BID}`));
    const report = (await screen.findByTestId("stuck-report")).textContent;
    for (const t of ["(en juego)", "descartado o cancelado · 3/3", "ya se reintentó el máximo de veces"])
      expect(report).toContain(t);
    // Ningún estado interno a la vista en toda la pantalla (salvo el error técnico del trabajo).
    expect(document.body.textContent).not.toMatch(
      /deathmatch|failed|needs_review|bot_timeout|run_battle|scheduled|running|expired|infrastructure|requeue_limit/,
    );
  });

  it("LOTEB_WEB_RETENIDA: una batalla que espera por el modo deshabilitado dice por qué, en las dos tablas", async () => {
    const heldBy = { code: "mode_disabled", message: "Captura de bandera está deshabilitada: espera en la cola" };
    route(lists([{ ...BATTLE, heldBy }], [{ ...JOB, heldBy }]));
    render(<BattleQueuePage me={ME} />);
    expect((await screen.findByTestId(`battle-held-${BID}`)).textContent).toContain("espera en la cola");
    expect(screen.getByTestId(`job-held-${JID}`).textContent).toContain("espera en la cola");
  });

  it("WEB_CANCELAR: frase del servidor + contraseña ⇒ POST con reautenticación y aviso de parada", async () => {
    const calls: { body: unknown; opts: unknown }[] = [];
    route({
      ...lists(),
      [`POST /admin/battles/${BID}/cancel`]: (body, opts) => {
        calls.push({ body, opts });
        return { changed: true, stopping: true };
      },
    });
    render(<BattleQueuePage me={ME} />);
    fireEvent.click(await screen.findByTestId(`cancel-${BID}`));
    expect(screen.getByTestId("confirm-phrase").textContent).toBe("CANCELAR BATALLA aaaaaaaa");
    expect((screen.getByTestId("confirm-submit") as HTMLButtonElement).disabled).toBe(true);
    confirmWith("CANCELAR BATALLA aaaaaaaa");
    await waitFor(() => expect(screen.getByTestId("queue-notice").textContent).toMatch(/deteniendo/));
    expect(calls).toEqual([
      { body: { password: "pw", confirmPhrase: "CANCELAR BATALLA aaaaaaaa" }, opts: { reauth: true } },
    ]);
  });

  it("WEB_REENCOLAR_Y_DESCARTAR: sólo con las acciones que da el servidor, cada una con su frase", async () => {
    const seen: string[] = [];
    route({
      ...lists([{ ...BATTLE, actions: { cancel: false, requeue: false, discard: false } }]),
      [`POST /admin/jobs/${JID}/requeue`]: (body) => {
        seen.push(`requeue:${(body as { confirmPhrase: string }).confirmPhrase}`);
        return { status: "queued" };
      },
      [`POST /admin/jobs/${JID}/discard`]: (body) => {
        seen.push(`discard:${(body as { confirmPhrase: string }).confirmPhrase}`);
        return { status: "failed" };
      },
    });
    render(<BattleQueuePage me={ME} />);
    await screen.findByTestId(`requeue-${JID}`);
    expect(screen.queryByTestId(`cancel-${BID}`)).toBeNull();
    fireEvent.click(screen.getByTestId(`requeue-${JID}`));
    confirmWith("REENCOLAR bbbbbbbb");
    await waitFor(() => expect(screen.getByTestId("queue-notice").textContent).toMatch(/reencolado/));
    fireEvent.click(await screen.findByTestId(`discard-${JID}`));
    confirmWith("DESCARTAR bbbbbbbb");
    await waitFor(() => expect(screen.getByTestId("queue-notice").textContent).toMatch(/descartado/));
    expect(seen).toEqual(["requeue:REENCOLAR bbbbbbbb", "discard:DESCARTAR bbbbbbbb"]);
  });

  it("WEB_SIN_ACCIONES: un trabajo sin acciones permitidas no muestra botones", async () => {
    route(lists([], [{ ...JOB, status: "done", actions: { requeue: false, discard: false } }]));
    render(<BattleQueuePage me={ME} />);
    await screen.findByTestId(`admin-job-${JID}`);
    expect(screen.queryByTestId(`requeue-${JID}`)).toBeNull();
    expect(screen.queryByTestId(`discard-${JID}`)).toBeNull();
  });

  it("WEB_TOTP_REUSADO: con 2FA pide el código y explica totp_code_reused sin cerrar la confirmación", async () => {
    route({
      ...lists(),
      [`POST /admin/battles/${BID}/cancel`]: () => {
        throw Object.assign(new Error("Ese código ya se ha usado"), {
          status: 401,
          body: { error: "totp_code_reused", message: "Ese código ya se ha usado" },
        });
      },
    });
    render(<BattleQueuePage me={ME_2FA} />);
    fireEvent.click(await screen.findByTestId(`cancel-${BID}`));
    confirmWith("CANCELAR BATALLA aaaaaaaa", "pw", "123456");
    // ACC-2FA (#351) · el MISMO mensaje centralizado en errors.ts, pintado por ConfirmDestructive y sin duplicar arriba.
    await waitFor(() => expect(screen.getByTestId("confirm-error").textContent).toBe(TOTP_REUSED_MESSAGE));
    expect(screen.getByTestId("confirm-error").getAttribute("data-error-kind")).toBe("totp_code_reused");
    expect(screen.queryByTestId("queue-action-error")).toBeNull();
    expect(screen.getByTestId("confirm-destructive")).toBeTruthy();
  });

  it("WEB_MENSAJES: 401, 409 y 429 se explican en claro", () => {
    expect(queueActionMessage({ status: 401, body: { error: "unauthorized" } })).toMatch(/incorrectos/);
    expect(
      queueActionMessage({ status: 409, body: { error: "battle_busy", message: "La batalla se está ejecutando." } }),
    ).toMatch(/se está ejecutando/);
    expect(queueActionMessage({ status: 429 })).toMatch(/Demasiados intentos/);
    expect(queueActionMessage({ status: 401, body: { error: "totp_code_reused" } })).toBe(TOTP_REUSED_MESSAGE);
  });

  it("WEB_DESATASCAR: diagnostica, muestra el impacto del servidor y confirma con su frase", async () => {
    const posted: unknown[] = [];
    route({
      ...lists(),
      [`GET /admin/tournaments/${TID}/stuck`]: () => REPORT,
      [`POST /admin/tournaments/${TID}/unstick`]: (body) => {
        posted.push(body);
        return { changed: true, closedBattles: [BID] };
      },
    });
    render(<BattleQueuePage me={ME} />);
    await screen.findByTestId("admin-battles-table");
    fireEvent.change(screen.getByTestId("stuck-tournament"), { target: { value: "no-es-uuid" } });
    fireEvent.click(screen.getByTestId("stuck-diagnose"));
    expect((await screen.findByTestId("queue-form-error")).textContent).toMatch(/uuid/);
    fireEvent.change(screen.getByTestId("stuck-tournament"), { target: { value: TID } });
    fireEvent.click(screen.getByTestId("stuck-diagnose"));
    expect((await screen.findByTestId("stuck-count")).textContent).toMatch(/1/);
    fireEvent.click(screen.getByTestId("stuck-unstick"));
    expect(screen.getByTestId("confirm-impact-summary").textContent).toMatch(/SIN resultado/);
    confirmWith("DESATASCAR TORNEO cccccccc");
    await waitFor(() => expect(screen.getByTestId("queue-notice").textContent).toMatch(/1 batalla/));
    expect(posted).toEqual([{ password: "pw", confirmPhrase: "DESATASCAR TORNEO cccccccc" }]);
  });

  it("WEB_DIAGNOSTICAR_FILA: la fila de una batalla de torneo diagnostica su torneo sin pegar el UUID", async () => {
    const asked: string[] = [];
    route({
      ...lists([{ ...BATTLE, tournament: { id: TID, name: "Copa" } }]),
      [`GET /admin/tournaments/${TID}/stuck`]: () => {
        asked.push(TID);
        return REPORT;
      },
    });
    render(<BattleQueuePage me={ME} />);
    fireEvent.click(await screen.findByTestId(`diagnose-${BID}`));
    expect((await screen.findByTestId("stuck-count")).textContent).toMatch(/1/);
    expect(asked).toEqual([TID]);
    expect((screen.getByTestId("stuck-tournament") as HTMLInputElement).value).toBe(TID);
  });

  it("WEB_DIAGNOSTICAR_SOLO_TORNEO: una batalla de práctica no ofrece diagnosticar torneo", async () => {
    route(lists([{ ...BATTLE, tournament: null }]));
    render(<BattleQueuePage me={ME} />);
    await screen.findByTestId(`admin-battle-${BID}`);
    expect(screen.queryByTestId(`diagnose-${BID}`)).toBeNull();
  });

  it("WEB_DETALLE: muestra intentos, error (redactado por el servidor), lock y lease", async () => {
    route({
      ...lists(),
      [`GET /admin/jobs/${JID}`]: () => ({
        ...JOB,
        failureCounts: { engine_start_failure: 3 },
        battle: {
          id: BID,
          status: "failed",
          failureKind: "infrastructure",
          runAttempts: 3,
          lease: { state: "none", expiresAt: null },
          startedAt: null,
          finishedAt: null,
        },
      }),
    });
    render(<BattleQueuePage me={ME} />);
    fireEvent.click((await screen.findAllByTestId(`detail-${JID}`))[0]);
    const d = await screen.findByTestId("job-detail");
    expect(d.textContent).toMatch(/intentos 3\/3/);
    expect(d.textContent).toMatch(/engine_start_failure ×3/);
    expect(d.textContent).toMatch(/lease ninguno/);
  });

  it("WEB_MODO_DESHABILITADO: la fila dice el modo y el motivo; no se reencola pero sí se descarta", async () => {
    const message = "El modo captura la bandera está deshabilitado temporalmente.";
    route(
      lists(
        [],
        [
          {
            ...JOB,
            battleMode: "capture_the_flag",
            actions: { requeue: false, discard: true },
            blockedBy: { requeue: { code: "mode_disabled", message }, discard: null },
          },
        ],
      ),
    );
    render(<BattleQueuePage me={ME} />);
    expect((await screen.findByTestId(`job-mode-${JID}`)).textContent).toMatch(/Captura la bandera/);
    expect((screen.getByTestId(`requeue-${JID}`) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId(`requeue-blocked-${JID}`).textContent?.trim()).toBe(`No se puede reencolar: ${message}`);
    expect((screen.getByTestId(`discard-${JID}`) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByTestId(`discard-blocked-${JID}`)).toBeNull();
  });

  it("WEB_BUILD_SOLO_DESCARTAR: un bot_build aparcado se descarta y explica qué pasa con la versión", async () => {
    const posted: unknown[] = [];
    route({
      ...lists(
        [],
        [
          {
            ...JOB,
            kind: "bot_build",
            battleId: null,
            battleMode: null,
            actions: { requeue: false, discard: true },
            blockedBy: { requeue: { code: "job_kind_not_supported", message: "Su dueño la reenvía" }, discard: null },
          },
        ],
      ),
      [`POST /admin/jobs/${JID}/discard`]: (body) => {
        posted.push(body);
        return { status: "failed", battleClosed: false };
      },
    });
    render(<BattleQueuePage me={ME} />);
    expect((await screen.findByTestId(`requeue-blocked-${JID}`)).textContent).toMatch(/Su dueño la reenvía\./);
    expect(screen.queryByTestId(`job-mode-${JID}`)).toBeNull();
    fireEvent.click(screen.getByTestId(`discard-${JID}`));
    expect(screen.getByTestId("confirm-impact-summary").textContent).toMatch(/su dueño puede volver a enviarla/);
    confirmWith("DESCARTAR bbbbbbbb");
    await waitFor(() => expect(screen.getByTestId("queue-notice").textContent).toMatch(/descartado/));
    expect(posted).toEqual([{ password: "pw", confirmPhrase: "DESCARTAR bbbbbbbb" }]);
  });
});
