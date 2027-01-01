// @vitest-environment jsdom
/**
 * V1 REPLAYS PR-6 · R355-01 (D-OP-44) · «Ajustes del sistema»: una clave SENSIBLE (janitor/retención de replays)
 * no se guarda sin reautenticación: la pantalla pide la contraseña (y TOTP) y la envía en el PATCH; una clave
 * normal se guarda sin pedir nada. Mutante: M-WEB-reauth-skipped (replay-pr6-mutants.mjs).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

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
import { SettingsPage, type SystemSetting } from "../src/pages/admin/SettingsPage.js";
import { TOTP_REUSED_MESSAGE } from "../src/errors.js";

const apiMock = api as unknown as ReturnType<typeof vi.fn>;
const ME = { id: "u1", displayName: "Ana", email: "a@a.es", roles: ["admin"], twoFactorEnabled: false };

const base: SystemSetting = {
  key: "replays.janitor.enabled",
  type: "boolean",
  min: null,
  max: null,
  options: null,
  default: false,
  consumer: "replay-service",
  apply: "hot",
  requiresRestart: false,
  sensitive: true,
  description: "Interruptor del janitor",
  envCeiling: null,
  value: false,
  source: "default",
  version: 0,
  updatedAt: null,
};
const plain: SystemSetting = {
  ...base,
  key: "replays.quota.max_bytes",
  type: "integer",
  min: 1,
  max: 100,
  sensitive: false,
  consumer: "tournament-worker",
  value: 10,
  default: 10,
};

afterEach(() => {
  cleanup();
  apiMock.mockReset();
});

function mount() {
  apiMock.mockImplementation(async (method: string) => {
    if (method === "GET") return { settings: [base, plain] };
    return { settings: [base, plain], changed: [], pendingRestart: [] };
  });
  render(<SettingsPage me={ME} />);
}

describe("PR-6 · reautenticación de claves sensibles en Ajustes", () => {
  it("[W1-reauth-sensible] una clave sensible pide contraseña y la envía; sin ella no hay PATCH", async () => {
    mount();
    fireEvent.click(await screen.findByTestId("setting-input-replays.janitor.enabled"));
    fireEvent.click(screen.getByTestId("setting-save-replays.janitor.enabled"));
    expect(await screen.findByTestId("settings-reauth")).toBeTruthy();
    expect(apiMock.mock.calls.filter((c) => c[0] === "PATCH")).toHaveLength(0);
    expect((screen.getByTestId("settings-reauth-confirm") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByTestId("settings-reauth-password"), { target: { value: "secreta" } });
    fireEvent.change(screen.getByTestId("settings-reauth-totp"), { target: { value: "123456" } });
    fireEvent.click(screen.getByTestId("settings-reauth-confirm"));
    await waitFor(() => expect(apiMock.mock.calls.filter((c) => c[0] === "PATCH")).toHaveLength(1));
    const body = apiMock.mock.calls.find((c) => c[0] === "PATCH")![2];
    expect(body).toMatchObject({
      changes: [{ key: "replays.janitor.enabled", value: true, expectedVersion: 0 }],
      password: "secreta",
      totp: "123456",
    });
  });

  it("[W4-sin-2fa] apagar la 2FA pide sólo la contraseña si no está en uso, y avisa para releer la cuenta", async () => {
    const s = { ...base, key: "accounts.two_factor_enabled", value: true, default: true };
    apiMock.mockImplementation(async (method: string) =>
      method === "GET" ? { settings: [s] } : { settings: [s], changed: [], pendingRestart: [] },
    );
    const onTwoFactorChange = vi.fn();
    render(<SettingsPage me={{ ...ME, twoFactorAvailable: false }} onTwoFactorChange={onTwoFactorChange} />);
    fireEvent.click(await screen.findByTestId(`setting-input-${s.key}`));
    fireEvent.click(screen.getByTestId(`setting-save-${s.key}`));
    fireEvent.change(await screen.findByTestId("settings-reauth-password"), { target: { value: "secreta" } });
    expect(screen.queryByTestId("settings-reauth-totp")).toBeNull();
    expect(onTwoFactorChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("settings-reauth-confirm"));
    await waitFor(() => expect(onTwoFactorChange).toHaveBeenCalledTimes(1));
  });

  it("[W2-no-sensible] una clave normal se guarda sin pedir reautenticación", async () => {
    mount();
    fireEvent.change(await screen.findByTestId("setting-input-replays.quota.max_bytes"), { target: { value: "20" } });
    fireEvent.click(screen.getByTestId("setting-save-replays.quota.max_bytes"));
    await waitFor(() => expect(apiMock.mock.calls.filter((c) => c[0] === "PATCH")).toHaveLength(1));
    expect(screen.queryByTestId("settings-reauth")).toBeNull();
    expect(apiMock.mock.calls.find((c) => c[0] === "PATCH")![2]).not.toHaveProperty("password");
  });

  it("[W3-totp-repetido] un TOTP ya usado (totp_code_reused) muestra el mensaje de errors.ts y deja el formulario abierto", async () => {
    apiMock.mockImplementation(async (method: string) => {
      if (method === "GET") return { settings: [base, plain] };
      throw Object.assign(new Error("401"), { status: 401, body: { error: "totp_code_reused" } });
    });
    render(<SettingsPage me={ME} />);
    fireEvent.click(await screen.findByTestId("setting-input-replays.janitor.enabled"));
    fireEvent.click(screen.getByTestId("setting-save-replays.janitor.enabled"));
    fireEvent.change(await screen.findByTestId("settings-reauth-password"), { target: { value: "secreta" } });
    fireEvent.change(screen.getByTestId("settings-reauth-totp"), { target: { value: "123456" } });
    fireEvent.click(screen.getByTestId("settings-reauth-confirm"));
    expect((await screen.findByTestId("settings-reauth-error")).textContent).toBe(TOTP_REUSED_MESSAGE);
    expect(screen.getByTestId("settings-reauth")).toBeTruthy();
    expect((screen.getByTestId("settings-reauth-totp") as HTMLInputElement).value).toBe("");
  });
});
