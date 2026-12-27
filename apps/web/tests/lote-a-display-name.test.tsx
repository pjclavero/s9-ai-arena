// @vitest-environment jsdom
/**
 * W-05 · Cuenta → «Nombre visible» en la aplicación entera (sólo se simula la red): el nombre nuevo se guarda y se ve
 * también fuera de Cuenta sin recargar.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { App } from "../src/App.js";
import { SESSION_HINT_KEY, onSessionExpired, setToken } from "../src/api.js";

let patches: unknown[] = [];
let patchStatus = 200;

function jsonRes(status: number, body?: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (n: string) => (n.toLowerCase() === "content-type" ? "application/json" : null) },
    json: async () => body,
  };
}

beforeEach(() => {
  setToken(null);
  onSessionExpired(null);
  patches = [];
  patchStatus = 200;
  window.localStorage.setItem(SESSION_HINT_KEY, "1");
  window.location.hash = "#/account";
  const me = { id: "u1", displayName: "Ana", email: "a@a.es", roles: ["user"], twoFactorEnabled: false };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const path = String(url).replace(/^.*\/api\/v1/, "");
      if (path === "/auth/refresh") return jsonRes(200, { accessToken: "tok" });
      if (path === "/users/me" && method === "PATCH") {
        const body = JSON.parse(String(init?.body)) as { displayName: string };
        patches.push(body);
        return patchStatus === 200
          ? jsonRes(200, { ...me, ...body })
          : jsonRes(patchStatus, { error: "internal", message: "fallo de prueba" });
      }
      if (path === "/users/me") return jsonRes(200, me);
      return jsonRes(200, { items: [] });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.location.hash = "";
});

const rename = async (name: string) => {
  fireEvent.change(await screen.findByTestId("display-name-input"), { target: { value: name } });
  fireEvent.click(screen.getByTestId("display-name-save"));
};

describe("W-05 · cambiar el nombre visible desde Cuenta", () => {
  it("W05_WEB_CAMBIA envía el nombre sin espacios sobrantes, lo confirma y la barra lo enseña al momento", async () => {
    render(<App />);
    await waitFor(() => expect(screen.getByTestId("nav-user").textContent).toContain("Ana"));
    expect(((await screen.findByTestId("display-name-input")) as HTMLInputElement).value).toBe("Ana");
    await rename("  Beatriz  ");
    expect((await screen.findByTestId("display-name-saved")).textContent).toContain("«Beatriz»");
    expect(patches).toEqual([{ displayName: "Beatriz" }]);
    expect(screen.getByTestId("nav-user").textContent).toContain("Beatriz");
    expect(screen.getByTestId("nav-user").textContent).toContain("user"); // el resto de la sesión no cambia
  });

  it("W05_WEB_VACIO un nombre en blanco no se envía: se explica y el foco vuelve al campo", async () => {
    render(<App />);
    await rename("   ");
    const input = screen.getByTestId("display-name-input");
    expect((await screen.findByRole("alert")).textContent).toContain("máximo 48");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(input);
    expect(patches).toEqual([]);
  });

  it("W05_WEB_ERROR si la API falla no se da por cambiado", async () => {
    patchStatus = 500;
    render(<App />);
    await rename("Beatriz");
    expect((await screen.findByRole("alert")).textContent).toContain("fallo de prueba");
    expect(screen.queryByTestId("display-name-saved")).toBeNull();
    expect(screen.getByTestId("nav-user").textContent).toContain("Ana");
  });
});
