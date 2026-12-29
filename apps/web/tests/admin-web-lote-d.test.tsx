// @vitest-environment jsdom
/**
 * V1 · Administración web, lote D (W-13), con la API simulada: ajuste del registro, cuentas pendientes y su enlace,
 * activación y la pantalla de acceso con el registro cerrado. Carga, vacío, error, foco y portapapeles.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("../src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/api.js")>()),
  api: vi.fn(),
}));

import { api } from "../src/api.js";
import { activationLink, captureActivationFromLocation, clearActivation } from "../src/activation-link.js";
import { matchPublicRoute } from "../src/App.js";
import { ActivateAccountPage } from "../src/pages/ActivateAccountPage.js";
import { LoginPage } from "../src/pages/LoginPage.js";
import { PendingAccountsPanel, type PendingAccount } from "../src/pages/admin/PendingAccountsPanel.js";
import { SettingsPage, type SystemSetting } from "../src/pages/admin/SettingsPage.js";

const apiMock = api as unknown as ReturnType<typeof vi.fn>;
const ME = { id: "me", displayName: "Ana", email: "ana@x.es", roles: ["admin"], twoFactorEnabled: false } as never;
const TOKEN = "AbCdEfGhIjKlMnOpQrStUvWxYz012345";
const PASSWORD = "una frase bien larga";

type Handler = (body?: unknown, path?: string) => unknown;
function route(handlers: Record<string, Handler>) {
  apiMock.mockImplementation(async (method: string, path: string, body?: unknown) => {
    const handler = handlers[`${method} ${path.split("?")[0]}`];
    if (!handler) throw new Error(`sin simular: ${method} ${path}`);
    return handler(body, path);
  });
}
const calls = (method: string, prefix = "") =>
  apiMock.mock.calls.filter((c) => c[0] === method && String(c[1]).startsWith(prefix));
const httpError = (status: number, error: string, message: string) =>
  Object.assign(new Error(message), { status, body: { error, message } });
const fail = (e: Error) => () => {
  throw e;
};
/** Promesa que resuelve el propio test: congela la petición a medias. */
function gate<T>() {
  let release!: (v: T) => void;
  const promise = new Promise<T>((r) => (release = r));
  return { promise, release };
}

const account = (n: number, extra: Partial<PendingAccount> = {}): PendingAccount => ({
  id: `0000000${n}-0000-4000-8000-000000000000`,
  email: `p${n}@example.test`,
  displayName: `Persona ${n}`,
  createdAt: "2026-12-20T10:00:00.000Z",
  linkState: "active",
  linkExpiresAt: "2026-12-23T10:00:00.000Z",
  ...extra,
});
const A = account(1);
const B = account(2, { linkState: "expired" });
const C = account(3, { linkState: "revoked", linkExpiresAt: null });
const LIST = "GET /admin/pending-accounts";
const CREATE = "POST /admin/pending-accounts";
const linkOf = (a: PendingAccount) => `/admin/pending-accounts/${a.id}/link`;
const change = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } });

beforeEach(() => {
  apiMock.mockReset();
  clearActivation();
  window.history.replaceState(null, "", "/");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("W-13 · Usuarios → cuentas pendientes", () => {
  const fill = () => {
    change("pending-email", "nueva@example.test");
    change("pending-name", " Persona 9 ");
  };

  it("LOTED_WEB_LIST estado de cada enlace; revocar sólo donde hay uno que valga", async () => {
    route({ [LIST]: () => ({ items: [A, B, C] }) });
    render(<PendingAccountsPanel />);
    expect(screen.getByText(/Cargando las cuentas pendientes/)).toBeTruthy();
    const row = (a: PendingAccount) => screen.getByTestId(`pending-row-${a.id}`).textContent;
    await screen.findByTestId("pending-table");
    expect(row(A)).toMatch(/Persona 1.*p1@example\.test.*sin usar, vale hasta/);
    expect(row(B)).toMatch(/caducado/);
    expect(row(C)).toMatch(/Sin enlace/);
    expect(screen.getByTestId(`pending-revoke-${A.id}`)).toBeTruthy();
    expect(screen.queryByTestId(`pending-revoke-${B.id}`)).toBeNull();
    expect(screen.queryByTestId(`pending-revoke-${C.id}`)).toBeNull();
  });

  it("LOTED_WEB_EMPTY vacío y error con reintento; el error no impide crear", async () => {
    let broken = true;
    route({ [LIST]: () => (broken ? fail(httpError(500, "internal", "fallo"))() : { items: [] }) });
    render(<PendingAccountsPanel />);
    expect(await screen.findByTestId("resource-error-las-cuentas-pendientes")).toBeTruthy();
    expect(screen.getByTestId("pending-create")).toBeTruthy();
    broken = false;
    fireEvent.click(screen.getByRole("button", { name: /Reintentar/ }));
    expect(await screen.findByTestId("pending-empty")).toBeTruthy();
    expect(screen.queryByTestId("resource-error-las-cuentas-pendientes")).toBeNull();
  });

  it("LOTED_WEB_CREATE enseña el enlace una vez, con el token en el fragmento, y al ocultarlo desaparece", async () => {
    const N = account(9);
    route({ [LIST]: () => ({ items: [A] }), [CREATE]: () => ({ account: N, token: TOKEN }) });
    render(<PendingAccountsPanel />);
    await screen.findByTestId("pending-table");
    fill();
    fireEvent.click(screen.getByTestId("pending-create"));
    const field = (await screen.findByTestId("activation-link")) as HTMLInputElement;
    expect(calls("POST")).toEqual([
      ["POST", "/admin/pending-accounts", { email: "nueva@example.test", displayName: "Persona 9" }],
    ]);
    expect(field.value).toBe(activationLink(TOKEN));
    expect(new URL(field.value).hash).toBe(`#/activate/${TOKEN}`);
    expect(new URL(field.value).pathname + new URL(field.value).search).not.toContain(TOKEN);
    expect(screen.getByTestId(`pending-row-${N.id}`)).toBeTruthy();
    expect((screen.getByTestId("pending-email") as HTMLInputElement).value).toBe("");
    fireEvent.click(screen.getByTestId("activation-link-close"));
    expect(document.body.innerHTML).not.toContain(TOKEN);
    expect(document.activeElement?.textContent).toBe("Pendientes de activar");
  });

  it("LOTED_WEB_VALIDATION no envía datos malos y lleva el foco al campo", async () => {
    route({ [LIST]: () => ({ items: [] }) });
    render(<PendingAccountsPanel />);
    await screen.findByTestId("pending-empty");
    fireEvent.click(screen.getByTestId("pending-create"));
    expect(document.activeElement).toBe(screen.getByTestId("pending-email"));
    change("pending-email", "a@example.test");
    fireEvent.click(screen.getByTestId("pending-create"));
    expect(document.activeElement).toBe(screen.getByTestId("pending-name"));
    expect(calls("POST")).toEqual([]);
  });

  it("LOTED_WEB_BUSY mientras se crea, el botón conserva el foco y un segundo clic no repite la orden", async () => {
    const g = gate<unknown>();
    route({ [LIST]: () => ({ items: [] }), [CREATE]: () => g.promise });
    render(<PendingAccountsPanel />);
    await screen.findByTestId("pending-empty");
    fill();
    const button = screen.getByTestId("pending-create") as HTMLButtonElement;
    button.focus();
    fireEvent.click(button);
    fireEvent.click(button);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(button.disabled).toBe(false);
    await act(async () => g.release({ account: account(9), token: TOKEN }));
    expect(calls("POST")).toHaveLength(1);
    expect(document.activeElement).toBe(button);
  });

  it("LOTED_WEB_ERROR un rechazo se explica, conserva lo escrito y relee la lista", async () => {
    let items = [A];
    route({
      [LIST]: () => ({ items }),
      [CREATE]: () => {
        items = [B, A];
        throw httpError(409, "account_pending", "Ya hay una cuenta pendiente con ese email");
      },
    });
    render(<PendingAccountsPanel />);
    await screen.findByTestId("pending-table");
    fill();
    fireEvent.click(screen.getByTestId("pending-create"));
    expect((await screen.findByTestId("pending-error")).textContent).toMatch(/Ya hay una cuenta pendiente/);
    expect((screen.getByTestId("pending-email") as HTMLInputElement).value).toBe("nueva@example.test");
    expect(await screen.findByTestId(`pending-row-${B.id}`)).toBeTruthy();
  });

  it("LOTED_WEB_REGENERATE confirma si el anterior aún vale, y enseña el nuevo", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    route({
      [LIST]: () => ({ items: [A, B] }),
      [`POST ${linkOf(A)}`]: () => ({ account: A, token: TOKEN }),
      [`POST ${linkOf(B)}`]: () => ({ account: { ...B, linkState: "active" }, token: TOKEN }),
    });
    render(<PendingAccountsPanel />);
    fireEvent.click(await screen.findByTestId(`pending-regenerate-${A.id}`));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(calls("POST")).toEqual([]);
    // Caducado: no hay nada que perder, no se pregunta.
    fireEvent.click(screen.getByTestId(`pending-regenerate-${B.id}`));
    expect(await screen.findByTestId("activation-link")).toBeTruthy();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId(`pending-revoke-${B.id}`)).toBeTruthy();
  });

  it("LOTED_WEB_REVOKE pide confirmación, quita el enlace de la vista y deja el foco en la fila", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    route({
      [LIST]: () => ({ items: [A] }),
      [`POST ${linkOf(A)}`]: () => ({ account: A, token: TOKEN }),
      [`DELETE ${linkOf(A)}`]: () => ({ ...A, linkState: "revoked", linkExpiresAt: null }),
    });
    render(<PendingAccountsPanel />);
    fireEvent.click(await screen.findByTestId(`pending-revoke-${A.id}`));
    expect(calls("DELETE")).toEqual([]);
    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByTestId(`pending-regenerate-${A.id}`));
    await screen.findByTestId("activation-link");
    fireEvent.click(screen.getByTestId(`pending-revoke-${A.id}`));
    await waitFor(() => expect(screen.queryByTestId(`pending-revoke-${A.id}`)).toBeNull());
    expect(screen.queryByTestId("activation-link")).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId(`pending-regenerate-${A.id}`));
  });

  it("LOTED_WEB_COPY copia; si el navegador no deja, lo selecciona y dice cómo", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    route({ [LIST]: () => ({ items: [A] }), [CREATE]: () => ({ account: account(9), token: TOKEN }) });
    render(<PendingAccountsPanel />);
    await screen.findByTestId("pending-table");
    fill();
    fireEvent.click(screen.getByTestId("pending-create"));
    fireEvent.click(await screen.findByTestId("activation-link-copy"));
    await waitFor(() => expect(screen.getByTestId("pending-notice").textContent).toBe("Enlace copiado."));
    expect(writeText).toHaveBeenCalledWith(activationLink(TOKEN));

    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    fireEvent.click(screen.getByTestId("activation-link-copy"));
    await waitFor(() => expect(screen.getByTestId("pending-notice").textContent).toMatch(/cópialo tú/));
    const field = screen.getByTestId("activation-link") as HTMLInputElement;
    expect(document.activeElement).toBe(field);
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, field.value.length]);
  });

  it("LOTED_WEB_MORE recorre las páginas", async () => {
    route({
      [LIST]: (_b, path) => (path!.includes("cursor=c1") ? { items: [B] } : { items: [A], nextCursor: "c1" }),
    });
    render(<PendingAccountsPanel />);
    fireEvent.click(await screen.findByTestId("pending-more"));
    expect(await screen.findByTestId(`pending-row-${B.id}`)).toBeTruthy();
    expect(screen.getByTestId(`pending-row-${A.id}`)).toBeTruthy();
    await waitFor(() => expect(screen.queryByTestId("pending-more")).toBeNull());
  });
});

describe("W-13 · Activar la cuenta", () => {
  const open = () => {
    window.history.replaceState(null, "", `/#/activate/${TOKEN}`);
    render(<ActivateAccountPage />);
  };
  const submit = (password = PASSWORD, repeat = password) => {
    change("activate-password", password);
    change("activate-repeat", repeat);
    fireEvent.click(screen.getByTestId("activate-submit"));
  };

  it("LOTED_WEB_FRAGMENT el token sale de la barra y del historial, y sólo viaja en el cuerpo", async () => {
    const before = window.history.length;
    route({ "POST /auth/activate": () => ({ email: "p1@example.test" }) });
    open();
    expect(window.location.href).not.toContain(TOKEN);
    expect(window.location.hash).toBe("#/activate");
    expect(window.history.length).toBe(before);
    expect(matchPublicRoute(window.location.hash)).toEqual({ kind: "activate" });
    submit();
    const done = await screen.findByTestId("activate-done");
    expect(done.textContent).toContain("p1@example.test");
    expect(apiMock.mock.calls).toEqual([
      ["POST", "/auth/activate", { token: TOKEN, password: PASSWORD }, { anonymous: true }],
    ]);
    expect(document.activeElement?.textContent).toBe("Cuenta activada");
    expect(window.sessionStorage.length).toBe(0);
  });

  it("LOTED_WEB_STALE_SESSION con una sesión caducada en este navegador, el enlace vivo activa igual", async () => {
    const real = await vi.importActual<typeof import("../src/api.js")>("../src/api.js");
    // Como la API: un token que no vale da 401 en cualquier ruta, también en las públicas.
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const stale = "Authorization" in (init.headers as Record<string, string>);
      return new Response(JSON.stringify(stale ? { message: "Sesión revocada" } : { email: "p1@example.test" }), {
        status: stale ? 401 : 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    real.setToken("token-caducado");
    apiMock.mockImplementation(real.api);
    try {
      open();
      submit();
      expect((await screen.findByTestId("activate-done")).textContent).toContain("p1@example.test");
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      real.setToken(null);
      vi.unstubAllGlobals();
    }
  });

  it("LOTED_WEB_OTHER_SESSION con otra cuenta abierta, lo dice y ofrece cerrarla antes de entrar", async () => {
    route({ "POST /auth/activate": () => ({ email: "p1@example.test" }) });
    window.history.replaceState(null, "", `/#/activate/${TOKEN}`);
    const onLogout = vi.fn();
    const view = render(<ActivateAccountPage session={{ displayName: "Ana", onLogout }} />);
    submit();
    expect((await screen.findByTestId("activate-other-session")).textContent).toMatch(/sigue abierta la sesión de Ana/);
    expect(screen.queryByRole("link", { name: "Ir al inicio de sesión" })).toBeNull();
    fireEvent.click(screen.getByTestId("activate-close-session"));
    expect(onLogout).toHaveBeenCalledTimes(1);
    view.rerender(<ActivateAccountPage session={null} />);
    expect(screen.getByRole("link", { name: "Ir al inicio de sesión" })).toBeTruthy();
    expect(document.activeElement?.textContent).toBe("Cuenta activada");
  });

  it("LOTED_WEB_RELOAD recargar la página no pierde el enlace; uno cortado no reutiliza el anterior", () => {
    open();
    cleanup();
    render(<ActivateAccountPage />);
    expect(screen.getByTestId("activate-page")).toBeTruthy();
    cleanup();
    window.history.replaceState(null, "", "/#/activate/corto");
    expect(captureActivationFromLocation()).toBe("#/activate");
    render(<ActivateAccountPage />);
    expect(screen.getByTestId("activate-no-link")).toBeTruthy();
  });

  it("LOTED_WEB_ACTIVATE_CHECKS contraseña corta o distinta: no se envía y el foco va al campo", () => {
    open();
    submit("corta");
    expect(document.activeElement).toBe(screen.getByTestId("activate-password"));
    submit(PASSWORD, "otra cosa bien larga");
    expect(document.activeElement).toBe(screen.getByTestId("activate-repeat"));
    expect(apiMock).not.toHaveBeenCalled();
  });

  it("LOTED_WEB_ACTIVATE_ERRORS enlace muerto, correo con cuenta y contraseña rechazada, cada uno con su texto", async () => {
    let error = httpError(401, "unauthorized", "no vale");
    route({ "POST /auth/activate": () => fail(error)() });
    open();
    submit();
    expect((await screen.findByTestId("activate-error")).textContent).toMatch(/prueba a entrar\. Si no, pide/);
    error = httpError(409, "email_taken", "ya existe");
    fireEvent.click(screen.getByTestId("activate-submit"));
    await waitFor(() => expect(screen.getByTestId("activate-error").textContent).toMatch(/Ya hay una cuenta/));
    error = httpError(400, "bad_request", "La contraseña es demasiado común");
    fireEvent.click(screen.getByTestId("activate-submit"));
    expect(await screen.findByText(/demasiado común/)).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByTestId("activate-password"));
  });
});

describe("W-13 · Acceso con el registro cerrado", () => {
  const openRegister = () => {
    render(<LoginPage onLogin={() => undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "Crear cuenta" }));
  };

  it("LOTED_WEB_CLOSED explica cómo conseguir una cuenta y no enseña el formulario; se puede volver", async () => {
    route({ "GET /auth/registration": () => ({ open: false }) });
    openRegister();
    expect((await screen.findByTestId("registration-closed")).textContent).toMatch(/Pide a un administrador/);
    expect(screen.queryByLabelText("email")).toBeNull();
    expect(screen.queryByLabelText("nombre")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Ya tengo cuenta" }));
    expect(screen.getByLabelText("email")).toBeTruthy();
    expect(screen.queryByTestId("registration-closed")).toBeNull();
  });

  it("LOTED_WEB_OPEN abierto, o sin poder saberlo, el formulario de siempre", async () => {
    for (const answer of [() => ({ open: true }), fail(new Error("sin red"))]) {
      route({ "GET /auth/registration": answer });
      openRegister();
      await waitFor(() => expect(calls("GET", "/auth/registration").length).toBeGreaterThan(0));
      await act(async () => undefined);
      expect(screen.getByLabelText("nombre")).toBeTruthy();
      expect(screen.queryByTestId("registration-closed")).toBeNull();
      cleanup();
      apiMock.mockReset();
    }
  });

  it("LOTED_WEB_CLOSED_LATE si se cierra con el formulario abierto, el rechazo da la misma explicación", async () => {
    route({
      "GET /auth/registration": () => ({ open: true }),
      "POST /auth/register": fail(httpError(403, "registration_closed", "cerrado")),
    });
    openRegister();
    fireEvent.change(screen.getByLabelText("nombre"), { target: { value: "Ana" } });
    fireEvent.change(screen.getByLabelText("email"), { target: { value: "ana@example.test" } });
    fireEvent.change(screen.getByLabelText("contraseña"), { target: { value: PASSWORD } });
    fireEvent.click(screen.getByRole("button", { name: "Registrarse y entrar" }));
    expect(await screen.findByTestId("registration-closed")).toBeTruthy();
    expect(calls("POST", "/auth/login")).toEqual([]);
  });
});

describe("W-13 · Ajustes → Registro de cuentas", () => {
  const REG = "accounts.registration_open";
  const HOURS = "accounts.activation_link_hours";
  const def = (s: Partial<SystemSetting>): SystemSetting =>
    ({
      min: null,
      max: null,
      options: null,
      default: 0,
      consumer: "api",
      apply: "hot",
      requiresRestart: false,
      description: "",
      envCeiling: null,
      source: "default",
      version: 0,
      updatedAt: null,
      ...s,
    }) as SystemSetting;
  function server(reg: Partial<SystemSetting>) {
    let settings = [
      def({ key: HOURS, type: "integer", min: 1, max: 720, value: 72 }),
      def({ key: REG, type: "boolean", value: true, ...reg }),
    ];
    route({
      "GET /admin/settings": () => ({ settings }),
      "PATCH /admin/settings": (body) => {
        const c = (body as { changes: { key: string; value: never }[] }).changes[0]!;
        settings = settings.map((s) =>
          s.key === c.key ? { ...s, value: c.value, version: s.version + 1, source: "database" } : s,
        );
        return { settings, changed: [], pendingRestart: [] };
      },
    });
  }
  const save = (key: string) => fireEvent.click(screen.getByTestId(`opset-${key}-save`));

  it("LOTED_WEB_SETTING parte de abierto y 72 h; cerrar y cambiar las horas se guarda con su versión", async () => {
    server({});
    render(<SettingsPage me={ME} />);
    await screen.findByTestId("accounts-setting");
    expect((screen.getByTestId(`opset-${REG}-input`) as HTMLSelectElement).value).toBe("true");
    expect(screen.queryByTestId("registration-unreadable")).toBeNull();
    expect(screen.queryByTestId(`setting-input-${REG}`)).toBeNull();
    change(`opset-${REG}-input`, "false");
    save(REG);
    await waitFor(() => expect(screen.getByTestId(`opset-${REG}-notice`).textContent).toMatch(/Registro cerrado/));
    change(`opset-${HOURS}-input`, "24");
    save(HOURS);
    await waitFor(() => expect(screen.getByTestId(`opset-${HOURS}-notice`).textContent).toMatch(/24 h/));
    expect(calls("PATCH").map((c) => c[2])).toEqual([
      { changes: [{ key: REG, value: false, expectedVersion: 0 }] },
      { changes: [{ key: HOURS, value: 24, expectedVersion: 0 }] },
    ]);
  });

  it("LOTED_WEB_UNREADABLE un valor ilegible se enseña como cerrado, y se puede guardar tal cual o abrir", async () => {
    server({ version: 4 });
    render(<SettingsPage me={ME} />);
    expect((await screen.findByTestId("registration-unreadable")).textContent).toMatch(/el registro está cerrado/);
    expect((screen.getByTestId(`opset-${REG}-input`) as HTMLSelectElement).value).toBe("false");
    // El servidor informa de `true` (el defecto): guardar «abierto» tiene que mandar la orden igualmente.
    change(`opset-${REG}-input`, "true");
    save(REG);
    await waitFor(() => expect(screen.queryByTestId("registration-unreadable")).toBeNull());
    expect(calls("PATCH")[0]![2]).toEqual({ changes: [{ key: REG, value: true, expectedVersion: 4 }] });
  });
});
