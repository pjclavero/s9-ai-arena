// @vitest-environment jsdom
/** Editor de formaciones: ratón, teclado, números, errores a la vista, y lista con copia, importación y exportación. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

vi.mock("../src/api.js", () => ({ api: vi.fn() }));
import { api } from "../src/api.js";
import type { Formation } from "../../../packages/competition/contracts.js";
import { exportFormation, presetSlots } from "../../../packages/competition/formation.js";
import { FormationEditor, type FormationDraft } from "../src/pages/competition/FormationEditor.js";
import { FormationsPage } from "../src/pages/competition/FormationsPage.js";
import mvpArena from "../../../maps/mvp-arena-01.json";

const apiMock = api as unknown as ReturnType<typeof vi.fn>;
const draft = (over: Partial<FormationDraft> = {}): FormationDraft => ({
  name: "Mía",
  shape: "line",
  slots: presetSlots("line", 2),
  map: null,
  ...over,
});
const slot = (n: number) => screen.getByRole("button", { name: new RegExp(`^Puesto ${n}:`) });
const field = (name: string | RegExp) => screen.getByLabelText(name) as HTMLInputElement;

/** Lo que guarda el servidor de mentira. */
let stored: Formation[];

beforeEach(() => {
  stored = [];
  apiMock.mockReset();
  apiMock.mockImplementation(async (method: string, path: string, body?: Partial<Formation>) => {
    if (path === "/teams?limit=100")
      return {
        items: [
          { id: "t1", name: "Los Zorros", isMember: true },
          { id: "t2", name: "Ajeno" },
        ],
      };
    if (path === "/formations" && method === "GET") return { items: structuredClone(stored) };
    if (path === "/formations") {
      const { teamId, ...f } = body as Formation & { teamId: string | null };
      stored.push({ ...f, id: `f${stored.length + 1}`, ownerTeamId: teamId, version: 1 });
      return stored.at(-1);
    }
    const i = stored.findIndex((f) => path === `/formations/${f.id}`);
    if (i >= 0 && method === "DELETE") return void stored.splice(i, 1);
    if (i >= 0 && method === "PUT") {
      if (body!.version !== stored[i].version) throw new Error("Alguien lo cambió");
      return (stored[i] = { ...stored[i], ...body, version: stored[i].version + 1 });
    }
    if (path === "/maps")
      return {
        items: [
          { mapId: "arena", version: 1, name: "Vieja", state: "published" },
          { mapId: "arena", version: 2, name: "Arena", state: "published" },
          { mapId: "borrador", version: 1, name: "Borrador", state: "draft" },
          { mapId: "retirado", version: 1, name: "Retirado", state: "published", retired: true },
        ],
      };
    if (path === "/maps/arena/versions/2/content") return mvpArena;
    throw new Error(`petición inesperada: ${path}`);
  });
});
afterEach(cleanup);

function editor(initial = draft()) {
  const onSave = vi.fn();
  render(<FormationEditor initial={initial} maps={[]} loadArena={vi.fn()} onSave={onSave} onCancel={vi.fn()} />);
  // jsdom no mide: 30 m = 300 px, o sea 10 px por metro.
  const svg = screen.getByRole("group", { name: "Zona de salida" });
  svg.getBoundingClientRect = () => ({ left: 0, top: 0, width: 300, height: 300 }) as DOMRect;
  return { onSave, svg, saved: () => onSave.mock.calls[0][0] as FormationDraft };
}
const save = () => fireEvent.click(screen.getByRole("button", { name: "Guardar formación" }));

describe("editor de formaciones", () => {
  it("se mueve entero con el teclado: flechas, chasis y torreta", () => {
    const e = editor();
    const s = slot(1);
    fireEvent.keyDown(s, { key: "ArrowUp" });
    fireEvent.keyDown(slot(1), { key: "ArrowLeft", shiftKey: true });
    fireEvent.keyDown(slot(1), { key: "E" });
    fireEvent.keyDown(slot(1), { key: "z" });
    expect(slot(1).getAttribute("aria-label")).toBe(
      "Puesto 1: 0.5 m delante, 2.6 m a la izquierda; chasis a 15°, torreta a -15°",
    );
    save();
    expect(e.saved().slots[0]).toMatchObject({ forward: 0.5, right: -2.6 });
    expect(e.saved().slots[0].heading).toBeCloseTo(Math.PI / 12);
    expect(e.saved().shape).toBe("custom");
  });

  it("se arrastra con el puntero, sin salir de la zona, y se gira con los tiradores", () => {
    const e = editor();
    // Puesto 2: 2,5 m a la derecha del centro (150,150).
    fireEvent.pointerDown(slot(2), { clientX: 175, clientY: 150 });
    fireEvent.pointerMove(e.svg, { clientX: 205, clientY: 130 });
    fireEvent.pointerUp(e.svg);
    expect(field("Adelante (m)").value).toBe("2");
    expect(field("Derecha (m)").value).toBe("5.5");
    fireEvent.pointerMove(e.svg, { clientX: 10, clientY: 10 });
    expect(field("Derecha (m)").value).toBe("5.5");

    fireEvent.pointerDown(slot(2), { clientX: 205, clientY: 130 });
    fireEvent.pointerMove(e.svg, { clientX: 2000, clientY: 130 });
    fireEvent.pointerUp(e.svg);
    expect(Math.hypot(Number(field("Adelante (m)").value), Number(field("Derecha (m)").value))).toBeLessThanOrEqual(12);

    fireEvent.pointerDown(slot(1).querySelector("[data-handle=turret]")!, { clientX: 125, clientY: 130 });
    fireEvent.pointerMove(e.svg, { clientX: 225, clientY: 150 });
    fireEvent.pointerUp(e.svg);
    expect(field("Giro de la torreta (°)").value).toBe("90");
    expect(field("Giro del chasis (°)").value).toBe("0");
  });

  it("en el puesto elegido los tiradores se pueden tocar con el dedo, y cada uno gira lo suyo", () => {
    const e = editor();
    const touch = (n: number, k: string) => slot(n).querySelector(`[data-touch=${k}]`);
    // 30 m de dibujo en una pantalla de 320 px: 24 px es el mínimo para un dedo.
    for (const k of ["heading", "turret"])
      expect((2 * Number(touch(1, k)!.getAttribute("r")) * 320) / 30, k).toBeGreaterThanOrEqual(24);
    expect(touch(2, "heading")).toBeNull();
    fireEvent.pointerDown(touch(1, "heading")!, { clientX: 125, clientY: 138 });
    fireEvent.pointerMove(e.svg, { clientX: 225, clientY: 150 });
    fireEvent.pointerUp(e.svg);
    expect(field("Giro del chasis (°)").value).toBe("90");
    expect(field("Giro de la torreta (°)").value).toBe("0");
  });

  it("se puede escribir la posición, y el solape se explica y no deja guardar", () => {
    const e = editor();
    fireEvent.change(field("Derecha (m)"), { target: { value: "1" } });
    const list = screen.getByTestId("formation-problems");
    expect(list.textContent).toContain("Error: Los puestos 1 y 2 están demasiado juntos");
    expect((screen.getByRole("button", { name: "Guardar formación" }) as HTMLButtonElement).disabled).toBe(true);
    save();
    expect(e.onSave).not.toHaveBeenCalled();
  });

  it("comprueba con el tamaño real del chasis elegido", () => {
    const slots = presetSlots("line", 2).map((s) => ({ ...s, right: s.right * 0.9 }));
    editor(draft({ slots }));
    const list = screen.getByTestId("formation-problems");
    expect(list.textContent).toContain("cabe sin problemas");
    for (const n of ["1", "2"]) {
      fireEvent.change(field("Puesto que se edita"), { target: { value: n } });
      fireEvent.change(field("Chasis para comprobar"), { target: { value: "heavy" } });
    }
    expect(list.textContent).toContain("demasiado juntos");
  });

  it("las formas de manual recolocan, y cambiar el número de bots conserva una personalizada", () => {
    const e = editor();
    fireEvent.click(screen.getByRole("button", { name: "Cuña" }));
    fireEvent.change(field("Número de bots"), { target: { value: "4" } });
    fireEvent.keyDown(slot(1), { key: "ArrowUp" });
    fireEvent.change(field("Número de bots"), { target: { value: "3" } });
    save();
    const wedge = presetSlots("wedge", 4);
    expect(e.saved().slots).toEqual([{ ...wedge[0], forward: wedge[0].forward + 0.5 }, wedge[1], wedge[2]]);
  });
});

describe("página de formaciones", () => {
  const names = () =>
    within(screen.getByTestId("formations-list"))
      .getAllByRole("listitem")
      .map((i) => i.querySelector("strong")!.textContent);

  it("crear, editar, duplicar y borrar", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<FormationsPage />);
    await screen.findByTestId("formations-empty");
    fireEvent.change(await screen.findByLabelText("Las nuevas son"), { target: { value: "t1" } });
    fireEvent.click(screen.getByRole("button", { name: "Nueva formación" }));
    fireEvent.change(field("Nombre"), { target: { value: "Ataque" } });
    save();
    fireEvent.click(await screen.findByRole("button", { name: "Duplicar Ataque" }));
    fireEvent.click(await screen.findByRole("button", { name: "Editar Ataque (copia)" }));
    fireEvent.change(field("Nombre"), { target: { value: "Defensa" } });
    save();
    await waitFor(() => expect(names()).toEqual(["Ataque", "Defensa"]));
    expect(screen.getByTestId("formations-list").textContent).toContain("Los Zorros");
    expect(stored.map((f) => [f.ownerTeamId, f.version])).toEqual([
      ["t1", 1],
      ["t1", 2],
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Borrar Ataque" }));
    await waitFor(() => expect(names()).toEqual(["Defensa"]));
    confirm.mockRestore();
  });

  it("si el servidor rechaza el cambio, lo dice y no cierra el editor", async () => {
    stored = [{ ...draft(), id: "f1", ownerTeamId: null, version: 1 }];
    render(<FormationsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Editar Mía" }));
    stored[0].version = 2;
    save();
    expect((await screen.findByRole("alert")).textContent).toContain("Alguien lo cambió");
    expect(field("Nombre").value).toBe("Mía");
  });

  it("importa lo exportado y explica un fichero que no vale", async () => {
    render(<FormationsPage />);
    const input = screen.getByLabelText("Importar");
    const file = (text: string) => ({ target: { files: [new File([text], "f.json")] } });
    fireEvent.change(input, file(JSON.stringify(exportFormation(draft({ name: "De fuera" })))));
    await screen.findByText("De fuera");
    fireEvent.change(input, file("{}"));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("no es una formación"));
  });

  it("sobre un mapa conocido lo dibuja, avisa de lo que choca y guarda de qué mapa es", async () => {
    render(<FormationsPage />);
    fireEvent.click(screen.getByRole("button", { name: "Nueva formación" }));
    fireEvent.change(field("Nombre"), { target: { value: "Arena" } });
    await screen.findByRole("option", { name: "Arena v2" });
    const options = within(field("Mapa") as unknown as HTMLElement).getAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual(["Cualquiera (también mapas secretos)", "Arena v2"]);
    fireEvent.change(field("Mapa"), { target: { value: "arena@2" } });
    await screen.findByTestId("formation-map");
    fireEvent.change(field("Adelante (m)"), { target: { value: "-10" } });
    expect(screen.getByTestId("formation-problems").textContent).toMatch(
      /Aviso: El puesto 1 se sale del mapa \(salida red\)/,
    );
    save();
    expect((await screen.findByTestId("formations-list")).textContent).toContain("mapa arena");
  });
});
