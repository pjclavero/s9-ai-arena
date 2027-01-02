// @vitest-environment jsdom
/**
 * V1 ADM-7 · Pantalla «Mantenimiento» (API simulada). UN admin: modo mantenimiento con motivo y duración máxima (y su
 * caducidad visible), precondiciones del reset, dry-run con recuentos y huella, y confirmación con la frase del
 * SERVIDOR, la huella y reautenticación. Mutantes en scripts/adm7-mutants.py (WEB7_*).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("../src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/api.js")>()),
  api: vi.fn(),
  fetchJson: vi.fn(),
}));

import { api, fetchJson } from "../src/api.js";
import { MaintenancePage, type ResetStatus, type ResetPreview } from "../src/pages/admin/MaintenancePage.js";
import { MaintenanceBanner } from "../src/MaintenanceBanner.js";

const apiMock = api as unknown as ReturnType<typeof vi.fn>;
const fetchMock = fetchJson as unknown as ReturnType<typeof vi.fn>;
const ME = { id: "me", displayName: "Ana", email: "ana@x.es", roles: ["admin"], twoFactorEnabled: false } as never;
const EXP = "2026-11-30T12:00:00Z";
const FP = "s9rp-0123456789abcdef0123456789abcdef";

function status(o: Partial<ResetStatus> = {}, active = true): ResetStatus {
  return {
    maintenance: active
      ? {
          active: true,
          reason: "manual",
          operationId: null,
          message: "Reset V1",
          since: "2026-11-30T10:00:00Z",
          expiresAt: EXP,
        }
      : { active: false, reason: null, operationId: null, message: null, since: null, expiresAt: null },
    preconditions: {
      ok: active,
      failures: active ? [] : [{ code: "maintenance_required", message: "Activa antes el modo mantenimiento" }],
      backup: active
        ? { shortId: "d4d4d4d4", verifiedBy: "backup.verify", verifiedAt: "2026-11-30T10:05:00Z", finishedAt: "x" }
        : null,
      runningBattles: 0,
      runningJobs: 0,
      alreadyApplied: false,
    },
    plan: ["jobs", "battles", "tournaments"],
    preserved: ["users", "bots", "bot_versions", "audit_log"],
    activeOperation: null,
    operations: [],
    backupMaxAgeHours: 6,
    ...o,
  };
}
const PREVIEW: ResetPreview = {
  operation: {
    id: "11111111-1111-4111-8111-111111111111",
    impact: {
      summary: "Borra 3 filas",
      counts: { battles: 1, tournaments: 1, jobs: 1 },
      planFingerprint: FP,
      fingerprint: "s9fp-x",
    },
  },
  confirmToken: "tok-1",
  confirmPhrase: "RESETEAR 3 FILAS 01234567",
  confirmTtlSeconds: 120,
  dryRun: { counts: { battles: { before: 1, after: 0 } }, tournaments: [] },
};

afterEach(() => {
  cleanup();
  apiMock.mockReset();
  fetchMock.mockReset();
});

function route(st: ResetStatus, extra: (m: string, p: string, b: unknown) => unknown = () => ({})) {
  apiMock.mockImplementation(async (method: string, path: string, body: unknown) => {
    if (method === "GET" && path === "/admin/maintenance/reset") return st;
    return extra(method, path, body);
  });
}

describe("ADM-7 · pantalla Mantenimiento", () => {
  it("WEB7_MOTIVO: entrar exige motivo y envía motivo y duración con reautenticación", async () => {
    route(status({}, false));
    render(<MaintenancePage me={ME} />);
    fireEvent.click(await screen.findByTestId("maintenance-enter"));
    fireEvent.change(screen.getByTestId("maintenance-password"), { target: { value: "pw" } });
    expect((screen.getByTestId("maintenance-submit") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByTestId("maintenance-message"), { target: { value: "Reset previo a V1" } });
    fireEvent.change(screen.getByTestId("maintenance-duration"), { target: { value: "30" } });
    fireEvent.click(screen.getByTestId("maintenance-submit"));
    await waitFor(() =>
      expect(apiMock).toHaveBeenCalledWith(
        "PUT",
        "/admin/maintenance",
        { active: true, password: "pw", message: "Reset previo a V1", durationMinutes: 30 },
        { reauth: true },
      ),
    );
  });

  it("WEB7_CADUCIDAD_VISIBLE: el panel y el aviso público muestran motivo y caducidad", async () => {
    route(status());
    render(<MaintenancePage me={ME} />);
    const on = await screen.findByTestId("maintenance-on");
    expect(on.textContent).toContain("Caduca solo");
    expect(on.textContent).toContain(new Date(EXP).toLocaleString());
    expect(on.textContent).toContain("Reset V1");
    cleanup();
    fetchMock.mockResolvedValue({ active: true, reason: "manual", since: null, message: "Reset V1", expiresAt: EXP });
    render(<MaintenanceBanner />);
    expect((await screen.findByTestId("maintenance-banner")).textContent).toContain(new Date(EXP).toLocaleString());
  });

  it("WEB7_PRECONDICIONES: sin mantenimiento el dry-run está desactivado y se explica por qué", async () => {
    route(status({}, false));
    render(<MaintenancePage me={ME} />);
    expect(((await screen.findByTestId("reset-dry-run")) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("reset-failures").textContent).toContain("modo mantenimiento");
    expect(screen.getByTestId("pre-backup").textContent).toContain("falta");
  });

  it("WEB7_DRYRUN_CONFIRMA: dry-run con recuentos y huella; confirmar envía token, frase, huella y contraseña", async () => {
    route(status(), (m, p) =>
      m === "POST" && p === "/admin/maintenance/reset" ? PREVIEW : { operation: {}, report: {} },
    );
    render(<MaintenancePage me={ME} />);
    fireEvent.click(await screen.findByTestId("reset-dry-run"));
    expect((await screen.findByTestId("reset-fingerprint")).textContent).toContain(FP);
    expect(screen.getByTestId("reset-counts").textContent).toContain("battles");
    expect(screen.getByTestId("confirm-phrase").textContent).toBe(PREVIEW.confirmPhrase);
    fireEvent.change(screen.getByTestId("confirm-phrase-input"), { target: { value: PREVIEW.confirmPhrase } });
    fireEvent.change(screen.getByTestId("confirm-password-input"), { target: { value: "pw" } });
    fireEvent.click(screen.getByTestId("confirm-submit"));
    await waitFor(() =>
      expect(apiMock).toHaveBeenCalledWith(
        "POST",
        `/admin/maintenance/reset/${PREVIEW.operation.id}/confirm`,
        { confirmToken: "tok-1", phrase: PREVIEW.confirmPhrase, fingerprint: FP, password: "pw" },
        { reauth: true },
      ),
    );
    expect((await screen.findByTestId("maintenance-notice")).textContent).toContain("aplicado");
  });

  it("WEB7_RECHAZO: un rechazo por huella cambiada se explica y dice que no se borró nada", async () => {
    route(status(), (m, p) => {
      if (m === "POST" && p === "/admin/maintenance/reset") return PREVIEW;
      throw Object.assign(new Error("x"), { status: 409, body: { error: "reset_rejected" } });
    });
    render(<MaintenancePage me={ME} />);
    fireEvent.click(await screen.findByTestId("reset-dry-run"));
    fireEvent.change(await screen.findByTestId("confirm-phrase-input"), { target: { value: PREVIEW.confirmPhrase } });
    fireEvent.change(screen.getByTestId("confirm-password-input"), { target: { value: "pw" } });
    fireEvent.click(screen.getByTestId("confirm-submit"));
    expect((await screen.findByTestId("maintenance-error")).textContent).toContain("NO se ha borrado nada");
  });

  it("WEB7_RECHAZO_MOTIVO: si la API dice por qué se rechazó, se enseña ese motivo", async () => {
    const message = "El reset no se ha hecho y no se ha borrado nada: 1 emisión(es) activa(s)";
    route(status(), () => {
      throw Object.assign(new Error("x"), { status: 409, body: { error: "reset_rejected", message } });
    });
    render(<MaintenancePage me={ME} />);
    fireEvent.click(await screen.findByTestId("reset-dry-run"));
    expect((await screen.findByTestId("maintenance-error")).textContent).toContain(message);
  });
});
