// @vitest-environment jsdom
/**
 * V1 REPLAYS · PR-8 / ADM-5 · Pantalla «Replays y almacenamiento» (API simulada). UN admin: espacio, vista previa
 * obligatoria antes de guardar la retención, janitor encendido sólo tras revisar una simulación, acciones por replay
 * con la frase del SERVIDOR y reautenticación, y `totp_code_reused` con el mensaje centralizado.
 * Mutantes en apps/replay-service/scripts/replay-pr7-mutants.mjs (M-W*).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("../src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/api.js")>()),
  api: vi.fn(),
  downloadReplayExport: vi.fn(),
}));

import { api, downloadReplayExport, ApiRequestError } from "../src/api.js";
import { TOTP_REUSED_MESSAGE } from "../src/errors.js";
import { AdminReplaysPage, formatBytes, type AdminReplay } from "../src/pages/admin/AdminReplaysPage.js";

const apiMock = api as unknown as ReturnType<typeof vi.fn>;
const dlMock = downloadReplayExport as unknown as ReturnType<typeof vi.fn>;
const ME = { id: "me", displayName: "Ana", email: "ana@x.es", roles: ["admin"], twoFactorEnabled: false } as never;
const ME_2FA = { ...(ME as object), twoFactorEnabled: true } as never;
const BID = "aaaaaaaa-1111-4111-8111-111111111111";

const REPLAY: AdminReplay = {
  battleId: BID,
  state: "published",
  class: "practice",
  official: false,
  protected: false,
  protectedReason: null,
  battleStatus: "finished",
  statsState: "ready",
  truncated: false,
  ticks: 60,
  bytes: 2048,
  createdAt: "2026-11-28T09:00:00.000Z",
  trashedAt: null,
  inTrashFolder: false,
  restoreRequested: false,
  purgeRequested: false,
  actions: { delete: true, restore: false, purge: false, protect: true, unprotect: false, export: true },
  confirmPhrases: { delete: "BORRAR REPLAY aaaaaaaa", purge: "PURGAR REPLAY aaaaaaaa" },
};
const USAGE = {
  usedBytes: 3 * 1024 * 1024,
  byState: { published: { count: 2, bytes: 2 * 1024 * 1024 }, trashed: { count: 1, bytes: 1024 * 1024 } },
  byClass: {},
  pendingRequests: { restore: 0, purge: 0 },
  quota: { maxBytes: 1024 ** 3, usedPercent: 0.3 },
  reserve: { minFreeBytes: 512 * 1024 * 1024, availablePercentOfReserve: 400, belowReserve: false },
  filesystem: { totalBytes: 10 * 1024 ** 3, freeBytes: 3 * 1024 ** 3, availableBytes: 2 * 1024 ** 3 },
  filesystemError: null,
  janitor: { orphanFiles: 0, missingFiles: 0, livePartials: 0 },
};
const setting = (key: string, value: number | boolean, extra: object = {}) => ({
  key,
  type: typeof value === "boolean" ? "boolean" : "integer",
  min: 0,
  max: 3650,
  options: null,
  default: value,
  consumer: "replay-service",
  apply: "hot",
  requiresRestart: false,
  sensitive: true,
  description: "",
  envCeiling: null,
  value,
  source: "default",
  version: 3,
  updatedAt: null,
  ...extra,
});
const SETTINGS = [
  setting("replays.janitor.enabled", false),
  setting("replays.retention.practice_days", 30),
  setting("replays.quota.max_bytes", 1024 ** 3, { sensitive: false, min: 1024 ** 3, max: 2 ** 44 }),
];
const PLAN = {
  planId: "p1",
  total: 2,
  bytes: 4096,
  byClass: {},
  cap: 5,
  blocked: false,
  usesOverrides: false,
  expiresAt: new Date(Date.now() + 600_000).toISOString(),
  items: [{ battleId: BID, class: "practice", bytes: 2048, createdAt: "2026-11-01T00:00:00.000Z" }],
  confirmToken: "tok",
};

function route(over: Record<string, (body: any) => unknown> = {}) {
  apiMock.mockImplementation(async (method: string, path: string, body?: any) => {
    const key = `${method} ${path.split("?")[0]}`;
    if (over[key]) return over[key]!(body);
    switch (key) {
      case "GET /admin/replays/usage":
        return USAGE;
      case "GET /admin/replays/janitor":
        return { enabled: false, intervalMinutes: 60, settingsError: null, instances: [], lastRuns: [] };
      case "GET /admin/settings":
        return { settings: SETTINGS };
      case "GET /admin/replays":
        return { items: [REPLAY], nextCursor: null };
      case "POST /admin/replays/cleanup":
        return body?.mode === "dry_run"
          ? { ...PLAN, usesOverrides: !!body.overrides, confirmToken: body.overrides ? null : "tok" }
          : { trashed: 2, skipped: [], physicalCleanup: "deferred_until_enabled" };
      default:
        return {};
    }
  });
}
const calls = (method: string, prefix: string) =>
  apiMock.mock.calls.filter((c) => c[0] === method && String(c[1]).startsWith(prefix));

afterEach(() => {
  cleanup();
  apiMock.mockReset();
  dlMock.mockReset();
});

describe("PR-8 · AdminReplaysPage", () => {
  it("F3_05 clase, estado y pasadas en palabras en la lista, la simulación, el borrado y el janitor", async () => {
    route({
      "GET /admin/replays": () => ({
        items: [
          REPLAY,
          { ...REPLAY, battleId: BID.replace("aaaaaaaa", "bbbbbbbb"), class: "official", state: "purged" },
        ],
        nextCursor: null,
      }),
      "GET /admin/replays/janitor": () => ({
        enabled: true,
        intervalMinutes: 60,
        settingsError: null,
        instances: [{ owner: "j", lastFinishedAt: null, nextRunAt: null, lastOutcome: "ok" }],
        lastRuns: [{ at: null, outcome: "settings_unreadable" }],
      }),
    });
    render(<AdminReplaysPage me={ME} />);
    const row = (await screen.findByTestId(`replay-row-${BID}`)).textContent;
    expect(row).toContain("práctica");
    expect(row).toContain("publicado");
    const other = screen.getByTestId(`replay-row-${BID.replace("aaaaaaaa", "bbbbbbbb")}`).textContent;
    expect(other).toContain("oficial");
    expect(other).toContain("purgado");
    const runs = screen.getByTestId("janitor-runs").textContent;
    expect(runs).toContain("(correcta)");
    expect(runs).toContain("configuración ilegible");
    fireEvent.click(screen.getByTestId("cleanup-simulate"));
    expect((await screen.findByTestId("cleanup-items")).textContent).toContain("práctica");
    fireEvent.click(screen.getByTestId(`replay-delete-${BID}`));
    expect((await screen.findByTestId("confirm-impact-summary")).textContent).toContain("práctica");
    expect(document.body.textContent).not.toMatch(/practice\b(?!_)|\bofficial\b|\bpublished\b|\bpurged\b|_unreadable/);
  });

  it("[W1-espacio] muestra usado, disponible, % de cuota y % de la reserva tal como los da el servidor", async () => {
    route();
    render(<AdminReplaysPage me={ME} />);
    expect((await screen.findByTestId("usage-used")).textContent).toContain(formatBytes(USAGE.usedBytes));
    expect(screen.getByTestId("usage-available").textContent).toContain("2.0 GiB");
    expect(screen.getByTestId("usage-quota-percent").textContent).toContain("0.3 %");
    expect(screen.getByTestId("usage-reserve-percent").textContent).toContain("400 %");
    expect(screen.getByTestId("janitor-disabled-warning")).toBeTruthy();
  });

  it("[W2-vista-previa-obligatoria] un cambio de retención no se guarda sin ver antes su efecto; luego pide reautenticación", async () => {
    route();
    render(<AdminReplaysPage me={ME} />);
    const input = await screen.findByTestId("replay-setting-replays.retention.practice_days");
    fireEvent.change(input, { target: { value: "7" } });
    expect((screen.getByTestId("settings-save") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId("settings-preview"));
    await screen.findByTestId("settings-preview-result");
    const dry = calls("POST", "/admin/replays/cleanup").at(-1)!;
    expect(dry[2]).toEqual({ mode: "dry_run", overrides: { "replays.retention.practice_days": 7 } });
    expect((screen.getByTestId("settings-save") as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByTestId("settings-save"));
    // Clave sensible: formulario de reautenticación ANTES de enviar nada.
    expect(calls("PATCH", "/admin/settings")).toHaveLength(0);
    fireEvent.change(await screen.findByTestId("replays-reauth-password"), { target: { value: "pw" } });
    fireEvent.click(screen.getByTestId("replays-reauth-submit"));
    await waitFor(() => expect(calls("PATCH", "/admin/settings")).toHaveLength(1));
    expect(calls("PATCH", "/admin/settings")[0]![2]).toEqual({
      changes: [{ key: "replays.retention.practice_days", value: 7, expectedVersion: 3 }],
      password: "pw",
    });
    // Cambiar el valor DESPUÉS de la vista previa la invalida.
    fireEvent.change(screen.getByTestId("replay-setting-replays.retention.practice_days"), { target: { value: "5" } });
    expect((screen.getByTestId("settings-save") as HTMLButtonElement).disabled).toBe(true);
  });

  it("[W2b-tope] si la vista previa supera el tope, guardar exige marcar la confirmación explícita", async () => {
    route({
      "POST /admin/replays/cleanup": () => ({ ...PLAN, blocked: true, usesOverrides: true, confirmToken: null }),
    });
    render(<AdminReplaysPage me={ME} />);
    fireEvent.change(await screen.findByTestId("replay-setting-replays.retention.practice_days"), {
      target: { value: "1" },
    });
    fireEvent.click(screen.getByTestId("settings-preview"));
    await screen.findByTestId("settings-overcap-confirm");
    expect((screen.getByTestId("settings-save") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId("settings-overcap-confirm"));
    expect((screen.getByTestId("settings-save") as HTMLButtonElement).disabled).toBe(false);
  });

  it("[W3-janitor-tras-simulacion] encender el janitor sólo tras revisar una simulación, y con reautenticación", async () => {
    route();
    render(<AdminReplaysPage me={ME} />);
    const enable = await screen.findByTestId("janitor-enable");
    expect((enable as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("janitor-enable-hint")).toBeTruthy();
    fireEvent.click(screen.getByTestId("cleanup-simulate"));
    await screen.findByTestId("cleanup-plan");
    expect(screen.getByTestId("cleanup-total").textContent).toContain("2");
    expect((screen.getByTestId("janitor-enable") as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByTestId("janitor-enable"));
    fireEvent.change(await screen.findByTestId("replays-reauth-password"), { target: { value: "pw" } });
    fireEvent.click(screen.getByTestId("replays-reauth-submit"));
    await waitFor(() => expect(calls("PATCH", "/admin/settings")).toHaveLength(1));
    expect(calls("PATCH", "/admin/settings")[0]![2]).toEqual({
      changes: [{ key: "replays.janitor.enabled", value: true, expectedVersion: 3 }],
      password: "pw",
    });
  });

  it("[W4-borrar-frase] borrar usa la frase del SERVIDOR, motivo y contraseña", async () => {
    route({ "DELETE /admin/replays/aaaaaaaa-1111-4111-8111-111111111111": () => ({ physicalCleanup: "scheduled" }) });
    render(<AdminReplaysPage me={ME} />);
    fireEvent.click(await screen.findByTestId(`replay-delete-${BID}`));
    expect(screen.getByTestId("confirm-phrase").textContent).toContain("BORRAR REPLAY aaaaaaaa");
    fireEvent.change(screen.getByTestId("replay-reason"), { target: { value: "duplicado" } });
    fireEvent.change(screen.getByTestId("confirm-phrase-input"), { target: { value: "BORRAR REPLAY aaaaaaaa" } });
    fireEvent.change(screen.getByTestId("confirm-password-input"), { target: { value: "pw" } });
    fireEvent.click(screen.getByTestId("confirm-submit"));
    await waitFor(() => expect(calls("DELETE", "/admin/replays/")).toHaveLength(1));
    expect(calls("DELETE", "/admin/replays/")[0]![2]).toEqual({
      password: "pw",
      confirmPhrase: "BORRAR REPLAY aaaaaaaa",
      reason: "duplicado",
    });
    expect((await screen.findByTestId("replays-notice")).textContent).toMatch(/papelera/);
  });

  it("[W5-totp-reutilizado] `totp_code_reused` se explica con el mensaje centralizado y el formulario sigue abierto", async () => {
    route({
      [`DELETE /admin/replays/${BID}`]: () => {
        throw new ApiRequestError(401, { error: "totp_code_reused", message: "ya usado" });
      },
    });
    render(<AdminReplaysPage me={ME_2FA} />);
    fireEvent.click(await screen.findByTestId(`replay-delete-${BID}`));
    fireEvent.change(screen.getByTestId("replay-reason"), { target: { value: "duplicado" } });
    fireEvent.change(screen.getByTestId("confirm-phrase-input"), { target: { value: "BORRAR REPLAY aaaaaaaa" } });
    fireEvent.change(screen.getByTestId("confirm-password-input"), { target: { value: "pw" } });
    fireEvent.change(screen.getByTestId("confirm-totp-input"), { target: { value: "123456" } });
    fireEvent.click(screen.getByTestId("confirm-submit"));
    const err = await screen.findByTestId("confirm-error");
    expect(err.textContent).toContain(TOTP_REUSED_MESSAGE);
    expect(err.getAttribute("data-error-kind")).toBe("totp_code_reused");
    expect(screen.getByTestId("confirm-destructive")).toBeTruthy();
  });

  it("[W6-export] exportar descarga el paquete del servidor y avisa si está truncado", async () => {
    route();
    dlMock.mockResolvedValue({ bytes: 4096, truncated: true });
    render(<AdminReplaysPage me={ME} />);
    fireEvent.click(await screen.findByTestId(`replay-export-${BID}`));
    await waitFor(() => expect(dlMock).toHaveBeenCalledWith(BID));
    expect((await screen.findByTestId("replays-notice")).textContent).toMatch(/TRUNCADO/);
  });

  it("[W7-acciones-del-servidor] sólo se ofrecen las acciones que el servidor permite", async () => {
    route({
      "GET /admin/replays": () => ({
        items: [
          {
            ...REPLAY,
            protected: true,
            official: true,
            class: "official",
            actions: { delete: false, restore: false, purge: false, protect: false, unprotect: true, export: true },
            confirmPhrases: { ...REPLAY.confirmPhrases, unprotect: "DESPROTEGER OFICIAL aaaaaaaa" },
          },
        ],
        nextCursor: null,
      }),
    });
    render(<AdminReplaysPage me={ME} />);
    await screen.findByTestId(`replay-row-${BID}`);
    expect(screen.queryByTestId(`replay-delete-${BID}`)).toBeNull();
    expect(screen.queryByTestId(`replay-purge-${BID}`)).toBeNull();
    fireEvent.click(screen.getByTestId(`replay-unprotect-${BID}`));
    // Oficial: frase literal del servidor (acción crítica, D-7).
    expect(screen.getByTestId("confirm-phrase").textContent).toContain("DESPROTEGER OFICIAL aaaaaaaa");
  });
});
