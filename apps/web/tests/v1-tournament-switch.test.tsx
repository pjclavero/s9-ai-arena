// @vitest-environment jsdom
/**
 * V-08 y V-13 · al pasar de la ficha de un torneo a la de otro no se arrastra nada del anterior: ni el aviso de lo que
 * se hizo allí ni el permiso de gestión (con él se pedía la simulación de un torneo ajeno: un 403 en la consola).
 * App real (api.ts real) con `fetch` simulado y sesión iniciada.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { setToken, onSessionExpired, SESSION_HINT_KEY } from "../src/api.js";
import { App } from "../src/App.js";

const MINE = "1a1a1a1a-1111-4111-8111-111111111111";
const OTHER = "2b2b2b2b-2222-4222-8222-222222222222";
const ME = { id: "me", displayName: "Ana", email: "ana@test.local", roles: ["organizer"], twoFactorEnabled: false };
const base = { format: "round_robin", mode: "deathmatch", state: "open", entryCount: 2, enrollment: "open" };

let requests: string[];
function jsonRes(status: number, body: unknown) {
  return { ok: status < 300, status, headers: { get: () => "application/json" }, json: async () => body };
}
beforeEach(() => {
  setToken(null);
  onSessionExpired(null);
  window.sessionStorage.clear();
  window.localStorage.setItem(SESSION_HINT_KEY, "1");
  requests = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url).replace(/^.*?\/api\/v1/, "");
      requests.push(`${init?.method ?? "GET"} ${path}`);
      if (path === "/auth/refresh") return jsonRes(200, { accessToken: "token-de-prueba" });
      if (path === "/users/me") return jsonRes(200, ME);
      if (path === "/catalog/versions") return jsonRes(200, []);
      if (path === `/tournaments/${MINE}`)
        return jsonRes(200, { ...base, id: MINE, name: "Copa Mía", viewerCanManage: true });
      if (path === `/tournaments/${OTHER}`)
        return jsonRes(200, { ...base, id: OTHER, name: "Copa Ajena", viewerCanManage: false });
      if (path === `/tournaments/${OTHER}/actions/dry-run`) return jsonRes(403, { error: "forbidden", message: "No" });
      if (path.endsWith("/actions/dry-run")) return jsonRes(200, { run: null });
      return jsonRes(200, { items: [] });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.localStorage.clear();
  setToken(null);
});

const go = (id: string) => {
  window.history.replaceState(null, "", `#/tournaments/${id}`);
  window.dispatchEvent(new HashChangeEvent("hashchange"));
};
async function fromMineToOther() {
  await act(async () => go(OTHER));
  expect(await screen.findByText("Copa Ajena")).toBeTruthy();
}

describe("Ficha del torneo · al cambiar de torneo", () => {
  it("V-08 el aviso «Torneo cancelado» no aparece en la ficha del otro", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    go(MINE);
    render(<App />);
    fireEvent.click(await screen.findByTestId("cancel-tournament"));
    expect(await screen.findByText(/Torneo cancelado/)).toBeTruthy();
    await fromMineToOther();
    expect(screen.queryByText(/Torneo cancelado/)).toBeNull();
  });

  it("V-13 no se pide la simulación de un torneo que no se administra", async () => {
    go(MINE);
    render(<App />);
    expect(await screen.findByTestId("tournament-dry-run")).toBeTruthy();
    // control: en el propio sí. El panel se pinta antes de que su efecto lance la petición: se espera a la petición.
    await vi.waitFor(() => expect(requests).toContain(`GET /tournaments/${MINE}/actions/dry-run`));
    await fromMineToOther();
    // y se deja correr a los efectos de la ficha nueva, para que la ausencia signifique que no se pidió
    await act(async () => void (await new Promise((done) => setTimeout(done, 50))));
    expect(requests).not.toContain(`GET /tournaments/${OTHER}/actions/dry-run`);
    expect(screen.queryByTestId("tournament-dry-run")).toBeNull();
  });
});
