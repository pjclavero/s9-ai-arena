// @vitest-environment jsdom
/**
 * V1 ADM-6 · Pantalla «Backups» (API simulada). UN admin: estado, órdenes, restauración viva con la frase del
 * SERVIDOR y reautenticación, modo mantenimiento con entrada y SALIDA desde la web, y el aviso público de
 * mantenimiento. Mutantes en scripts/adm6-mutants.py (WEB6_*).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("../src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/api.js")>()),
  api: vi.fn(),
  fetchJson: vi.fn(),
}));

import { api, fetchJson } from "../src/api.js";
import {
  BackupsPage,
  backupActionMessage,
  resultSummary,
  type BackupsOverview,
  type BackupOperation,
} from "../src/pages/admin/BackupsPage.js";
import { MaintenanceBanner } from "../src/MaintenanceBanner.js";

const apiMock = api as unknown as ReturnType<typeof vi.fn>;
const fetchMock = fetchJson as unknown as ReturnType<typeof vi.fn>;
const ME = { id: "me", displayName: "Ana", email: "ana@x.es", roles: ["admin"], twoFactorEnabled: false } as never;
const SID = "a1".repeat(32);

function overview(o: Partial<BackupsOverview> = {}): BackupsOverview {
  return {
    executor: { alive: true, heartbeatAt: "2026-11-29T10:00:00Z" },
    schedule: { cron: "15 4 * * *", timezone: "UTC", nextRunAt: "2026-11-30T04:15:00Z", retention: "14 diarias" },
    repository: { ok: true, checkedAt: "2026-11-29T10:00:00Z", error: null },
    lastBackup: {
      exitCode: 0,
      outcome: "success",
      finishedAt: "2026-11-29T04:20:00Z",
      lastSuccessAt: "2026-11-29T04:20:00Z",
      durationSeconds: 42,
    },
    snapshots: [
      {
        id: SID,
        shortId: SID.slice(0, 8),
        time: "2026-11-29T04:15:00Z",
        tags: ["s9-arena-data"],
        sizeBytes: 2 << 20,
        files: 9,
        restorable: true,
        verifiedAt: null,
        rehearsedAt: null,
        restorePhrase: `RESTAURAR ${SID.slice(0, 8)}`,
      },
    ],
    activeOperation: null,
    operations: [],
    maintenance: { active: false, reason: null, operationId: null, message: null, since: null },
    ...o,
  };
}

afterEach(() => {
  cleanup();
  apiMock.mockReset();
  fetchMock.mockReset();
});

function route(state: { data: BackupsOverview }, extra: (m: string, p: string, b: unknown) => unknown = () => ({})) {
  apiMock.mockImplementation(async (method: string, path: string, body: unknown) => {
    if (method === "GET" && path === "/admin/backups") return state.data;
    return extra(method, path, body);
  });
}

describe("ADM-6 · pantalla Backups", () => {
  it("WEB6_ESTADO: muestra servicio, repositorio, última y próxima copia y snapshots", async () => {
    route({ data: overview() });
    render(<BackupsPage me={ME} />);
    expect((await screen.findByTestId("executor-status")).textContent).toContain("en marcha");
    expect(screen.getByTestId("repo-status").textContent).toContain("accesible");
    expect(screen.getByTestId("last-backup").textContent).toContain("Última copia: correcta");
    expect(screen.getByTestId("next-backup").textContent).toContain("15 4 * * *");
    expect(screen.getByTestId(`snapshot-${SID.slice(0, 8)}`)).toBeTruthy();
  });

  it("WEB6_ORDENES: copia y ensayo se encargan; con una operación activa los botones se desactivan", async () => {
    const state = { data: overview() };
    route(state, () => ({}));
    render(<BackupsPage me={ME} />);
    fireEvent.click(await screen.findByTestId("backup-run"));
    await waitFor(() => expect(apiMock).toHaveBeenCalledWith("POST", "/admin/backups/run", {}));
    fireEvent.click(screen.getByTestId(`rehearse-${SID.slice(0, 8)}`));
    await waitFor(() => expect(apiMock).toHaveBeenCalledWith("POST", "/admin/backups/rehearsal", { snapshotId: SID }));
    cleanup();
    const active: BackupOperation = {
      id: "op1",
      kind: "backup.run",
      status: "running",
      params: {},
      result: null,
      leaseLive: true,
      createdAt: "2026-11-29T10:00:00Z",
      startedAt: null,
      finishedAt: null,
    };
    route({ data: overview({ activeOperation: active, operations: [active] }) });
    render(<BackupsPage me={ME} />);
    expect((await screen.findByTestId("active-operation")).textContent).toContain("Copia");
    expect((screen.getByTestId("backup-run") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId(`restore-${SID.slice(0, 8)}`) as HTMLButtonElement).disabled).toBe(true);
  });

  it("WEB6_RESTAURAR: frase del servidor + contraseña ⇒ POST con reautenticación", async () => {
    route({ data: overview() }, () => ({ operation: {}, maintenance: {} }));
    render(<BackupsPage me={ME} />);
    fireEvent.click(await screen.findByTestId(`restore-${SID.slice(0, 8)}`));
    expect(screen.getByTestId("confirm-phrase").textContent).toContain(`RESTAURAR ${SID.slice(0, 8)}`);
    expect(screen.getByTestId("confirm-impact-summary").textContent).toContain("copia previa");
    fireEvent.change(screen.getByTestId("confirm-phrase-input"), { target: { value: `RESTAURAR ${SID.slice(0, 8)}` } });
    fireEvent.change(screen.getByTestId("confirm-password-input"), { target: { value: "pw" } });
    fireEvent.click(screen.getByTestId("confirm-submit"));
    await waitFor(() =>
      expect(apiMock).toHaveBeenCalledWith(
        "POST",
        "/admin/backups/restore",
        { snapshotId: SID, confirmPhrase: `RESTAURAR ${SID.slice(0, 8)}`, password: "pw" },
        { reauth: true },
      ),
    );
    expect((await screen.findByTestId("backups-notice")).textContent).toContain("mantenimiento");
  });

  it("WEB6_MANTENIMIENTO_SALIR: con mantenimiento activo se sale desde la web con la contraseña", async () => {
    const state = {
      data: overview({
        maintenance: {
          active: true,
          reason: "restore",
          operationId: "x",
          message: null,
          since: "2026-11-29T10:00:00Z",
        },
      }),
    };
    route(state, (m, p) => {
      if (m === "PUT" && p === "/admin/maintenance") {
        state.data = overview();
        return { changed: true, released: { status: "failed" } };
      }
      return {};
    });
    render(<BackupsPage me={ME} />);
    expect((await screen.findByTestId("maintenance-on")).textContent).toContain("restauración en curso");
    fireEvent.click(screen.getByTestId("maintenance-exit"));
    fireEvent.change(screen.getByTestId("maintenance-password"), { target: { value: "pw" } });
    fireEvent.click(screen.getByTestId("maintenance-submit"));
    await waitFor(() =>
      expect(apiMock).toHaveBeenCalledWith(
        "PUT",
        "/admin/maintenance",
        { active: false, password: "pw" },
        { reauth: true },
      ),
    );
    expect((await screen.findByTestId("backups-notice")).textContent).toContain("marcado como fallida");
    expect(await screen.findByTestId("maintenance-off")).toBeTruthy();
  });

  it("WEB6_MENSAJES: 401, ocupado, servicio caído y restauración en curso se explican en claro", () => {
    expect(backupActionMessage({ status: 401 })).toMatch(/no se ha hecho nada/);
    expect(backupActionMessage({ status: 409, body: { error: "backup_busy" } })).toMatch(/en marcha/);
    expect(backupActionMessage({ status: 409, body: { error: "executor_unavailable" } })).toMatch(/no responde/);
    expect(backupActionMessage({ status: 409, body: { error: "restore_in_progress" } })).toMatch(/se cerrará solo/);
    const rolled: BackupOperation = {
      id: "o",
      kind: "restore.live",
      status: "failed",
      params: {},
      result: { rolledBack: true, precopySnapshotId: "b2".repeat(32), error: "falló la copia de los volúmenes" },
      leaseLive: false,
      createdAt: "",
      startedAt: null,
      finishedAt: null,
    };
    expect(resultSummary(rolled)).toMatch(/DEVUELTA a la copia previa b2b2b2b2/);
  });

  it("WEB6_AVISO_PUBLICO: el aviso de mantenimiento aparece para todos cuando está activo", async () => {
    fetchMock.mockResolvedValue({ active: true, reason: "restore", since: null, message: null });
    render(<MaintenanceBanner />);
    expect((await screen.findByTestId("maintenance-banner")).textContent).toContain("restaurando");
    cleanup();
    fetchMock.mockResolvedValue({ active: false, reason: null, since: null, message: null });
    render(<MaintenanceBanner />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/v1/maintenance"));
    // Sin sesión: nunca por api() (un 401 dispararía el refresco y «sesión caducada»).
    expect(apiMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId("maintenance-banner")).toBeNull();
  });
});
