// @vitest-environment jsdom
/**
 * V1 · Administración web, lote C (API simulada): auditoría con filtros, detalle y recorrido completo; versiones y
 * comprobaciones; y el worker de validación de bots en «Estado y avisos». Carga, vacío, error, fallo de refresco y foco.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

vi.mock("../src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/api.js")>()),
  api: vi.fn(),
}));

import { api } from "../src/api.js";
import { AuditPage, auditPath, type AuditEntry } from "../src/pages/AuditPage.js";
import { ChecksPage, checkReason, observedText, type PlatformChecks } from "../src/pages/admin/ChecksPage.js";
import { StatusPage, reasonText } from "../src/pages/admin/StatusPage.js";

const apiMock = api as unknown as ReturnType<typeof vi.fn>;
const ME = { id: "me", displayName: "Ana", email: "ana@x.es", roles: ["admin"], twoFactorEnabled: false } as never;

afterEach(() => {
  cleanup();
  apiMock.mockReset();
});

const entry = (n: number, o: Partial<AuditEntry> = {}): AuditEntry => ({
  id: String(n),
  action: "replay.deleted",
  target: `replay:${n}`,
  at: "2026-12-01T10:00:00.000Z",
  detailFields: [],
  detailHidden: 0,
  cursor: `c${n}`,
  ...o,
});
const page = (from: number, count: number) => Array.from({ length: count }, (_, i) => entry(from + i));
const lastPath = () => String(apiMock.mock.calls.at(-1)![1]);
const lastQuery = () => new URLSearchParams(lastPath().split("?")[1]);
const type = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });

describe("W-15 · Auditoría", () => {
  it("LOTEC_WEB_AUDIT_FILTROS: filtra por acción, autor y días completos, y quitar filtros vuelve a todo", async () => {
    apiMock.mockResolvedValue([entry(1)]);
    render(<AuditPage me={ME} />);
    await screen.findByTestId("audit-1");
    type("audit-action", " replay ");
    type("audit-actor", "ana");
    type("audit-from", "2026-12-01");
    type("audit-to", "2026-12-02");
    const button = screen.getByTestId("audit-apply");
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(apiMock).toHaveBeenCalledTimes(2));
    const q = lastQuery();
    expect(q.get("action")).toBe("replay");
    expect(q.get("actor")).toBe("ana");
    // Días del calendario de quien mira, los dos enteros.
    expect(q.get("from")).toBe(new Date(2026, 11, 1).toISOString());
    expect(q.get("to")).toBe(new Date(2026, 11, 3).toISOString());
    expect(document.activeElement, "el foco no se pierde al filtrar").toBe(button);

    apiMock.mockResolvedValue([]);
    fireEvent.click(button);
    expect(await screen.findByText("Ninguna entrada con estos filtros.")).toBeTruthy();
    fireEvent.click(screen.getByTestId("audit-clear"));
    expect(await screen.findByText("No hay eventos de auditoría todavía.")).toBeTruthy();
    expect(lastPath()).toBe(auditPath({ action: "", actor: "", from: "", to: "" }));
    expect((screen.getByTestId("audit-action") as HTMLInputElement).value).toBe("");
  });

  it("LOTEC_WEB_AUDIT_FECHAS: un intervalo al revés se dice y no se pide", async () => {
    apiMock.mockResolvedValue([entry(1)]);
    render(<AuditPage me={ME} />);
    await screen.findByTestId("audit-1");
    type("audit-from", "2026-12-05");
    type("audit-to", "2026-12-01");
    fireEvent.click(screen.getByTestId("audit-apply"));
    expect(screen.getByTestId("audit-form-error").textContent).toContain("posterior");
    expect(apiMock).toHaveBeenCalledTimes(1);
  });

  it("LOTEC_WEB_AUDIT_MAS: sigue con el cursor de la última entrada y los mismos filtros hasta el final", async () => {
    apiMock.mockResolvedValue([entry(1)]);
    render(<AuditPage me={ME} />);
    await screen.findByTestId("audit-1");
    type("audit-action", "replay");
    apiMock.mockResolvedValueOnce(page(1, 50));
    fireEvent.click(screen.getByTestId("audit-apply"));
    const more = await screen.findByTestId("audit-more");
    // Escrito y sin aplicar: no cambia lo que se está recorriendo.
    type("audit-action", "otra cosa");

    apiMock.mockRejectedValueOnce(new Error("corte"));
    fireEvent.click(more);
    expect((await screen.findByTestId("audit-more-error")).textContent).toContain("corte");
    expect(screen.getAllByTestId(/^audit-\d+$/)).toHaveLength(50);

    apiMock.mockResolvedValueOnce(page(51, 3));
    more.focus();
    fireEvent.click(more);
    await screen.findByTestId("audit-53");
    expect(lastQuery().get("cursor")).toBe("c50");
    expect(lastQuery().get("action")).toBe("replay");
    expect(screen.getAllByTestId(/^audit-\d+$/)).toHaveLength(53);
    expect(screen.queryByTestId("audit-more")).toBeNull();
    const count = screen.getByTestId("audit-count");
    expect(count.textContent).toContain("53 entradas; no hay más");
    expect(document.activeElement).toBe(count);
  });

  it("LOTEC_WEB_AUDIT_CARRERA: la respuesta de unos filtros anteriores no pisa la de los últimos", async () => {
    apiMock.mockResolvedValueOnce([entry(1)]);
    render(<AuditPage me={ME} />);
    await screen.findByTestId("audit-1");
    let late!: (v: AuditEntry[]) => void;
    apiMock.mockReturnValueOnce(new Promise<AuditEntry[]>((r) => (late = r)));
    fireEvent.click(screen.getByTestId("audit-apply"));
    apiMock.mockResolvedValueOnce([entry(2)]);
    fireEvent.click(screen.getByTestId("audit-apply"));
    await screen.findByTestId("audit-2");
    await act(async () => late([entry(3)]));
    expect(screen.queryByTestId("audit-3")).toBeNull();
    expect(screen.getByTestId("audit-2")).toBeTruthy();
  });

  it("LOTEC_WEB_AUDIT_DETALLE: enseña los campos en llano y cuántos no se enseñan", async () => {
    apiMock.mockResolvedValue([
      entry(1, {
        actorName: "Ana",
        actorId: "id-ana",
        detailFields: [
          { field: "reason", value: "limpieza" },
          { field: "official", value: false },
          { field: "policy.trashDays", value: 7 },
        ],
        detailHidden: 2,
      }),
      entry(2),
      // Una API anterior, sin detalle.
      { id: "3", action: "x", target: "y", at: "2026-12-01T10:00:00.000Z" },
    ]);
    render(<AuditPage me={ME} />);
    const detail = within(await screen.findByTestId("audit-detail-1"));
    expect(detail.getAllByRole("listitem", { hidden: true }).map((li) => li.textContent)).toEqual([
      "motivo: limpieza",
      "official: no",
      "policy.trashDays: 7",
    ]);
    expect(screen.getByTestId("audit-hidden-1").textContent).toContain("Hay 2 datos guardados que no se enseñan");
    expect(screen.getByTestId("audit-1").textContent).toContain("Ana");
    for (const id of ["2", "3"]) {
      expect(screen.getByTestId(`audit-detail-${id}`).textContent).toContain("no guarda nada más");
    }
    expect(screen.queryByTestId("audit-more")).toBeNull();
  });

  it("LOTEC_WEB_AUDIT_REFRESCO: si falla Actualizar, lo que había sigue y se avisa; el foco no se pierde", async () => {
    apiMock.mockResolvedValueOnce([entry(1)]).mockRejectedValueOnce(new Error("corte"));
    render(<AuditPage me={ME} />);
    await screen.findByTestId("audit-1");
    const refresh = screen.getByTestId("audit-refresh") as HTMLButtonElement;
    refresh.focus();
    fireEvent.click(refresh);
    expect(refresh.disabled).toBe(false);
    expect((await screen.findByTestId("audit-stale")).textContent).toContain("corte");
    expect(screen.getByTestId("audit-1")).toBeTruthy();
    expect(document.activeElement).toBe(refresh);
    apiMock.mockResolvedValueOnce([entry(2)]);
    fireEvent.click(refresh);
    await screen.findByTestId("audit-2");
    expect(screen.queryByTestId("audit-stale")).toBeNull();
  });

  it("LOTEC_WEB_AUDIT_REINTENTO: al reintentar tras un error, el foco pasa al título", async () => {
    apiMock.mockRejectedValueOnce(new Error("corte")).mockResolvedValueOnce([entry(1)]);
    render(<AuditPage me={ME} />);
    const retry = await screen.findByRole("button", { name: "Reintentar" });
    retry.focus();
    fireEvent.click(retry);
    await screen.findByTestId("audit-1");
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Auditoría" }));
  });
});

const checks = (o: Partial<PlatformChecks> = {}): PlatformChecks => ({
  generatedAt: "2026-12-01T10:00:00.000Z",
  summary: { ok: 1, not_checkable: 2 },
  versions: [
    { id: "api", label: "API", result: "ok", reason: "reference", commit: "0123456789abcdef", observedAt: null },
    { id: "backup", label: "Copias", result: "not_checkable", reason: "host_only", commit: null, observedAt: null },
  ],
  checks: [
    {
      id: "security.secret_mounted",
      label: "Secretos",
      result: "not_checkable",
      reason: "host_only",
      observedAt: null,
    },
  ],
  ...o,
});

describe("W-17 · Versiones y comprobaciones", () => {
  it("LOTEC_WEB_CHECKS_HONESTA: lo que no se puede comprobar se dice así, y no se pinta como correcto", async () => {
    apiMock.mockResolvedValue(checks());
    render(<ChecksPage />);
    expect(screen.getByRole("status").textContent).toContain("Cargando");
    for (const id of ["backup", "security.secret_mounted"]) {
      const row = await screen.findByTestId(`check-${id}`);
      expect(row.textContent).toContain("No se puede comprobar desde aquí");
      expect(row.textContent).not.toContain("Correcto");
      expect(row.querySelector(".ok")).toBeNull();
    }
    const summary = screen.getByTestId("checks-summary").textContent;
    expect(summary).toContain("Nada que revisar entre lo que se puede ver desde aquí");
    expect(summary).toContain("Sin comprobar desde aquí: 2");
    expect(screen.getByTestId("check-api").textContent).toContain("0123456789ab");
  });

  it("LOTEC_WEB_CHECKS_AVISA: un resultado antiguo, ausente o malo cuenta para revisar y lleva su fecha", async () => {
    const at = "2026-10-01T10:00:00.000Z";
    apiMock.mockResolvedValue(
      checks({
        versions: [{ id: "web", label: "Web", result: "missing", reason: "no_identity", commit: null, observedAt: at }],
        checks: [
          { id: "a", label: "A", result: "stale", reason: "copy_old", observedAt: at },
          { id: "b", label: "B", result: "missing", reason: "never_ran", observedAt: null },
        ],
      }),
    );
    render(<ChecksPage />);
    expect((await screen.findByTestId("checks-summary")).textContent).toContain("Para revisar: 3");
    expect(screen.getByTestId("check-web").textContent).toContain("Sin datos: no dice qué versión es");
    expect(screen.getByTestId("check-a").textContent).toContain("Antiguo");
    expect(screen.getByTestId("check-a").textContent).toContain(new Date(at).toLocaleString());
    expect(screen.getByTestId("check-b").textContent).toContain("Sin datos: no consta ninguna copia");
    expect(checkReason("codigo_nuevo")).toBe("codigo_nuevo");
  });

  it("LOTEC_WEB_CHECKS_DISTINTA: otra versión que la API no es un fallo ni cuenta para revisar", async () => {
    const at = "2026-12-01T10:00:00.000Z";
    apiMock.mockResolvedValue(
      checks({
        versions: [
          {
            id: "web",
            label: "Web",
            result: "different",
            reason: "maybe_deliberate",
            commit: "abcdef1",
            observedAt: at,
          },
        ],
      }),
    );
    render(<ChecksPage />);
    const row = await screen.findByTestId("check-web");
    expect(row.textContent).toContain("Distinta de la API: puede ser a propósito");
    expect(row.querySelector(".error, .warn")).toBeNull();
    expect(screen.getByTestId("checks-summary").textContent).toContain("Nada que revisar");
  });

  it("LOTEC_WEB_CHECKS_ANTIGUEDAD: la fecha va con los días que han pasado, sin juicio", () => {
    const now = "2026-12-01T10:00:00.000Z";
    const old = "2026-10-22T09:00:00.000Z";
    expect(observedText(old, now)).toBe(`${new Date(old).toLocaleString()} (hace 40 días)`);
    expect(observedText("2026-11-30T09:00:00.000Z", now)).toContain("(hace 1 día)");
    expect(observedText("2026-12-01T09:00:00.000Z", now)).not.toContain("hace");
    expect(observedText(null, now)).toBe("—");
  });

  it("LOTEC_WEB_CHECKS_REFRESCO: un fallo al cargar se dice; al actualizar, conserva los datos y el foco", async () => {
    apiMock.mockRejectedValueOnce(new Error("corte")).mockResolvedValueOnce(checks());
    render(<ChecksPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Reintentar" }));
    const refresh = await screen.findByTestId("checks-refresh");
    refresh.focus();
    apiMock.mockRejectedValueOnce(new Error("otro corte"));
    fireEvent.click(refresh);
    expect((await screen.findByTestId("checks-stale")).textContent).toContain("otro corte");
    expect(screen.getByTestId("check-api")).toBeTruthy();
    expect(document.activeElement).toBe(refresh);
  });
});

describe("worker de validación de bots en «Estado y avisos»", () => {
  const overview = (o: Record<string, unknown> = {}) => ({
    generatedAt: "2026-12-01T10:00:00.000Z",
    overall: "ok",
    services: [
      {
        id: "build-worker",
        label: "Worker de validación de bots",
        state: "unknown",
        reason: "not_reported",
        lastSeenAt: null,
      },
    ],
    alerts: [],
    version: {
      api: { commit: "aaaaaaa", builtAt: null },
      worker: { commit: null, startedAt: null },
      buildWorker: { commit: "bbbbbbbbbbbbbbbb", startedAt: null },
      migrations: null,
    },
    queue: null,
    builds: { queued: 2, running: 1, overdue: 0, runningSeconds: 180, oldestReadySeconds: 300, maintenance: false },
    tournaments: null,
    storage: null,
    backup: { observable: false },
    janitor: null,
    streamer: { reachable: false, state: null },
    admins: null,
    ...o,
  });

  it("LOTEC_WEB_BUILD: estado en llano, trabajo en curso, antigüedad de la cola y versión", async () => {
    apiMock.mockResolvedValue(overview());
    render(<StatusPage me={ME} />);
    expect((await screen.findByTestId("service-build-worker")).textContent).toContain("todavía no ha publicado");
    const builds = screen.getByTestId("status-builds").textContent;
    expect(builds).toContain("2 en espera (la más antigua, 5 min)");
    expect(builds).toContain("una en curso desde hace 3 min");
    expect(screen.getByTestId("status-version").textContent).toContain("bbbbbbbbbbbb");
    expect(reasonText("stuck_job")).toContain("superó su plazo");
  });

  it("LOTEC_WEB_ESTADO_REFRESCO: si falla Actualizar, el panel sigue, avisa y conserva el foco", async () => {
    // Una API anterior, sin los campos del worker de validación.
    const old = overview({ builds: undefined });
    delete (old.version as { buildWorker?: unknown }).buildWorker;
    apiMock.mockResolvedValueOnce(old).mockRejectedValueOnce(new Error("corte"));
    render(<StatusPage me={ME} />);
    const refresh = (await screen.findByTestId("status-refresh")) as HTMLButtonElement;
    expect(screen.queryByTestId("status-builds")).toBeNull();
    refresh.focus();
    fireEvent.click(refresh);
    expect(refresh.disabled).toBe(false);
    expect((await screen.findByTestId("status-stale")).textContent).toContain("corte");
    expect(screen.getByTestId("status-page")).toBeTruthy();
    expect(document.activeElement).toBe(refresh);
  });
});
