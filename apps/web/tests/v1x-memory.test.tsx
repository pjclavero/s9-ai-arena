// @vitest-environment jsdom
/** v1x:F · MB-201 · Pantallas de la memoria de los bots: lista, historial, importar, comparar, torneo y ajustes. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

vi.mock("../src/api.js", () => ({ api: vi.fn(), ApiRequestError: class extends Error {} }));

import { api } from "../src/api.js";
import { MEMORY_LIMITS } from "../../../packages/competition/memory.js";
import { ACCOUNT_MAX_MB, MEMORY_MAX_KB } from "../src/pages/competition/memory-common.js";
import { MemoryPage } from "../src/pages/competition/MemoryPage.js";
import { TournamentMemory } from "../src/pages/competition/TournamentMemory.js";

const apiMock = api as unknown as ReturnType<typeof vi.fn>;
const ME = { id: "u1", displayName: "Ana", email: "a@a.es", roles: ["user"], twoFactorEnabled: false };
const M = "aaaaaaaa-0000-4000-8000-000000000001";
const A = "aaaaaaaa-0000-4000-8000-000000000002";
const space = (over: object) => ({
  id: M,
  scope: "bot_version",
  kind: "practice",
  botId: "b1",
  botName: "Zorro",
  version: 2,
  teamName: null,
  tournamentName: null,
  name: null,
  inPractice: false,
  canManage: true,
  ...over,
});
const snap = (n: number, over: object = {}) => ({
  id: `s${n}`,
  n,
  kind: "battle",
  memorySchema: "v1",
  countedBytes: 2048,
  battleId: "bt1",
  protected: false,
  note: null,
  createdAt: "2027-01-01T10:00:00.000Z",
  ...over,
});
const POLICY = {
  enabled: false,
  start: "previous",
  inherit: true,
  allowImport: true,
  allowExport: true,
  maxBytes: 65536,
  maxWritesPerBattle: 1,
  keepSnapshots: 100,
};

let routes: Record<string, unknown>;
beforeEach(() => {
  routes = {
    "GET /memory/spaces": {
      items: [
        { ...space({}), snapshots: 2, bytes: 4096, lastSavedAt: "2027-01-01T10:00:00.000Z" },
        {
          ...space({ id: A, kind: "branch", name: "M-A", inPractice: true }),
          snapshots: 1,
          bytes: 10,
          lastSavedAt: null,
        },
      ],
      usedBytes: 4106,
      journalBytes: 300,
      maxBytes: 1048576,
      practiceEnabled: true,
    },
    [`GET /memory/spaces/${M}`]: {
      ...space({}),
      canExport: true,
      keepSnapshots: 100,
      snapshotCount: 2,
      snapshots: [snap(2), snap(1)],
    },
    [`GET /memory/spaces/${A}`]: {
      ...space({ id: A, kind: "branch", name: "M-A" }),
      canExport: true,
      keepSnapshots: 100,
      snapshots: [snap(1, { id: "sA", kind: "copy", battleId: null })],
    },
    "GET /memory/journal": { items: [] },
    "GET /memory/settings": { practice: POLICY, accountMaxBytes: 1048576, version: 3 },
  };
  routes["GET /memory/spaces?limit=100"] = routes["GET /memory/spaces"];
  routes[`GET /memory/spaces/${A}?limit=100`] = routes[`GET /memory/spaces/${A}`];
  apiMock.mockImplementation((m: string, p: string) => {
    const r = routes[`${m} ${p}`];
    return r instanceof Error
      ? Promise.reject(r)
      : r === undefined
        ? Promise.reject(new Error(`sin ${m} ${p}`))
        : Promise.resolve(r);
  });
});
afterEach(() => {
  cleanup();
  apiMock.mockReset();
  window.location.hash = "";
});
const show = (route = "#/memory", roles = ["user"]) =>
  render(<MemoryPage me={{ ...ME, roles } as never} route={route} />);
const sent = (method: string) => apiMock.mock.calls.filter((c) => c[0] === method);

describe("lista", () => {
  it("dice de quién es cada memoria, cuánto ocupa y cuál usan las prácticas", async () => {
    show();
    const table = await screen.findByTestId("memory-spaces");
    expect(
      within(table)
        .getAllByRole("link")
        .map((a) => a.getAttribute("href")),
    ).toEqual([`#/memory/${M}`, `#/memory/${A}`]);
    expect(table.textContent).toContain("Rama «M-A» · en uso en tus prácticas");
    expect(screen.getByTestId("memory-usage").textContent).toContain("4 KB de 1 MB");
    expect(table.className).toContain("stack-table"); // en el móvil se apila
  });

  it("el registro explica por qué no se guardó y enseña las líneas del bot como texto", async () => {
    const row = { battleId: "bt1", botId: "b1", botName: "Zorro", version: 2, kind: "practice", team: null };
    routes["GET /memory/journal"] = {
      items: [{ ...row, individual: "account_full", lines: ["<b>hola</b>"], createdAt: "2027-01-01T10:00:00.000Z" }],
    };
    show();
    expect(await screen.findByText(/no te queda espacio/)).toBeTruthy();
    expect(screen.getByText("<b>hola</b>")).toBeTruthy();
  });

  it("la configuración general sólo la ve un administrador, y guarda con la versión que leyó", async () => {
    show();
    await screen.findByTestId("memory-spaces");
    expect(screen.queryByTestId("memory-settings")).toBeNull();
    cleanup();
    routes["PUT /memory/settings"] = {};
    show("#/memory", ["admin"]);
    fireEvent.click(await screen.findByLabelText(/Los bots pueden aprender/));
    fireEvent.click(screen.getByTestId("memory-policy-save"));
    await waitFor(() => expect(sent("PUT")).toHaveLength(1));
    expect(sent("PUT")[0]![2]).toEqual({
      practice: { ...POLICY, enabled: true },
      accountMaxBytes: 1048576,
      version: 3,
    });
  });
});

describe("páginas y espacio", () => {
  it("dice qué cuenta y deja borrar las líneas del registro, con confirmación", async () => {
    const row = { battleId: "bt1", botId: "b1", botName: "Zorro", version: 2, kind: "practice", team: null };
    routes["GET /memory/journal"] = {
      items: [{ ...row, individual: "displaced", lines: ["hola"], createdAt: "2027-01-01T10:00:00.000Z" }],
    };
    routes["DELETE /memory/journal"] = null;
    show();
    expect(await screen.findByText(/300 B de líneas del/)).toBeTruthy();
    expect(screen.getByText(/ya no cabe/)).toBeTruthy();
    fireEvent.click(screen.getByText("Borrar las líneas de mis bots"));
    expect(sent("DELETE")).toEqual([]);
    fireEvent.click(screen.getByText("Sí, borrar"));
    await waitFor(() => expect(sent("DELETE")).toEqual([["DELETE", "/memory/journal"]]));
  });

  it("pide la página siguiente de memorias y de instantáneas", async () => {
    const list = routes["GET /memory/spaces"] as { items: object[] };
    routes["GET /memory/spaces"] = { ...list, items: [list.items[0]], nextCursor: "c1" };
    routes["GET /memory/spaces?cursor=c1"] = { ...list, items: [list.items[1]] };
    show();
    fireEvent.click(await screen.findByText("Ver más memorias"));
    expect(await screen.findByText(/Rama «M-A»/)).toBeTruthy();
    expect(screen.queryByText("Ver más memorias")).toBeNull();
    cleanup();
    const detail = routes[`GET /memory/spaces/${M}`] as object;
    routes[`GET /memory/spaces/${M}`] = { ...detail, snapshots: [snap(2)], nextBefore: 2 };
    routes[`GET /memory/spaces/${M}?before=2`] = { ...detail, snapshots: [snap(1)] };
    show(`#/memory/${M}`);
    fireEvent.click(await screen.findByText("Ver más antiguas"));
    expect(await screen.findByTestId("memory-snapshot-1")).toBeTruthy();
    expect(screen.getByTestId("memory-snapshot-2")).toBeTruthy();
  });

  it("los máximos de los formularios son los del servidor", async () => {
    expect(MEMORY_MAX_KB * 1024).toBe(MEMORY_LIMITS.maxBytes);
    expect(ACCOUNT_MAX_MB * 1048576).toBe(MEMORY_LIMITS.maxAccountBytes);
    show("#/memory", ["admin"]);
    expect((await screen.findByLabelText("Espacio por cuenta (MB)")).getAttribute("max")).toBe(String(ACCOUNT_MAX_MB));
  });
});

describe("importar", () => {
  const choose = async (text: string) => {
    show();
    const file = new File([text], "M.json", { type: "application/json" });
    Object.defineProperty(file, "text", { value: async () => text });
    fireEvent.change(await screen.findByLabelText("Fichero de memoria (.json)"), { target: { files: [file] } });
  };

  it("un fichero que no es una memoria no llega a la API", async () => {
    await choose('{"format":"otra-cosa"}');
    expect((await screen.findByTestId("memory-import-file-error")).textContent).toContain(
      "no es una memoria exportada",
    );
    expect(sent("POST")).toEqual([]);
  });

  it("lo manda entero a una rama nueva y abre la rama", async () => {
    const content = { format: "s9-arena-memory", space: { scope: "bot_version" }, data: { x: 1 } };
    routes["GET /bots?limit=100&ownerId=u1"] = { items: [{ id: "b1", name: "Zorro" }] };
    routes["GET /tournaments?limit=100"] = {
      items: [
        { id: "t1", name: "Copa", state: "open" },
        { id: "t2", name: "Vieja", state: "finished" },
      ],
    };
    routes["GET /bots/b1/versions"] = [{ version: 2 }];
    routes["POST /memory/import"] = { id: A };
    await choose(JSON.stringify(content));
    await screen.findByRole("option", { name: "Zorro" });
    expect(screen.queryByRole("option", { name: /Vieja/ })).toBeNull();
    fireEvent.change(screen.getByLabelText("Para el bot"), { target: { value: "b1" } });
    await screen.findByRole("option", { name: "v2" });
    fireEvent.change(screen.getByLabelText("Versión"), { target: { value: "2" } });
    fireEvent.click(screen.getByTestId("memory-import-send"));
    await waitFor(() => expect(window.location.hash).toBe(`#/memory/${A}`));
    expect(sent("POST")[0]![2]).toEqual({ file: content, botId: "b1", version: 2, name: "M" });
  });
});

describe("una memoria", () => {
  it("borrar pide confirmación, y lo protegido no ofrece borrarse", async () => {
    routes["DELETE /memory/snapshots/s2"] = undefined;
    routes[`GET /memory/spaces/${M}`] = {
      ...(routes[`GET /memory/spaces/${M}`] as object),
      snapshots: [snap(2), snap(1, { protected: true })],
    };
    show(`#/memory/${M}`);
    const two = within(await screen.findByTestId("memory-snapshot-2"));
    expect(within(screen.getByTestId("memory-snapshot-1")).queryByText(/^Borrar/)).toBeNull();
    fireEvent.click(two.getByText("Borrar la n.º 2"));
    expect(sent("DELETE")).toEqual([]);
    fireEvent.click(two.getByText("Sí, borrar"));
    await waitFor(() => expect(sent("DELETE")).toEqual([["DELETE", "/memory/snapshots/s2"]]));
    expect(await screen.findByTestId("memory-error")).toBeTruthy(); // el fallo se ve
  });

  it("pone una nota, y vacía la quita", async () => {
    routes["PATCH /memory/snapshots/s2"] = {};
    show(`#/memory/${M}`);
    const two = within(await screen.findByTestId("memory-snapshot-2"));
    for (const [typed, expected] of [
      ["la buena", "la buena"],
      [" ", null],
    ]) {
      fireEvent.click(two.getByText("Nota"));
      fireEvent.change(two.getByLabelText("Nota para ti"), { target: { value: typed } });
      fireEvent.click(two.getByText("Guardar la nota"));
      await waitFor(() => expect(two.queryByLabelText("Nota para ti")).toBeNull());
      expect(sent("PATCH").at(-1)![2]).toEqual({ note: expected });
    }
  });

  it("sin permiso de exportar no ofrece descargar, copiar ni comparar", async () => {
    routes[`GET /memory/spaces/${M}`] = { ...(routes[`GET /memory/spaces/${M}`] as object), canExport: false };
    show(`#/memory/${M}`);
    await screen.findByText(/no se pueden ver, descargar ni copiar/);
    expect(screen.queryByText("Descargar")).toBeNull();
    expect(screen.queryByText("Probar en una rama")).toBeNull();
    expect(screen.queryByTestId("memory-compare")).toBeNull();
  });

  it("compara con otra memoria y avisa de que las condiciones no eran las mismas", async () => {
    routes["GET /memory/compare?a=s2&b=sA"] = {
      sameSchema: true,
      environmentDifferences: ["mapChecksum"],
      equalKeys: 1,
      differentKeys: 1,
      changes: [{ key: "plan", a: '"A"', b: null }],
    };
    show(`#/memory/${M}`);
    await screen.findByRole("option", { name: /M-A/ });
    fireEvent.change(screen.getByLabelText("Con la memoria"), { target: { value: A } });
    await waitFor(() => expect(screen.getByLabelText("Y su instantánea").querySelector('[value="sA"]')).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Y su instantánea"), { target: { value: "sA" } });
    fireEvent.submit(screen.getByLabelText("Y su instantánea").closest("form")!);
    expect(await screen.findByText(/Cambia el mapa/)).toBeTruthy();
    expect(screen.getByText("no está")).toBeTruthy();
  });
});

describe("ficha del torneo", () => {
  const open = (answer: object) => {
    routes["GET /tournaments/t1/memory-policy"] = answer;
    render(<TournamentMemory tournamentId="t1" />);
    expect(apiMock).not.toHaveBeenCalled(); // no pide nada hasta abrirlo
    const d = screen.getByTestId("tournament-memory") as HTMLDetailsElement;
    d.open = true;
    fireEvent(d, new Event("toggle"));
  };
  it("quien no lo gestiona sólo la lee", async () => {
    open({ policy: POLICY, version: 0, canEdit: false });
    expect(await screen.findByText(/^Apagada/)).toBeTruthy();
    expect(screen.queryByTestId("memory-policy-form")).toBeNull();
  });
  it("quien lo gestiona la cambia", async () => {
    open({ policy: POLICY, version: 0, canEdit: true });
    routes["PUT /tournaments/t1/memory-policy"] = {};
    fireEvent.click(await screen.findByLabelText(/Los bots pueden aprender/));
    fireEvent.change(screen.getByLabelText("Tamaño máximo de cada memoria (KB)"), { target: { value: "128" } });
    fireEvent.click(screen.getByTestId("memory-policy-save"));
    await waitFor(() => expect(sent("PUT")).toHaveLength(1));
    expect(sent("PUT")[0]![2]).toEqual({ policy: { ...POLICY, enabled: true, maxBytes: 131072 }, version: 0 });
    expect(await screen.findByText(/^Guardado/)).toBeTruthy();
  });
});
