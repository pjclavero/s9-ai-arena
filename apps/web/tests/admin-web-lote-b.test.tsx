// @vitest-environment jsdom
/**
 * V1 · Administración web, lote B (API simulada): captura de bandera en Ajustes, control de tasa en Streaming y horario
 * y retención en Copias de seguridad. Guardado con versión, 409, fallo de carga y de refresco, foco de teclado, textos.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("../src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/api.js")>()),
  api: vi.fn(),
}));

import { api } from "../src/api.js";
import { SettingsPage, type SystemSetting } from "../src/pages/admin/SettingsPage.js";
import {
  BackupsPage,
  dailyTimeOf,
  scheduleText,
  type AppliedSchedule,
  type BackupsOverview,
} from "../src/pages/admin/BackupsPage.js";
import { RateControlCard, type StreamingAdminState } from "../src/pages/StreamingPage.js";

const apiMock = api as unknown as ReturnType<typeof vi.fn>;
const ME = { id: "me", displayName: "Ana", email: "ana@x.es", roles: ["admin"], twoFactorEnabled: false } as never;

afterEach(() => {
  cleanup();
  apiMock.mockReset();
});

const def = (o: Partial<SystemSetting>): SystemSetting => ({
  key: "x",
  type: "boolean",
  min: null,
  max: null,
  options: null,
  default: false,
  consumer: "api",
  apply: "hot",
  requiresRestart: false,
  description: "d",
  envCeiling: null,
  value: false,
  source: "default",
  version: 0,
  updatedAt: null,
  ...o,
});
const CTF = def({ key: "battles.ctf_enabled" });
const RATE = def({ key: "streaming.rate_control", type: "enum", options: ["cbr", "capped"], value: "cbr" });
const TIME = def({ key: "backup.daily_time_utc", type: "time", value: "04:15" });
const DAYS = def({ key: "backup.replay_retention_days", type: "integer", min: 1, max: 36500, value: 180 });
const OTHER = def({ key: "replays.quota.max_bytes", type: "integer", min: 1, max: 100, value: 5, version: 2 });
const ALL = [CTF, RATE, TIME, DAYS, OTHER];

/** Servidor simulado: guarda, sube la versión y registra los PATCH. */
function server(initial: SystemSetting[], extra: (m: string, p: string) => unknown = () => ({})) {
  const st = { settings: initial, patches: [] as unknown[], fail: null as Error | null, failGet: null as Error | null };
  apiMock.mockImplementation(async (m: string, p: string, b?: unknown) => {
    if (p !== "/admin/settings") return extra(m, p);
    if (m === "GET") {
      if (st.failGet) throw st.failGet;
      return { settings: st.settings };
    }
    st.patches.push(b);
    if (st.fail) throw st.fail;
    const c = (b as { changes: { key: string; value: never }[] }).changes[0]!;
    st.settings = st.settings.map((s) =>
      s.key === c.key ? { ...s, value: c.value, version: s.version + 1, source: "database" } : s,
    );
    return { settings: st.settings };
  });
  return st;
}
const field = (key: string) => screen.getByTestId(`opset-${key}-input`) as HTMLInputElement;
const saveBtn = (key: string) => screen.getByTestId(`opset-${key}-save`);
const notice = (key: string) => screen.getByTestId(`opset-${key}-notice`).textContent;
const httpError = (status: number, message: string) => Object.assign(new Error(message), { status });

describe("W-11 · Ajustes → Captura de bandera", () => {
  it("LOTEB_WEB_CTF: se habilita con un guardado, con la versión, y dice qué pasa; no sale en la tabla general", async () => {
    const st = server(ALL);
    render(<SettingsPage me={ME} />);
    await screen.findByTestId("ctf-setting");
    expect(field(CTF.key).value).toBe("false");
    expect(screen.queryByTestId("setting-input-battles.ctf_enabled")).toBeNull();
    expect(screen.queryByTestId("setting-input-backup.daily_time_utc")).toBeNull();
    expect(screen.getByTestId("setting-input-replays.quota.max_bytes")).toBeTruthy();

    fireEvent.change(field(CTF.key), { target: { value: "true" } });
    fireEvent.click(saveBtn(CTF.key));
    await waitFor(() => expect(notice(CTF.key)).toMatch(/Habilitadas/));
    expect(st.patches).toEqual([{ changes: [{ key: CTF.key, value: true, expectedVersion: 0 }] }]);
    expect(field(CTF.key).value).toBe("true");
    // Volver atrás usa ya la versión nueva.
    fireEvent.change(field(CTF.key), { target: { value: "false" } });
    fireEvent.click(saveBtn(CTF.key));
    await waitFor(() => expect(notice(CTF.key)).toMatch(/Deshabilitadas/));
    expect(st.patches[1]).toEqual({ changes: [{ key: CTF.key, value: false, expectedVersion: 1 }] });
  });

  it("LOTEB_WEB_409: otro administrador lo cambió ⇒ se dice, se relee y no se pisa", async () => {
    const st = server(ALL);
    render(<SettingsPage me={ME} />);
    await screen.findByTestId("ctf-setting");
    st.fail = httpError(409, "conflicto");
    st.settings = st.settings.map((s) => (s.key === CTF.key ? { ...s, value: true, version: 7 } : s));
    fireEvent.click(saveBtn(CTF.key));
    expect(await screen.findByText(/Otro administrador lo cambió/)).toBeTruthy();
    await waitFor(() => expect(field(CTF.key).value).toBe("true"));
    st.fail = null;
    fireEvent.change(field(CTF.key), { target: { value: "false" } });
    fireEvent.click(saveBtn(CTF.key));
    await waitFor(() => expect(st.patches).toHaveLength(2));
    expect(st.patches[1]).toEqual({ changes: [{ key: CTF.key, value: false, expectedVersion: 7 }] });
  });

  it("LOTEB_WEB_FOCO: mientras guarda, el botón conserva el foco y un segundo clic no repite la orden", async () => {
    let release: () => void = () => undefined;
    const st = server(ALL);
    const base = apiMock.getMockImplementation() as (m: string, p: string, b?: unknown) => Promise<unknown>;
    apiMock.mockImplementation(async (m: string, p: string, b?: unknown) => {
      if (m === "PATCH") await new Promise<void>((r) => (release = r));
      return base(m, p, b);
    });
    render(<SettingsPage me={ME} />);
    await screen.findByTestId("ctf-setting");
    saveBtn(CTF.key).focus();
    fireEvent.click(saveBtn(CTF.key));
    expect(saveBtn(CTF.key).getAttribute("aria-disabled")).toBe("true");
    expect((saveBtn(CTF.key) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(saveBtn(CTF.key));
    expect(apiMock.mock.calls.filter((c) => c[0] === "PATCH")).toHaveLength(1);
    await act(async () => release());
    await waitFor(() => expect(saveBtn(CTF.key).getAttribute("aria-disabled")).toBe("false"));
    expect(document.activeElement).toBe(saveBtn(CTF.key));
    expect(st.patches).toHaveLength(1);
  });
});

describe("W-12 · Streaming → Control de tasa", () => {
  const card = (streamer: Partial<NonNullable<StreamingAdminState["streamer"]>> | null, uxState = "ready") =>
    render(<RateControlCard st={{ streamer, uxState } as unknown as StreamingAdminState} />);

  it("LOTEB_WEB_TASA: enseña lo guardado y lo que usa la emisión en curso; guardar avisa de que es para la próxima", async () => {
    const st = server(ALL);
    card({ rateControl: "cbr", defaultRateControl: "cbr" }, "live");
    expect((await screen.findByTestId("rate-saved")).textContent).toContain("Sin valor guardado");
    expect(screen.getByTestId("rate-in-use").textContent).toContain("constante");
    fireEvent.change(field(RATE.key), { target: { value: "capped" } });
    fireEvent.click(saveBtn(RATE.key));
    await waitFor(() => expect(notice(RATE.key)).toMatch(/próxima emisión/));
    expect(st.patches).toEqual([{ changes: [{ key: RATE.key, value: "capped", expectedVersion: 0 }] }]);
    await waitFor(() => expect(screen.getByTestId("rate-saved").textContent).toContain("Guardado: con techo"));
    expect(screen.getByTestId("rate-in-use").textContent).toContain("constante");
  });

  it("LOTEB_WEB_TASA_DEFECTO: sin valor guardado parte del modo de la instalación", async () => {
    server(ALL);
    card({ rateControl: null, defaultRateControl: "capped" });
    await screen.findByTestId("rate-saved");
    expect(field(RATE.key).value).toBe("capped");
    expect(screen.getByTestId("rate-in-use").textContent).toContain("ninguna");
    expect(screen.queryByTestId("rate-unsupported")).toBeNull();
  });

  it("LOTEB_WEB_TASA_ANTIGUO: con un streamer anterior avisa; un servidor sin el ajuste lo dice", async () => {
    server(ALL);
    card({ rateControl: "cbr", defaultRateControl: null });
    expect(await screen.findByTestId("rate-unsupported")).toBeTruthy();
    cleanup();
    server([]);
    card(null);
    expect(await screen.findByTestId("opset-empty")).toBeTruthy();
  });

  it("LOTEB_WEB_CARGA: si los ajustes no se cargan se dice y se puede reintentar", async () => {
    const st = server(ALL);
    st.failGet = new Error("sin conexión");
    card({ defaultRateControl: "cbr" });
    const err = await screen.findByTestId("opset-error");
    expect(err.textContent).toContain("sin conexión");
    st.failGet = null;
    fireEvent.click(screen.getByText("Reintentar"));
    expect(await screen.findByTestId("rate-saved")).toBeTruthy();
  });

  it("LOTEB_WEB_REFRESCO: si falla la relectura se conserva lo último y se avisa", async () => {
    const st = server(ALL);
    card({ defaultRateControl: "cbr" });
    await screen.findByTestId("rate-saved");
    st.failGet = new Error("sin conexión");
    fireEvent.click(saveBtn(RATE.key));
    expect((await screen.findByTestId("opset-stale")).textContent).toContain("desfasado");
    expect(screen.getByTestId("rate-saved")).toBeTruthy();
    expect(notice(RATE.key)).toMatch(/Guardado/);
  });
});

describe("W-14 · Copias → Horario y retención", () => {
  const APPLIED: AppliedSchedule = {
    cron: "15 4 * * *",
    next: null,
    replayRetentionDays: 90,
    timeSource: "environment",
    retentionSource: "environment",
    status: "ok",
  };
  const overview = (applied: AppliedSchedule | null, alive = true): BackupsOverview => ({
    executor: { alive, heartbeatAt: "2026-12-24T10:00:00Z" },
    schedule: {
      cron: "15 4 * * *",
      timezone: "UTC",
      nextRunAt: "2026-12-25T04:15:00Z",
      retention: "14 diarias",
      applied,
    },
    repository: { ok: true, checkedAt: null, error: null },
    lastBackup: { exitCode: 0, outcome: "success", finishedAt: null, lastSuccessAt: null, durationSeconds: null },
    snapshots: [],
    activeOperation: null,
    operations: [],
    maintenance: { active: false, reason: null, operationId: null, message: null, since: null },
  });
  const page = (o: { v: BackupsOverview }) => {
    const st = server(ALL, (m, p) => (m === "GET" && p === "/admin/backups" ? o.v : {}));
    render(<BackupsPage me={ME} />);
    return st;
  };

  it("LOTEB_WEB_HORARIO: próxima copia con su zona; la hora y los días se guardan por separado", async () => {
    const o = { v: overview(APPLIED) };
    const st = page(o);
    await screen.findByTestId(`opset-${TIME.key}`);
    expect(screen.getByTestId("next-backup").textContent).toContain("2026-12-25 04:15 UTC");
    expect(field(TIME.key).value).toBe("04:15");
    expect(field(DAYS.key).value).toBe("90"); // lo que usa el servicio, no el valor por defecto de la API
    o.v = overview({ ...APPLIED, next: { cron: "30 5 * * *", from: "2026-12-25" }, timeSource: "web" });
    fireEvent.change(field(TIME.key), { target: { value: "05:30" } });
    fireEvent.click(saveBtn(TIME.key));
    await waitFor(() => expect(notice(TIME.key)).toMatch(/05:30 UTC.*desde qué día vale/));
    expect(st.patches).toEqual([{ changes: [{ key: TIME.key, value: "05:30", expectedVersion: 0 }] }]);
    const pending = await screen.findByTestId("schedule-pending");
    expect(pending.textContent).toContain("hasta el 2026-12-25 (UTC) sigue todos los días a las 04:15 UTC");
    expect(pending.textContent).toContain("todos los días a las 05:30 UTC");
  });

  it("LOTEB_WEB_HORARIO_INVALIDO: no se envía un número fuera de rango y el foco va al campo", async () => {
    const st = page({ v: overview(APPLIED) });
    await screen.findByTestId(`opset-${DAYS.key}`);
    for (const bad of ["0", "", "2.5", "40000"]) {
      fireEvent.change(field(DAYS.key), { target: { value: bad } });
      fireEvent.click(saveBtn(DAYS.key));
      expect(screen.getByText(/número entero entre 1 y 36500/), bad).toBeTruthy();
      expect(document.activeElement).toBe(field(DAYS.key));
    }
    expect(st.patches).toEqual([]);
  });

  it("LOTEB_WEB_HORARIO_AVISOS: servicio parado, anterior, valor inválido y ajustes ilegibles se dicen", async () => {
    page({ v: overview(null, false) });
    expect(await screen.findByTestId("schedule-unsupported")).toBeTruthy();
    expect(screen.getByTestId("schedule-executor-down")).toBeTruthy();
    cleanup();
    page({ v: overview({ ...APPLIED, status: "invalid" }) });
    expect((await screen.findByTestId("schedule-problem")).textContent).toContain("no es válido");
    cleanup();
    page({ v: overview({ ...APPLIED, status: "unreadable" }) });
    expect((await screen.findByTestId("schedule-problem")).textContent).toContain("sigue copiando");
    cleanup();
    page({ v: overview({ ...APPLIED, status: "failed" }) });
    expect((await screen.findByTestId("schedule-problem")).textContent).toContain("no ha podido aplicar lo guardado");
  });

  it("LOTEC_WEB_HORARIO_FALLIDO: si no se pudo aplicar, no promete el cambio ni una próxima copia calculada con él", async () => {
    const next = { cron: "30 5 * * *", from: "2026-12-25" };
    page({ v: overview({ ...APPLIED, next, status: "failed" }) });
    expect(await screen.findByTestId("schedule-problem")).toBeTruthy();
    expect(screen.queryByTestId("schedule-pending")).toBeNull();
    const text = screen.getByTestId("next-backup").textContent;
    expect(text).toContain("no se puede calcular");
    expect(text).not.toContain("2026-12-25");
    expect(text).toContain("Horario vigente: todos los días a las 04:15 UTC");
    cleanup();
    // Sin cambio de por medio, la próxima copia es la del horario que sigue en uso.
    page({ v: overview({ ...APPLIED, status: "failed" }) });
    expect((await screen.findByTestId("next-backup")).textContent).toContain("2026-12-25 04:15 UTC");
  });

  it("LOTEB_WEB_MISMA_HORA: un cambio pendiente a la misma hora no se enseña como cambio", async () => {
    page({ v: overview({ ...APPLIED, next: { cron: "15 04 * * *", from: "2026-12-25" } }) });
    await screen.findByTestId("backup-schedule");
    expect(screen.queryByTestId("schedule-pending")).toBeNull();
  });

  it("LOTEB_WEB_CRON: un horario de la instalación que no es diario se enseña tal cual", () => {
    expect(dailyTimeOf("5 3 * * *")).toBe("03:05");
    expect(dailyTimeOf("0 */6 * * *")).toBeNull();
    expect(dailyTimeOf("99 3 * * *")).toBeNull();
    expect(scheduleText("0 */6 * * *")).toBe("0 */6 * * *");
    expect(scheduleText("15 4 * * *")).toBe("todos los días a las 04:15 UTC");
  });
});
