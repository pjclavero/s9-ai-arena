// @vitest-environment jsdom
/** v2x:H · «Ensayo»: variantes, comparar números y montar un vehículo. La API es simulada; las reglas son las reales. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

vi.mock("../src/api.js", () => ({ api: vi.fn(), ApiRequestError: class extends Error {} }));

import { api } from "../src/api.js";
import { matchStaticPanelRoute } from "../src/App.js";
import { TrialPage } from "../src/pages/trial/TrialPage.js";
import { differences, fieldsOf, withField } from "../src/pages/trial/catalog-fields.js";
import * as model from "../src/pages/trial/vehicle-model.js";
import { resolveRulesRequest } from "../../../packages/game-rules/battle-rules.js";
import type { VehicleCatalog } from "../../../packages/vehicle-systems/catalog.js";
import {
  EXAMPLE_CATALOG,
  EXAMPLE_TOTALS,
  VEHICLE_HOLD,
  VEHICLE_RACK,
} from "../../../packages/vehicle-systems/examples/vehicles.js";
import { validateCatalog } from "../../../packages/vehicle-systems/validate-catalog.js";

const apiMock = api as unknown as ReturnType<typeof vi.fn>;
const ME = { id: "u1", displayName: "Ana", email: "a@a.es", roles: ["user"], twoFactorEnabled: false };
const ID = "aaaaaaaa-0000-4000-8000-000000000001";
const TANK = "components storage.trial_tank@1";
const variant = (version: number, content: VehicleCatalog = EXAMPLE_CATALOG) => ({
  id: ID,
  name: "Mía",
  createdAt: "2027-01-02T10:00:00.000Z",
  version,
  latestVersion: version,
  content,
});

let routes: Record<string, unknown>;
beforeEach(() => {
  routes = {
    "GET /trial/catalogs": { items: [variant(1)] },
    [`GET /trial/catalogs/${ID}`]: variant(1),
    "GET /trial/base-catalog": EXAMPLE_CATALOG,
    "GET /bots?limit=100&ownerId=u1": {
      items: [
        { id: "b1", name: "Zorro", ownerId: "u1" },
        { id: "b2", name: "Ajeno", ownerId: "u2" },
      ],
    },
    "GET /bots/b1/vehicles": { items: [] },
  };
  apiMock.mockImplementation((m: string, p: string) => {
    const r = routes[`${m} ${p}`];
    if (r instanceof Error) return Promise.reject(r);
    return r === undefined ? Promise.reject(new Error(`sin ${m} ${p}`)) : Promise.resolve(r);
  });
});
afterEach(() => {
  cleanup();
  apiMock.mockReset();
  window.location.hash = "";
});
const show = (route = `#/trial/${ID}`) => render(<TrialPage me={ME as never} route={route} />);
const sent = () => apiMock.mock.calls.filter((c) => c[0] === "POST");
const pick = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });
const items = (testId: string) =>
  within(screen.getByTestId(testId))
    .getAllByRole("listitem")
    .map((x) => x.textContent);

describe("[WEB_ENS_VARIANTE] variantes", () => {
  it("se crea una con sólo el nombre y se abre", async () => {
    routes["POST /trial/catalogs"] = variant(1);
    show("#/trial");
    expect((await screen.findByRole("link", { name: "Mía" })).getAttribute("href")).toBe(`#/trial/${ID}`);
    pick(screen.getByLabelText("Nombre"), "Otra");
    fireEvent.click(screen.getByRole("button", { name: "Crear" }));
    await waitFor(() => expect(window.location.hash).toBe(`#/trial/${ID}`));
    expect(sent()).toEqual([["POST", "/trial/catalogs", { name: "Otra" }]]);
  });

  it("cambiar un número enseña antes y ahora, y guarda otra versión diciendo de cuál parte", async () => {
    show();
    pick(await screen.findByLabelText("Pieza o recurso"), TANK);
    const save = screen.getByRole("button", { name: "Guardar como versión 2" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    pick(screen.getByLabelText("Capacidad (L)"), "90");
    const row = within(screen.getByTestId("trial-differences")).getAllByRole("row")[1];
    expect([...row.children].map((c) => c.textContent)).toEqual(["Depósito de ensayo", "Capacidad", "120 L", "90 L"]);

    const next = withField(EXAMPLE_CATALOG, "components", "storage.trial_tank@1", capacity(), 90);
    routes["POST /trial/catalogs/" + ID + "/versions"] = variant(2, next);
    routes[`GET /trial/catalogs/${ID}?version=2`] = variant(2, next);
    fireEvent.click(save);
    await screen.findByText("Guardada la versión 2.");
    const [, , body] = sent()[0];
    expect(body.basedOn).toBe(1);
    expect(body.content).toEqual(next);
  });

  it("si otra pestaña ya guardó, lo dice y no pierde lo escrito", async () => {
    routes[`POST /trial/catalogs/${ID}/versions`] = new Error("La variante va por la versión 2");
    show();
    pick(await screen.findByLabelText("Pieza o recurso"), TANK);
    pick(screen.getByLabelText("Capacidad (L)"), "90");
    fireEvent.click(screen.getByRole("button", { name: "Guardar como versión 2" }));
    expect((await screen.findByTestId("trial-save-error")).textContent).toContain("va por la versión 2");
    expect((screen.getByLabelText("Capacidad (L)") as HTMLInputElement).value).toBe("90");
  });

  it("compara con los números de ejemplo", async () => {
    routes[`GET /trial/catalogs/${ID}`] = variant(
      1,
      withField(EXAMPLE_CATALOG, "components", "storage.trial_tank@1", capacity(), 90),
    );
    show();
    pick(await screen.findByLabelText("Mía, versión 1, con"), "base");
    const table = await within(screen.getByTestId("trial-compare")).findByTestId("trial-differences");
    expect(table.textContent).toContain("Capacidad120 L90 L");
  });
});

const capacity = () => {
  const tank = EXAMPLE_CATALOG.components.find((c) => c.id === "storage.trial_tank")!;
  return fieldsOf(tank).find((f) => f.path === "container.capacityMl")!;
};

describe("[WEB_ENS_NUMEROS] los números van y vuelven", () => {
  it("escribir lo que ya se ve deja un catálogo válido y sin cambios que se noten", () => {
    for (const group of ["chassis", "components", "resources", "containers", "terrains"] as const) {
      for (const d of EXAMPLE_CATALOG[group]) {
        for (const f of fieldsOf(d)) {
          const same = withField(EXAMPLE_CATALOG, group, `${d.id}@${d.version}`, f, f.value);
          const again = fieldsOf(same[group].find((x) => x.id === d.id && x.version === d.version)!);
          expect(again.find((x) => x.path === f.path)!.value, `${d.id} ${f.path}`).toBe(f.value);
          expect(validateCatalog(same), `${d.id} ${f.path}`).toEqual([]);
          expect(same, `${d.id} ${f.path}`).toEqual(EXAMPLE_CATALOG);
          const away = withField(EXAMPLE_CATALOG, group, `${d.id}@${d.version}`, f, f.value + 1);
          const back = withField(away, group, `${d.id}@${d.version}`, f, f.value, EXAMPLE_CATALOG);
          expect(back, `${d.id} ${f.path}, ida y vuelta`).toEqual(EXAMPLE_CATALOG);
        }
      }
    }
  });

  it("el orden de las claves, que cambia al guardar, no es una diferencia: queda sólo lo cambiado", () => {
    const flip = (v: unknown): any =>
      Array.isArray(v)
        ? v.map(flip)
        : v && typeof v === "object"
          ? Object.fromEntries(
              Object.entries(v)
                .reverse()
                .map(([k, x]) => [k, flip(x)]),
            )
          : v;
    expect(differences(EXAMPLE_CATALOG, flip(EXAMPLE_CATALOG))).toEqual([]);
    const stored = flip(withField(EXAMPLE_CATALOG, "components", "storage.trial_tank@1", capacity(), 90));
    expect(differences(EXAMPLE_CATALOG, stored).map((d) => [d.name, d.label, d.a, d.b])).toEqual([
      ["Depósito de ensayo", "Capacidad", 120, 90],
    ]);
  });

  it("lo que no tiene nombre también se dice, y una ficha de más o de menos", () => {
    const other = structuredClone(EXAMPLE_CATALOG) as VehicleCatalog;
    other.chassis[0].slots[0].maxSize = "XL";
    other.containers.pop();
    expect(differences(EXAMPLE_CATALOG, other).map((d) => [d.name, d.label, d.a, d.b])).toEqual([
      ["Portador de ensayo", "Otros datos", "—", "distintos"],
      ["Bidón de ensayo", "", "está", "no está"],
    ]);
    expect(differences(EXAMPLE_CATALOG, EXAMPLE_CATALOG)).toEqual([]);
  });
});

const partsOf = ({ chassis, modules, carried, stock }: model.VehicleParts): model.VehicleParts =>
  structuredClone({ chassis, modules, carried, stock });

describe("[WEB_ENS_VEHICULO] montar el vehículo", () => {
  it("enseña masa, volumen y coste, y avisa de lo que estorba la carga exterior", () => {
    const hold = model.figuresOf(partsOf(VEHICLE_HOLD), EXAMPLE_CATALOG);
    expect(hold).toMatchObject({ ...EXAMPLE_TOTALS, problems: [], notices: [] });
    expect(hold.volumes.find((v) => v.id === "tank")).toMatchObject({ usedL: 100, maxL: 120 });
    const rack = model.figuresOf(partsOf(VEHICLE_RACK), EXAMPLE_CATALOG);
    expect(rack.problems).toEqual([]);
    expect(rack.notices).toEqual([
      "Con carga por fuera (detrás), Radar básico 2 no ve hacia ese lado hasta que la sueltes",
      "Con carga por fuera (detrás), Cañón de 60 mm gira menos: 270° en total hasta que la sueltes",
    ]);
  });

  it("los huecos y lo que falta se dicen sin nombres internos", () => {
    const { slots } = EXAMPLE_CATALOG.chassis[0];
    const labels = slots.map((s) => model.slotLabel(s, slots));
    expect(new Set(labels).size).toBe(slots.length);
    for (const s of slots) expect(labels.join()).not.toContain(`(${s.id})`);
    expect(labels.filter((l) => l.startsWith("Almacén, centro"))).toEqual([
      "Almacén, centro, tamaño mediano",
      "Almacén, centro, tamaño grande",
    ]);
    const twins = [slots[8], { ...slots[8], id: "hold_b" }];
    expect(twins.map((s) => model.slotLabel(s, twins))).toEqual([
      "Almacén, centro, tamaño grande, n.º 1",
      "Almacén, centro, tamaño grande, n.º 2",
    ]);
    const empty = model.figuresOf(model.emptyVehicle("chassis.trial_hauler@1"), EXAMPLE_CATALOG);
    expect(empty.notices).toEqual([
      "No lleva nada que lo mueva: se quedará quieto",
      "No lleva fuente de energía",
      "No lleva ningún sensor: no verá a nadie",
    ]);
  });

  it("los avisos nombran las piezas, no sus identificadores", () => {
    const over = model.setStock(partsOf(VEHICLE_HOLD), "tank", "fuel.trial_diesel@1", 130_000);
    expect(model.figuresOf(over, EXAMPLE_CATALOG).problems).toEqual(["Depósito de ensayo: no cabe tanto volumen"]);
    const dry = model.setStock(partsOf(VEHICLE_HOLD), "tank", "fuel.trial_diesel@1", 0);
    // El bidón de la bodega no alimenta: sin depósito no anda.
    expect(model.figuresOf(dry, EXAMPLE_CATALOG).notices).toEqual([
      "Orugas de ensayo con consumo: sin combustible en un depósito que lo alimente no funciona",
      "Generador de ensayo con consumo: sin combustible en un depósito que lo alimente no funciona",
    ]);
  });

  it("quitar una pieza se lleva lo que dependía de ella", () => {
    const noHold = model.mountPart(partsOf(VEHICLE_HOLD), EXAMPLE_CATALOG, "hold", "");
    expect(noHold.carried).toEqual([]);
    expect(noHold.stock.map((s) => s.container)).toEqual(["tank", "magazine", "repair_kit"]);
    const noRing = model.mountPart(partsOf(VEHICLE_HOLD), EXAMPLE_CATALOG, "ring", "");
    expect(noRing.modules.some((m) => m.linkedTo !== undefined)).toBe(false);
    expect(model.figuresOf(noRing, EXAMPLE_CATALOG).problems).toEqual([]);
  });

  it("se monta desde cero con los bots propios y se guarda lo elegido, sin inventar el resto", async () => {
    show();
    const bot = await screen.findByLabelText("Bot");
    expect(within(bot).queryByText("Ajeno")).toBeNull();
    pick(bot, "b1");
    pick(await screen.findByLabelText("Movimiento, centro"), "movement.trial_tracks_fuel@1");
    expect(items("vehicle-notices")).toContain(
      "Orugas de ensayo con consumo: sin combustible en un depósito que lo alimente no funciona",
    );
    pick(screen.getByLabelText("Almacén, izquierda"), "storage.trial_tank@1");
    const fuel = screen.getByLabelText("Depósito de ensayo: Combustible de ensayo (L)");
    pick(fuel, "121");
    const save = screen.getByRole("button", { name: "Guardar el vehículo" }) as HTMLButtonElement;
    expect(items("vehicle-problems")).toContain("Depósito de ensayo: no cabe tanto volumen");
    expect(save.disabled).toBe(true);
    pick(fuel, "100");
    pick(screen.getByLabelText("Energía, centro"), "power.trial_generator@1");
    expect(save.disabled).toBe(false);

    routes["POST /bots/b1/vehicles"] = { id: "x", revision: 1 };
    fireEvent.click(save);
    await screen.findByText("Guardado el vehículo 1.");
    expect(sent()[0][2]).toEqual({
      catalogId: ID,
      catalogVersion: 1,
      chassis: "chassis.trial_hauler@1",
      modules: [
        { instanceId: "drive", slot: "drive", moduleId: "movement.trial_tracks_fuel@1" },
        { instanceId: "tank", slot: "tank", moduleId: "storage.trial_tank@1" },
        { instanceId: "power", slot: "power", moduleId: "power.trial_generator@1" },
      ],
      carried: [],
      stock: [{ container: "tank", resourceRef: "fuel.trial_diesel@1", units: 100_000 }],
    });
  });

  it.each(["fuel.trial_diesel", "shells.trial_ap", "parts.trial_universal", "can.trial_jerry"])(
    "partir de un vehículo con %s, que esta variante tiene en otra versión: lo dice y no se rompe",
    async (id) => {
      const other = structuredClone(EXAMPLE_CATALOG) as VehicleCatalog;
      [...other.resources, ...other.containers].find((d) => d.id === id)!.version = 2;
      expect(validateCatalog(other)).toEqual([]);
      routes[`GET /trial/catalogs/${ID}`] = variant(1, other);
      const saved = { id: "v1", revision: 1, catalogId: "otra", catalogVersion: 1, totals: EXAMPLE_TOTALS };
      routes["GET /bots/b1/vehicles"] = { items: [{ ...saved, config: VEHICLE_HOLD }] };
      show();
      pick(await screen.findByLabelText("Bot"), "b1");
      fireEvent.click(await screen.findByRole("button", { name: "Partir del vehículo 1" }));
      expect(items("vehicle-problems").join()).toContain(`${id}@1`);
      const save = screen.getByRole("button", { name: "Guardar el vehículo" }) as HTMLButtonElement;
      expect(save.disabled).toBe(true);
      if (id !== "fuel.trial_diesel") return;
      // Y se arregla escribiendo la cantidad del recurso que sí existe.
      for (const tank of screen.getAllByLabelText(/Combustible de ensayo \(L\)/)) pick(tank, "10");
      expect(screen.queryByTestId("vehicle-problems")).toBeNull();
      expect(save.disabled).toBe(false);
    },
  );

  it("un bidón se añade a la bodega, pesa, ocupa y se puede quitar", async () => {
    show();
    pick(await screen.findByLabelText("Bot"), "b1");
    pick(await screen.findByLabelText("Almacén, centro, tamaño grande"), "storage.trial_hold@1");
    fireEvent.click(screen.getByRole("button", { name: "Añadir Bidón de ensayo en Bodega de ensayo" }));
    pick(screen.getByLabelText("Bidón de ensayo: Combustible de ensayo (L)"), "50");
    expect(items("vehicle-figures")).toContain("Volumen, Bodega de ensayo: 60 de 300 L");
    expect(items("vehicle-figures")).toContain("Volumen, Bidón de ensayo: 50 de 50 L");
    fireEvent.click(screen.getByRole("button", { name: "Quitar Bidón de ensayo" }));
    expect(items("vehicle-figures")).toContain("Volumen, Bodega de ensayo: 0 de 300 L");
  });
});

describe("[WEB_ENS_JUGAR] lanzar la práctica", () => {
  const vehicle = (revision: number, catalogVersion = 1) => ({
    id: `v${revision}`,
    revision,
    catalogId: ID,
    catalogVersion,
    config: VEHICLE_HOLD,
    totals: EXAMPLE_TOTALS,
  });
  beforeEach(() => {
    const bot = (id: string, name: string, latestPublishedVersion: number | null = 3) => ({
      id,
      name,
      ownerId: "u1",
      latestPublishedVersion,
    });
    routes["GET /bots?limit=100&ownerId=u1"] = {
      items: [bot("b1", "Zorro"), bot("b2", "Lince"), bot("b3", "Nuevo", null)],
    };
    routes["GET /bots/b1/vehicles"] = { items: [vehicle(2), vehicle(1)] };
    routes["GET /bots/b2/vehicles"] = { items: [vehicle(4, 9), vehicle(3)] };
    routes["GET /maps?limit=100"] = {
      items: [
        { mapId: "m0", version: 1, state: "published", modeCompatibility: { deathmatch: { ok: false } } },
        { mapId: "m1", version: 2, state: "published", modeCompatibility: { deathmatch: { ok: true } } },
      ],
    };
    routes["GET /rulesets"] = { items: [{ id: "dm", mode: "deathmatch" }] };
  });

  it("manda la versión publicada y el vehículo de cada bot, sin reaparición, y abre la batalla", async () => {
    routes["POST /battles"] = { id: "x1" };
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Lanzar la batalla" }));
    await waitFor(() => expect(window.location.hash).toBe("#/battles/x1"));
    expect(sent()[0][2]).toEqual({
      mode: "deathmatch",
      rulesetId: "dm",
      rules: { preset: "duel", teamSize: 1 },
      mapId: "m1",
      mapVersion: 2,
      participants: [
        { botId: "b1", version: 3, team: "red" },
        { botId: "b2", version: 3, team: "blue" },
      ],
      trial: {
        vehicles: [
          { botId: "b1", revision: 2 },
          { botId: "b2", revision: 3 },
        ],
      },
    });
  });

  it("con límites manda el mismo duelo personalizado, y el suelo elegido; un límite imposible no se envía", async () => {
    routes["POST /battles"] = { id: "x1" };
    show();
    pick(await screen.findByLabelText("Suelo"), "terrain.trial_mud@1");
    pick(screen.getByLabelText("Masa máxima por bot (kg)"), "499");
    const launch = screen.getByRole("button", { name: "Lanzar la batalla" });
    fireEvent.click(launch);
    expect((await screen.findByTestId("trial-practice-error")).textContent).toContain("la masa va de 500 a 10000");
    expect(sent()).toEqual([]);
    pick(screen.getByLabelText("Masa máxima por bot (kg)"), "3370");
    fireEvent.click(launch);
    await waitFor(() => expect(sent()).toHaveLength(1));
    const { rules, trial } = sent()[0][2];
    expect(trial.terrain).toBe("terrain.trial_mud@1");
    expect(rules).toMatchObject({ preset: "custom", teamSize: 1, params: { botMassKg: 3370, botCredits: null } });
    const [custom, duel] = [rules, { preset: "duel", teamSize: 1 }].map(resolveRulesRequest);
    expect(custom).toMatchObject({ ok: true, params: { ...(duel as any).params, botMassKg: 3370 } });
  });

  it("una variante guardada antes de que hubiera terrenos se ve, se compara y se juega en suelo normal", async () => {
    const old = structuredClone(EXAMPLE_CATALOG) as VehicleCatalog;
    delete old.terrains;
    routes[`GET /trial/catalogs/${ID}`] = variant(1, old);
    show();
    await screen.findByLabelText("Mapa");
    expect(screen.queryByLabelText("Suelo")).toBeNull();
    expect(screen.queryByRole("group", { name: "Terrenos" })).toBeNull();
    expect(differences(old, EXAMPLE_CATALOG).map((d) => [d.name, d.a, d.b])).toEqual([
      [EXAMPLE_CATALOG.terrains![0].name, "no está", "está"],
    ]);
  });

  it("el mismo bot dos veces no se puede, y con un solo vehículo de esta versión dice qué falta", async () => {
    show();
    pick(await screen.findByLabelText("Bot 2"), "b1");
    expect((screen.getByRole("button", { name: "Lanzar la batalla" }) as HTMLButtonElement).disabled).toBe(true);
    routes["GET /bots/b2/vehicles"] = { items: [vehicle(4, 9)] };
    fireEvent.click(screen.getByRole("button", { name: "Actualizar la lista" }));
    expect(await screen.findByText(/Necesitas dos bots publicados/)).toBeTruthy();
  });
});

it("[WEB_ENS_RUTA] la ruta es la de la página, y nada parecido", () => {
  expect(matchStaticPanelRoute("#/trial")).toBe("trial");
  expect(matchStaticPanelRoute(`#/trial/${ID}`)).toBe("trial");
  expect(matchStaticPanelRoute("#/trials")).toBeNull();
});
