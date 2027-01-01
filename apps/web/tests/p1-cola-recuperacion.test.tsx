// @vitest-environment jsdom
/**
 * P1-COLA (05-dic) · «Reencolar», «Descartar» y «Desatascar» no hacían nada visible en producción: la confirmación,
 * los avisos y el informe se pintaban lejos del botón (la página lista hasta 50 batallas y 50 trabajos) y el gateway
 * no registró NI UN POST a esas rutas. Estos casos fijan que cada acción se ve, se envía UNA vez, informa del
 * resultado o del error, refresca el estado y no ofrece lo que el servidor rechazaría. API simulada; datos sintéticos.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("../src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/api.js")>()),
  api: vi.fn(),
}));

import { api } from "../src/api.js";
import {
  BattleQueuePage,
  type AdminBattle,
  type AdminJob,
  type StuckReport,
} from "../src/pages/admin/BattleQueuePage.js";

const apiMock = api as unknown as ReturnType<typeof vi.fn>;
const ME = { id: "me", displayName: "Ana", email: "ana@x.es", roles: ["admin"], twoFactorEnabled: false } as never;

const BID = "aaaaaaaa-1111-4111-8111-111111111111";
const JID = "bbbbbbbb-2222-4222-8222-222222222222";
const TID = "cccccccc-3333-4333-8333-333333333333";

const JOB: AdminJob = {
  id: JID,
  kind: "run_battle",
  status: "needs_review",
  attempts: 3,
  maxAttempts: 3,
  errorClass: "infrastructure",
  lastError: "[container_unavailable] sandbox_start_timeout",
  adminRequeues: 0,
  battleId: BID,
  tournamentId: null,
  lock: { held: false, lockedAt: null },
  runAfter: null,
  createdAt: "2026-11-22T18:50:00.000Z",
  updatedAt: "2026-11-22T20:42:00.000Z",
  actions: { requeue: true, discard: true },
  blockedBy: { requeue: null, discard: null },
  attemptsOverMax: false,
  confirmPhrases: { requeue: "REENCOLAR bbbbbbbb", discard: "DESCARTAR bbbbbbbb" },
};
const BATTLE: AdminBattle = {
  id: BID,
  status: "failed",
  failureKind: "infrastructure",
  tournament: { id: TID, name: "Copa", state: "finished" } as never,
  mode: "capture_the_flag",
  runAttempts: 3,
  lease: { state: "none", expiresAt: null },
  createdAt: "2026-11-22T18:50:00.000Z",
  job: {
    id: JID,
    kind: "run_battle",
    status: "needs_review",
    attempts: 3,
    maxAttempts: 3,
    errorClass: "infrastructure",
    lastError: null,
    adminRequeues: 0,
  },
  actions: { cancel: false, requeue: true, discard: true },
  confirmPhrases: { cancel: "CANCELAR BATALLA aaaaaaaa" },
};
const FINISHED_REPORT: StuckReport = {
  tournament: { id: TID, name: "Copa", state: "finished" },
  stuckBattles: [],
  liveBattles: 0,
  waitingBattles: 0,
  failedBattlesPendingSettle: 0,
  matchesReadyToClose: 0,
  needsReviewJobs: [],
  canUnstick: false,
  confirmPhrase: "DESATASCAR TORNEO cccccccc",
  impact: "El torneo no está en juego: no hay nada que desatascar.",
  schedule: null,
};

type Handler = (body?: unknown, opts?: unknown) => unknown;
function route(handlers: Record<string, Handler>) {
  apiMock.mockImplementation(async (method: string, path: string, body?: unknown, opts?: unknown) => {
    const key = `${method} ${path.split("?")[0]}`;
    const h = handlers[key];
    if (!h) throw new Error(`sin simular: ${key}`);
    return h(body, opts);
  });
}
const posts = (path: string) => apiMock.mock.calls.filter((c) => c[0] === "POST" && c[1] === path);
function fillConfirm(phrase: string) {
  fireEvent.change(screen.getByTestId("confirm-phrase-input"), { target: { value: phrase } });
  fireEvent.change(screen.getByTestId("confirm-password-input"), { target: { value: "pw" } });
}

/** Qué elementos se llevaron a la vista (jsdom no implementa `scrollIntoView`). */
let scrolled: Element[] = [];
beforeEach(() => {
  scrolled = [];
  Element.prototype.scrollIntoView = vi.fn(function (this: Element) {
    scrolled.push(this);
  });
});
afterEach(() => {
  cleanup();
  apiMock.mockReset();
  delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
});

async function open(jobs: AdminJob[] = [JOB], extra: Record<string, Handler> = {}) {
  route({ "GET /admin/battles": () => ({ items: [BATTLE] }), "GET /admin/jobs": () => ({ items: jobs }), ...extra });
  render(<BattleQueuePage me={ME} />);
  await screen.findByTestId(`admin-job-${JID}`);
}

describe("P1-COLA · las acciones se ven, se envían y dicen qué pasó", () => {
  it("P1_CONFIRMACION_VISIBLE: pulsar Reencolar o Descartar lleva la confirmación a la vista y le da el foco", async () => {
    await open();
    fireEvent.click(screen.getByTestId(`requeue-${JID}`));
    const area = screen.getByTestId("queue-action-area");
    expect(area.contains(screen.getByTestId("confirm-phrase-input"))).toBe(true);
    await waitFor(() => expect(scrolled).toContain(area));
    expect(document.activeElement).toBe(area);

    fireEvent.click(screen.getByTestId("confirm-cancel"));
    scrolled = [];
    fireEvent.click(screen.getByTestId(`discard-${JID}`));
    await waitFor(() => expect(scrolled).toContain(area));
    expect(area.textContent).toContain("Descartar el trabajo bbbbbbbb");
  });

  it("P1_REENCOLAR_OK: UNA petición con reautenticación, aviso visible y lista refrescada con el estado nuevo", async () => {
    let requeued = false;
    await open([JOB], {
      "GET /admin/jobs": () => ({ items: requeued ? [] : [JOB] }),
      [`POST /admin/jobs/${JID}/requeue`]: () => {
        requeued = true;
        return { jobId: JID, status: "queued", maxAttempts: 6, adminRequeues: 1 };
      },
    });
    fireEvent.click(screen.getByTestId(`requeue-${JID}`));
    fillConfirm("REENCOLAR bbbbbbbb");
    fireEvent.click(screen.getByTestId("confirm-submit"));
    const notice = await screen.findByTestId("queue-notice");
    expect(notice.textContent).toContain("Trabajo bbbbbbbb reencolado");
    expect(posts(`/admin/jobs/${JID}/requeue`)).toHaveLength(1);
    expect(posts(`/admin/jobs/${JID}/requeue`)[0][3]).toEqual({ reauth: true });
    expect(posts(`/admin/jobs/${JID}/requeue`)[0][2]).toMatchObject({
      password: "pw",
      confirmPhrase: "REENCOLAR bbbbbbbb",
    });
    await waitFor(() => expect(screen.queryByTestId(`admin-job-${JID}`)).toBeNull());
    expect(screen.getByTestId("jobs-empty")).toBeTruthy();
    expect(scrolled).toContain(screen.getByTestId("queue-action-area"));
  });

  it("P1_DOBLE_PULSACION: dos envíos seguidos mientras el primero está en vuelo ⇒ UNA sola petición", async () => {
    let release!: () => void;
    await open([JOB], {
      [`POST /admin/jobs/${JID}/discard`]: () =>
        new Promise((res) => {
          release = () => res({ jobId: JID, status: "failed", battleClosed: false });
        }),
    });
    fireEvent.click(screen.getByTestId(`discard-${JID}`));
    fillConfirm("DESCARTAR bbbbbbbb");
    const submit = screen.getByTestId("confirm-submit");
    act(() => {
      submit.click();
      submit.click();
    });
    expect(posts(`/admin/jobs/${JID}/discard`)).toHaveLength(1);
    await act(async () => release());
    expect((await screen.findByTestId("queue-notice")).textContent).toContain("descartado");
    expect(posts(`/admin/jobs/${JID}/discard`)).toHaveLength(1);
  });

  it.each([
    [
      "409 (otro admin ya actuó)",
      {
        status: 409,
        message: "x",
        body: { error: "job_not_in_review", message: "El trabajo ya no está pendiente de revisión" },
      },
      /No se puede ahora: El trabajo ya no está pendiente de revisión/,
    ],
    ["403", { status: 403, message: "Prohibido", body: { error: "forbidden", message: "Prohibido" } }, /.+/],
    ["500", { status: 500, message: "Error interno", body: { error: "internal", message: "Error interno" } }, /.+/],
    ["fallo de red", new TypeError("Failed to fetch"), /.+/],
  ])("P1_ERROR_VISIBLE %s: el error se muestra en la zona visible y no se anuncia éxito", async (_n, err, re) => {
    await open([JOB], {
      [`POST /admin/jobs/${JID}/requeue`]: () => {
        throw err;
      },
    });
    fireEvent.click(screen.getByTestId(`requeue-${JID}`));
    fillConfirm("REENCOLAR bbbbbbbb");
    fireEvent.click(screen.getByTestId("confirm-submit"));
    const alert = await screen.findByTestId("queue-action-error");
    expect(alert.textContent).toMatch(re);
    expect(alert.textContent!.trim().length).toBeGreaterThan(5);
    expect(screen.getByTestId("queue-action-area").contains(alert)).toBe(true);
    expect(screen.queryByTestId("queue-notice")).toBeNull();
    // la confirmación sigue abierta para reintentar o cancelar: nada se dio por hecho
    expect(screen.getByTestId("confirm-submit")).toBeTruthy();
  });

  it("P1_NO_RECUPERABLE: el servidor no lo aceptaría ⇒ botón desactivado con el motivo concreto y sin confirmación", async () => {
    const blocked: AdminJob = {
      ...JOB,
      actions: { requeue: false, discard: true },
      blockedBy: {
        requeue: { code: "battle_cancelled", message: "La batalla fue cancelada: no se reencola" },
        discard: null,
      },
    };
    await open([blocked]);
    const btn = screen.getByTestId(`requeue-${JID}`);
    expect((btn as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId(`requeue-blocked-${JID}`).textContent).toContain(
      "No se puede reencolar: La batalla fue cancelada: no se reencola",
    );
    fireEvent.click(btn);
    expect(screen.queryByTestId("confirm-phrase-input")).toBeNull();
    expect((screen.getByTestId(`discard-${JID}`) as HTMLButtonElement).disabled).toBe(false);
  });

  it("P1_INTENTOS_AGOTADOS_Y_LIMITE: límite de reencolados ⇒ sólo queda descartar, con el motivo", async () => {
    const limit: AdminJob = {
      ...JOB,
      adminRequeues: 5,
      actions: { requeue: false, discard: true },
      blockedBy: {
        requeue: {
          code: "requeue_limit",
          message: "Este trabajo ya se reencoló 5 veces: descártalo o revisa la causa (container_unavailable)",
        },
        discard: null,
      },
    };
    await open([limit]);
    expect((screen.getByTestId(`requeue-${JID}`) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId(`requeue-blocked-${JID}`).textContent).toContain("ya se reencoló 5 veces");
    expect(screen.getByTestId(`admin-job-${JID}`).textContent).toContain("reencolado 5×");
  });

  it("P1_INTENTOS_SOBRE_MAXIMO: 4/3 se muestra tal cual y se explica", async () => {
    await open([{ ...JOB, attempts: 4, attemptsOverMax: true }]);
    expect(screen.getByTestId(`admin-job-${JID}`).textContent).toContain("pendiente de revisión · 4/3");
    expect(screen.getByTestId(`attempts-over-max-${JID}`).textContent).toContain("el número es real");
  });

  it("P1_API_ANTIGUA: sin `blockedBy` se comporta como antes (sólo lo que `actions` permite)", async () => {
    const legacy = { ...JOB, actions: { requeue: false, discard: true } } as AdminJob;
    delete (legacy as { blockedBy?: unknown }).blockedBy;
    await open([legacy]);
    expect(screen.queryByTestId(`requeue-${JID}`)).toBeNull();
    expect((screen.getByTestId(`discard-${JID}`) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("P1-COLA · revisión independiente", () => {
  it.each(["done", "queued", "running", "failed"])(
    "P1_SIN_BOTONES_FUERA_DE_REVISION %s: con `job_not_in_review` no se pintan botones grises sin motivo",
    async (status) => {
      const b = { code: "job_not_in_review", message: "El trabajo ya no está pendiente de revisión" };
      await open([
        { ...JOB, status, actions: { requeue: false, discard: false }, blockedBy: { requeue: b, discard: b } },
      ]);
      expect(screen.queryByTestId(`requeue-${JID}`)).toBeNull();
      expect(screen.queryByTestId(`discard-${JID}`)).toBeNull();
      expect(screen.queryByTestId(`requeue-blocked-${JID}`)).toBeNull();
    },
  );

  it("P1_409_RECARGA: tras un 409 (otro admin ya actuó) la lista se refresca y deja de ofrecer la acción", async () => {
    let gets = 0;
    const after = {
      ...JOB,
      status: "queued",
      actions: { requeue: false, discard: false },
      blockedBy: {
        requeue: { code: "job_not_in_review", message: "x" },
        discard: { code: "job_not_in_review", message: "x" },
      },
    };
    await open([JOB], {
      "GET /admin/jobs": () => ({ items: gets++ === 0 ? [JOB] : [after] }),
      [`POST /admin/jobs/${JID}/requeue`]: () => {
        throw {
          status: 409,
          message: "x",
          body: { error: "job_not_in_review", message: "El trabajo ya no está pendiente de revisión" },
        };
      },
    });
    fireEvent.click(screen.getByTestId(`requeue-${JID}`));
    fillConfirm("REENCOLAR bbbbbbbb");
    fireEvent.click(screen.getByTestId("confirm-submit"));
    await screen.findByTestId("queue-action-error");
    await waitFor(() => expect(screen.queryByTestId(`requeue-${JID}`)).toBeNull());
    expect(gets).toBeGreaterThanOrEqual(2);
  });

  it("P1_SIN_DESPLAZAMIENTOS_DE_MAS: con un aviso en pantalla, cancelar una confirmación no vuelve a subir la página", async () => {
    await open([JOB], {
      [`POST /admin/jobs/${JID}/discard`]: () => ({ jobId: JID, status: "failed", battleClosed: false }),
    });
    fireEvent.click(screen.getByTestId(`discard-${JID}`));
    fillConfirm("DESCARTAR bbbbbbbb");
    fireEvent.click(screen.getByTestId("confirm-submit"));
    await screen.findByTestId("queue-notice");
    fireEvent.click(screen.getByTestId(`requeue-${JID}`));
    await screen.findByTestId("confirm-cancel");
    scrolled = [];
    fireEvent.click(screen.getByTestId("confirm-cancel"));
    await new Promise((r) => setTimeout(r, 20));
    expect(scrolled).toEqual([]);
  });
});

describe("P1-COLA · desatascar un torneo", () => {
  it("P1_DESATASCAR_TERMINADO: diagnosticar desde la fila lleva el informe a la vista y dice que no hay nada que hacer", async () => {
    await open([JOB], { [`GET /admin/tournaments/${TID}/stuck`]: () => FINISHED_REPORT });
    fireEvent.click(screen.getByTestId(`diagnose-${BID}`));
    const report = await screen.findByTestId("stuck-report");
    await waitFor(() => expect(scrolled).toContain(report));
    expect(report.textContent).toContain("no hay nada que desatascar");
    expect(screen.getByTestId("stuck-nothing")).toBeTruthy();
    expect(screen.queryByTestId("stuck-unstick")).toBeNull();
    expect(posts(`/admin/tournaments/${TID}/unstick`)).toHaveLength(0);
  });

  it("P1_DESATASCAR_RECUPERABLE: confirmar desatasca con UNA petición y el resultado se ve", async () => {
    const running: StuckReport = {
      ...FINISHED_REPORT,
      tournament: { id: TID, name: "Copa", state: "running" },
      stuckBattles: [{ id: BID, status: "scheduled", jobStatus: "needs_review" }],
      canUnstick: true,
      impact: "Se cerrarán 1 batalla(s) atascada(s) como fallidas SIN resultado.",
    };
    await open([JOB], {
      [`GET /admin/tournaments/${TID}/stuck`]: () => running,
      [`POST /admin/tournaments/${TID}/unstick`]: () => ({ changed: true, closedBattles: [BID] }),
    });
    fireEvent.click(screen.getByTestId(`diagnose-${BID}`));
    fireEvent.click(await screen.findByTestId("stuck-unstick"));
    const area = screen.getByTestId("queue-action-area");
    await waitFor(() => expect(scrolled).toContain(area));
    fillConfirm("DESATASCAR TORNEO cccccccc");
    fireEvent.click(screen.getByTestId("confirm-submit"));
    expect((await screen.findByTestId("queue-notice")).textContent).toContain("1 batalla(s) cerrada(s) sin resultado");
    expect(posts(`/admin/tournaments/${TID}/unstick`)).toHaveLength(1);
  });
});
