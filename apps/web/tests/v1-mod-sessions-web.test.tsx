// @vitest-environment jsdom
/**
 * V1 MOD-WEB + sesiones · pantallas (API simulada; el comportamiento real del servidor está en
 * apps/api/src/v1-mod-sessions.test.ts). Cada caso WEB_* lleva su mutante en scripts/mod-sessions-mutants.py.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("../src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/api.js")>()),
  api: vi.fn(),
}));

import { api } from "../src/api.js";
import { SessionsSection } from "../src/pages/SessionsSection.js";
import { UsersPage, type AdminUser } from "../src/pages/admin/UsersPage.js";
import { ModerationPage } from "../src/pages/admin/ModerationPage.js";
import { ContentPage } from "../src/pages/admin/ContentPage.js";
import { LoginPage } from "../src/pages/LoginPage.js";
import { ApiRequestError, TOTP_REUSED_MESSAGE } from "../src/errors.js";

const apiMock = api as unknown as ReturnType<typeof vi.fn>;
const ME = { id: "me-id", displayName: "Ana", email: "ana@x.es", roles: ["admin"], twoFactorEnabled: false };

function route(handlers: Record<string, (body?: unknown, opts?: unknown) => unknown>) {
  apiMock.mockImplementation(async (method: string, path: string, body?: unknown, opts?: unknown) => {
    const key = `${method} ${path.split("?")[0]}`;
    const h = handlers[key];
    if (!h) throw new Error(`sin simular: ${key}`);
    return h(body, opts);
  });
}
const calls = (method: string, prefix: string) =>
  apiMock.mock.calls.filter((c) => c[0] === method && String(c[1]).startsWith(prefix));

async function confirmWith(phrase: string, password: string) {
  await screen.findByTestId("confirm-destructive");
  fireEvent.change(screen.getByTestId("confirm-phrase-input"), { target: { value: phrase } });
  fireEvent.change(screen.getByTestId("confirm-password-input"), { target: { value: password } });
  fireEvent.click(screen.getByTestId("confirm-submit"));
}

beforeEach(() => {
  apiMock.mockReset();
});
afterEach(() => cleanup());

const S_CUR = {
  id: "s-cur",
  createdAt: "2026-11-29T10:00:00.000Z",
  lastSeenAt: "2026-11-29T11:00:00.000Z",
  userAgent: "Firefox · Linux",
  ip: "203.0.113.*",
  current: true,
};
const S_OTHER = { ...S_CUR, id: "s-otra", userAgent: "Chrome · Android", ip: "2001:db8:1:*", current: false };

describe("Mi cuenta · sesiones", () => {
  it("WEB_SESIONES_REDACTADAS: muestra agente e IP tal cual (redactados) y no ofrece cerrar la actual", async () => {
    route({ "GET /auth/sessions": () => [S_CUR, S_OTHER] });
    render(<SessionsSection />);
    await screen.findByTestId("sessions-table");
    expect(screen.getByTestId("session-agent-s-cur").textContent).toContain("Firefox · Linux");
    expect(screen.getByTestId("session-agent-s-cur").textContent).toContain("esta sesión");
    expect(screen.getByTestId("session-ip-s-otra").textContent).toBe("2001:db8:1:*");
    expect(screen.queryByTestId("session-revoke-s-cur")).toBeNull();
    expect(screen.getByTestId("session-revoke-s-otra")).toBeTruthy();
  });

  it("WEB_SESIONES_REVOCAR: cerrar una llama a DELETE con su id; «todas las demás» a revoke-others", async () => {
    let list = [S_CUR, S_OTHER];
    route({
      "GET /auth/sessions": () => list,
      "DELETE /auth/sessions/s-otra": () => {
        list = [S_CUR];
        return undefined;
      },
      "POST /auth/sessions/revoke-others": () => ({ revoked: 0 }),
    });
    render(<SessionsSection />);
    fireEvent.click(await screen.findByTestId("session-revoke-s-otra"));
    await waitFor(() => expect(calls("DELETE", "/auth/sessions/")).toHaveLength(1));
    expect(calls("DELETE", "/auth/sessions/")[0][1]).toBe("/auth/sessions/s-otra");
    await screen.findByTestId("sessions-notice");
    list = [S_CUR, S_OTHER];
    cleanup();
    render(<SessionsSection />);
    fireEvent.click(await screen.findByTestId("sessions-revoke-others"));
    await waitFor(() => expect(calls("POST", "/auth/sessions/revoke-others")).toHaveLength(1));
  });
});

describe("Usuarios · cerrar sesiones de una cuenta", () => {
  const U: AdminUser = {
    id: "11111111-1111-4111-8111-111111111111",
    email: "bea@x.es",
    displayName: "Bea",
    roles: ["user"],
    status: "active",
    twoFactorEnabled: false,
    recoveryPending: false,
    createdAt: "2026-11-01T10:00:00.000Z",
    blockedAt: null,
  };
  it("WEB_ADMIN_SESIONES: frase literal + reautenticación, POST con confirmPhrase y { reauth: true }", async () => {
    route({
      "GET /admin/users": () => ({ items: [U] }),
      [`POST /admin/users/${U.id}/sessions/revoke`]: () => ({ userId: U.id, revoked: 3 }),
    });
    render(<UsersPage me={ME} />);
    fireEvent.click(await screen.findByTestId(`sessions-${U.id}`));
    expect((await screen.findByTestId("confirm-phrase")).textContent).toBe(`CERRAR SESIONES ${U.email}`);
    await confirmWith(`CERRAR SESIONES ${U.email}`, "mi-contraseña");
    await waitFor(() => expect(calls("POST", `/admin/users/${U.id}/sessions/revoke`)).toHaveLength(1));
    const [, , body, opts] = calls("POST", `/admin/users/${U.id}/sessions/revoke`)[0];
    expect(body).toMatchObject({ password: "mi-contraseña", confirmPhrase: `CERRAR SESIONES ${U.email}` });
    expect(opts).toMatchObject({ reauth: true });
    expect((await screen.findByTestId("users-notice")).textContent).toContain("3 sesión");
  });
});

describe("Moderación de bots", () => {
  const BOT = { id: "b1", name: "Tanque", visibility: "public" };
  it("WEB_SUSPENDER: motivo, frase del servidor y reautenticación; tras suspender ofrece reactivar", async () => {
    let state = "published";
    route({
      "GET /bots": () => ({ items: [BOT] }),
      "GET /bots/b1/versions": () => [{ botId: "b1", version: 1, state, runtime: "python" }],
      "POST /bots/b1/versions/1/actions/suspend": () => {
        state = "suspended";
        return { botId: "b1", version: 1, state, runtime: "python" };
      },
    });
    render(<ModerationPage me={{ ...ME, roles: ["moderator"] }} />);
    fireEvent.click(await screen.findByTestId("mod-open-b1"));
    fireEvent.click(await screen.findByTestId("mod-suspend-1"));
    expect((await screen.findByTestId("confirm-phrase")).textContent).toBe("SUSPENDER Tanque v1");
    // Sin motivo no se puede confirmar.
    fireEvent.change(screen.getByTestId("confirm-phrase-input"), { target: { value: "SUSPENDER Tanque v1" } });
    fireEvent.change(screen.getByTestId("confirm-password-input"), { target: { value: "pw" } });
    expect((screen.getByTestId("confirm-submit") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByTestId("moderation-reason"), { target: { value: "trampa" } });
    fireEvent.click(screen.getByTestId("confirm-submit"));
    await waitFor(() => expect(calls("POST", "/bots/b1/versions/1/actions/suspend")).toHaveLength(1));
    const [, , body, opts] = calls("POST", "/bots/b1/versions/1/actions/suspend")[0];
    expect(body).toMatchObject({ reason: "trampa", password: "pw", confirmPhrase: "SUSPENDER Tanque v1" });
    expect(opts).toMatchObject({ reauth: true });
    expect(await screen.findByTestId("mod-reinstate-1")).toBeTruthy();
  });
});

describe("Moderación de bots · dueño y búsqueda (V-11)", () => {
  const A = { id: "b1", name: "Tanque", visibility: "public", ownerId: "aaaaaaaa-1111", ownerName: "Ana" };
  const B = { id: "b2", name: "Muro", visibility: "private", ownerId: "bbbbbbbb-2222", ownerName: "Berta" };
  const query = (i: number) => new URLSearchParams(String(calls("GET", "/bots?")[i][1]).split("?")[1]);
  const search = (q: string) => {
    fireEvent.change(screen.getByTestId("moderation-search"), { target: { value: q } });
    fireEvent.submit(screen.getByRole("search"));
  };

  it("WEB_MOD_DUENO: enseña el dueño de cada bot, y la visibilidad y los estados en palabras", async () => {
    route({
      "GET /bots": () => ({ items: [A, B] }),
      "GET /bots/b2/versions": () => [{ botId: "b2", version: 1, state: "frozen", runtime: "python" }],
    });
    render(<ModerationPage me={ME} />);
    const table = await screen.findByTestId("moderation-bots");
    expect(table.textContent).toContain("Ana (aaaaaaaa)");
    expect(table.textContent).toContain("Berta (bbbbbbbb)");
    expect(table.textContent).not.toMatch(/public|private/);
    fireEvent.click(screen.getByTestId("mod-open-b2"));
    const versions = await screen.findByTestId("moderation-versions");
    expect(versions.textContent).toContain("Berta (bbbbbbbb)");
    expect(versions.textContent).toContain("publicada (congelada)");
    expect(versions.textContent).not.toContain("frozen");
  });

  it("WEB_MOD_BUSCAR: la búsqueda va al servidor, «Cargar más» la conserva y sin resultados se dice", async () => {
    let page: unknown = { items: [A, B] };
    route({ "GET /bots": () => page });
    render(<ModerationPage me={ME} />);
    await screen.findByTestId("moderation-bots");
    expect(query(0).get("q")).toBeNull();
    page = { items: [B], nextCursor: "c1" };
    search("berta");
    await waitFor(() => expect(screen.getByTestId("moderation-bots").textContent).not.toContain("Tanque"));
    expect(query(1).get("q")).toBe("berta");
    page = { items: [A] };
    // Lo escrito sin buscar no cambia lo que se está recorriendo.
    fireEvent.change(screen.getByTestId("moderation-search"), { target: { value: "otra" } });
    fireEvent.click(screen.getByRole("button", { name: "Cargar más" }));
    await waitFor(() => expect(screen.getByTestId("moderation-bots").textContent).toContain("Tanque"));
    expect([query(2).get("q"), query(2).get("cursor")]).toEqual(["berta", "c1"]);
    page = { items: [] };
    search("zzz");
    expect((await screen.findByTestId("moderation-empty")).textContent).toContain("«zzz»");
  });

  it("WEB_MOD_BUSCAR_ORDEN: una búsqueda anterior que llega tarde no pisa a la última", async () => {
    let late: (v: unknown) => void = () => {};
    apiMock.mockImplementation(async (_m: string, path: string) => {
      const q = new URLSearchParams(path.split("?")[1]).get("q");
      if (q === "lenta") return new Promise((r) => (late = r));
      return { items: q ? [B] : [A, B] };
    });
    render(<ModerationPage me={ME} />);
    await screen.findByTestId("moderation-bots");
    search("lenta");
    search("muro");
    await waitFor(() => expect(screen.getByTestId("moderation-bots").textContent).not.toContain("Tanque"));
    await act(async () => late({ items: [A] }));
    expect(screen.getByTestId("moderation-bots").textContent).toContain("Muro");
    expect(screen.getByTestId("moderation-bots").textContent).not.toContain("Tanque");
  });
});

describe("Catálogo y mapas", () => {
  it("WEB_RETIRAR_MAPA: retirar una versión publicada con motivo y reautenticación (PUT …/retirement)", async () => {
    route({
      "GET /catalog/versions": () => [{ catalogVersion: "mvp@1", moduleCount: 30, retired: false }],
      "GET /maps": () => ({
        items: [
          { mapId: "arena", version: 2, state: "published" },
          { mapId: "borrador", version: 1, state: "draft" },
        ],
      }),
      "PUT /maps/arena/versions/2/retirement": () => ({ retired: true }),
    });
    render(<ContentPage me={ME} />);
    await screen.findByTestId("content-maps");
    expect(screen.queryByTestId("map-row-borrador-1")).toBeNull(); // sólo se retiran publicadas
    fireEvent.click(screen.getByTestId("map-toggle-arena-2"));
    fireEvent.change(await screen.findByTestId("content-reason"), { target: { value: "injusto" } });
    await confirmWith("RETIRAR MAPA arena v2", "pw");
    await waitFor(() => expect(calls("PUT", "/maps/arena/versions/2/retirement")).toHaveLength(1));
    const [, , body, opts] = calls("PUT", "/maps/arena/versions/2/retirement")[0];
    expect(body).toMatchObject({ retired: true, reason: "injusto", password: "pw" });
    expect(opts).toMatchObject({ reauth: true });
  });

  it("WEB_IMPORTAR_CATALOGO: importar envía los módulos y la reautenticación; JSON inválido no llama a la API", async () => {
    route({
      "GET /catalog/versions": () => [{ catalogVersion: "mvp@1", moduleCount: 30, retired: false }],
      "GET /maps": () => ({ items: [] }),
      "POST /catalog/versions": () => ({ inserted: 1, unchanged: 0 }),
    });
    render(<ContentPage me={ME} />);
    fireEvent.change(await screen.findByTestId("catalog-import-json"), { target: { value: "{no" } });
    fireEvent.change(screen.getByTestId("catalog-import-name"), { target: { value: "temporada-2" } });
    fireEvent.click(screen.getByTestId("catalog-import-submit"));
    expect((await screen.findByTestId("catalog-import-error")).textContent).toContain("JSON");
    expect(calls("POST", "/catalog/versions")).toHaveLength(0);
    fireEvent.change(screen.getByTestId("catalog-import-json"), {
      target: { value: '[{"id":"armor.x","version":1}]' },
    });
    fireEvent.click(screen.getByTestId("catalog-import-submit"));
    await confirmWith("IMPORTAR CATALOGO temporada-2", "pw");
    await waitFor(() => expect(calls("POST", "/catalog/versions")).toHaveLength(1));
    const [, , body, opts] = calls("POST", "/catalog/versions")[0];
    expect(body).toMatchObject({
      catalogVersion: "temporada-2",
      modules: [{ id: "armor.x", version: 1 }],
      password: "pw",
    });
    expect(opts).toMatchObject({ reauth: true });
  });
});

describe("Login · código TOTP ya usado (#351)", () => {
  it("WEB_LOGIN_TOTP_REUSADO: un 401 totp_code_reused muestra TOTP_REUSED_MESSAGE, no un error genérico", async () => {
    apiMock.mockImplementation(async (_m: string, path: string, body?: { totp?: string }) => {
      if (path === "/auth/login") {
        if (!body?.totp)
          throw new ApiRequestError(401, {
            error: "unauthorized",
            message: "Se requiere un código TOTP válido (2FA activo)",
          });
        throw new ApiRequestError(401, {
          error: "totp_code_reused",
          message:
            "Ese código ya se ha usado: espera al siguiente que muestre tu app (o usa un código de recuperación)",
        });
      }
      throw new Error(`sin simular: ${path}`);
    });
    render(<LoginPage onLogin={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("email"), { target: { value: "yo@test.local" } });
    fireEvent.change(screen.getByLabelText("contraseña"), { target: { value: "mi-contraseña-larga" } });
    fireEvent.click(screen.getByRole("button", { name: "Entrar" }));
    fireEvent.change(await screen.findByLabelText("totp"), { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: "Entrar" }));
    await waitFor(() => expect(screen.getByTestId("login-error").textContent).toBe(TOTP_REUSED_MESSAGE));
  });
});
