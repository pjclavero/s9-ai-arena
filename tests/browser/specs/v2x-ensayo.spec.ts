/**
 * v2x:H · «Ensayo» con la API real, a 360 px y en escritorio: con el ajuste apagado no existe; encendido, se crea una
 * variante, se cambia un número, se compara, se montan los vehículos de dos bots y se juega una práctica con contenedores de
 * verdad. Enciende un ajuste de la instancia y lo apaga al acabar.
 */
import { writeFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { OUT, login, registerNewUser, shot, watchProblems } from "./helpers.js";
import { BUILD_MS, PublicApi, waitFinished, waitStatsReady, type Creds } from "./review-lib.js";
import { forbiddenLines, mainText, showsError, visit } from "./ux-e-lib.js";

const KEY = "battles.trial_catalog_enabled";
const SIZES = [
  { name: "360", width: 360, height: 800 },
  { name: "escritorio", width: 1366, height: 768 },
] as const;

async function turn(admin: PublicApi, value: boolean) {
  const { settings } = await admin.ok<{ settings: { key: string; version: number }[] }>("GET", "/admin/settings");
  const { version } = settings.find((s) => s.key === KEY)!;
  await admin.ok("PATCH", "/admin/settings", { changes: [{ key: KEY, value, expectedVersion: version }] });
}

const BOTS = ["Ensayista", "Rival"];
/**
 * Va al centro, apunta a lo que ve su radar y dispara siempre. Sólo usa lo que ya lleva la imagen publicada de Python:
 * `turret` mueve la montura del arma. Las órdenes nuevas (`aim`) las prueba el trabajo `trial-match`, sin contenedores.
 */
const PY_DUEL = `import math

from arena_sdk import ArenaBot


class Bot(ArenaBot):
    def on_welcome(self, welcome):
        self.center = {"x": welcome["map"]["widthM"] / 2, "y": welcome["map"]["heightM"] / 2}
        self.weapons = [m["slot"] for m in welcome["vehicle"]["modules"] if m["category"] == "weapon"]

    def on_observation(self, observation):
        me = observation["self"]
        seen = [c for r in observation.get("sensors", {}).get("radar", []) for c in r["contacts"]]
        goal = seen[0]["position"] if seen else self.center
        bearing = math.atan2(goal["y"] - me["position"]["y"], goal["x"] - me["position"]["x"])
        turn = (bearing - me["heading"] + math.pi) % (2 * math.pi) - math.pi
        return {
            "move": {"throttle": 0.6, "steer": max(-1.0, min(1.0, turn))},
            "turret": {"targetPoint": goal},
            "fire": self.weapons,
        }
`;

/** Un bot con su build real y publicado. */
async function publishedBot(page: Page, api: PublicApi, who: Creds, name: string) {
  const bot = await api.ok<{ id: string }>("POST", "/bots", { name, visibility: "private" });
  const { revision } = await api.ok<{ revision: number }>("POST", `/bots/${bot.id}/loadouts`, {
    catalogVersion: "mvp@1",
    chassis: "chassis.medium@1",
    modules: [
      { slot: "drive", moduleId: "movement.wheels@1" },
      { slot: "power", moduleId: "power.battery@1" },
      { slot: "sensor_a", moduleId: "sensor.radar@1" },
      { slot: "turret_main", moduleId: "weapon.cannon@1", ammo: "ammo.ap@1" },
    ],
  });
  const { accessToken } = await (await page.request.post("/api/v1/auth/login", { data: who })).json();
  const up = await page.request.post(`/api/v1/bots/${bot.id}/versions`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    multipart: {
      source: { name: "bot.py", mimeType: "text/plain", buffer: Buffer.from(PY_DUEL) },
      runtime: "python",
      loadoutRevision: String(revision),
    },
  });
  expect(up.status(), await up.text()).toBe(201);
  await api.ok("POST", `/bots/${bot.id}/versions/1/actions/submit`);
  const state = async () => (await api.ok<{ state: string }[]>("GET", `/bots/${bot.id}/versions`))[0]?.state;
  await expect.poll(state, { timeout: BUILD_MS * 2, intervals: [3000] }).toMatch(/validated|rejected/);
  expect(await state()).toBe("validated");
  await api.ok("POST", `/bots/${bot.id}/versions/1/actions/publish`, { codePublic: false });
}

test("@escenario catálogo de ensayo", async ({ browser, page }, info) => {
  test.setTimeout(BUILD_MS * 6);
  const context = await browser.newContext({ ignoreHTTPSErrors: true, baseURL: process.env.S9_E2E_BASE });
  const creds = { email: "admin@dev.arena.local", password: process.env.S9_E2E_DEV_PASSWORD ?? "" };
  const admin = new PublicApi(context.request, creds);
  await admin.login();
  const who = await registerNewUser(page);
  const api = new PublicApi(page.request, who);
  await api.login();
  for (const name of BOTS) await publishedBot(page, api, who, name);

  await visit(page, "#/trial");
  await expect(page.getByRole("link", { name: "Ensayo", exact: true })).toHaveCount(0);
  await expect(page.getByTestId("trial-create-error")).toHaveCount(0);
  await expect(page.getByLabel("Nombre")).toHaveCount(0);

  await turn(admin, true);
  try {
    // La página lee los ajustes al cargar: hay que entrar de nuevo.
    const fresh = await context.browser()!.newContext({ ignoreHTTPSErrors: true, baseURL: process.env.S9_E2E_BASE });
    const p = await fresh.newPage();
    p.setDefaultTimeout(20_000);
    const problems = watchProblems(p);
    await login(p, who.email, who.password);
    for (const size of SIZES) {
      await p.setViewportSize({ width: size.width, height: size.height });
      await flow(p, size.name);
      const extra = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect.soft(extra, `a ${size.name} desborda ${extra}px`).toBeLessThanOrEqual(1);
      expect.soft(forbiddenLines(await mainText(p)), size.name).toEqual([]);
      expect.soft(await showsError(p), `${size.name}: enseña un error`).toBe(false);
      await shot(p, info, `ensayo-${size.name}`);
    }
    await p.getByRole("button", { name: "Actualizar la lista" }).click();
    await p.getByRole("button", { name: "Lanzar la batalla" }).click();
    await expect(p).toHaveURL(/#\/battles\/[0-9a-f-]{36}/);
    const id = p.url().split("/").pop()!;
    const battle = await waitFinished(api, id);
    expect(battle).toMatchObject({ status: "finished", trial: true });
    const played = await api.ok<{ vehicles: unknown[] }>("GET", `/battles/${id}/vehicles`);
    expect(played.vehicles).toHaveLength(2);
    // Combate de verdad: los dos se mueven, disparan y gastan. Sale de las estadísticas, que vuelven a simular el replay.
    const { perBot } = await waitStatsReady(api, id);
    writeFileSync(`${OUT}/shots/ensayo-datos.json`, JSON.stringify({ battle, perBot }, null, 1));
    expect(Object.keys(perBot)).toHaveLength(2);
    for (const s of Object.values<any>(perBot)) {
      expect(s.distanceM, s.botName).toBeGreaterThan(0);
      expect(s.shotsFired, s.botName).toBeGreaterThan(0);
      for (const kind of ["fuel.", "shells."]) {
        const used = s.supplies.find((x: { resource: string }) => x.resource.startsWith(kind));
        expect(used.end, `${s.botName} ${kind}`).toBeLessThan(used.start);
      }
    }
    await p.goto(`/#/replay/${id}?t=0`);
    await expect(p.getByTestId("replay-canvas-host").locator("canvas")).toHaveCount(1);
    await shot(p, info, "ensayo-repeticion-inicio");
    await p.waitForTimeout(6_000);
    await shot(p, info, "ensayo-repeticion-6s");
    for (const size of SIZES) {
      await p.setViewportSize({ width: size.width, height: size.height });
      await visit(p, `#/battles/${id}`);
      const supplies = p.getByTestId("battle-supplies");
      // Combustible y munición de cada uno.
      await expect(supplies.locator("tbody tr").filter({ hasText: "Combustible de ensayo" })).toHaveCount(2);
      await expect(supplies.locator("tbody tr").filter({ hasText: "Disparos perforantes de ensayo" })).toHaveCount(2);
      const versions = p.getByTestId("battle-versions");
      await expect(versions).toContainText("catálogo de ensayo «Variante escritorio», versión 2");
      const extra = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect.soft(extra, `la batalla a ${size.name} desborda ${extra}px`).toBeLessThanOrEqual(1);
      await shot(p, info, `ensayo-batalla-${size.name}`);
    }
    expect(problems).toEqual([]);
    await fresh.close();
  } finally {
    await turn(admin, false);
    await context.close();
  }
});

async function flow(p: Page, size: string) {
  await visit(p, "#/trial");
  await p.getByLabel("Nombre").fill(`Variante ${size}`);
  await p.getByRole("button", { name: "Crear", exact: true }).click();
  await p.getByLabel("Pieza o recurso").selectOption("components storage.trial_tank@1");
  await p.getByLabel("Capacidad (L)").fill("90");
  await p.getByRole("button", { name: "Guardar como versión 2" }).click();
  await expect(p.getByTestId("trial-saved")).toHaveText("Guardada la versión 2.");
  await p.getByLabel(/^Variante .*, versión 2, con$/).selectOption("base");
  // El único número cambiado. Sin contar la cabecera: a 360 px no se pinta (`stack-table`).
  const changed = p.getByTestId("trial-differences").locator("tbody tr");
  await expect(changed).toHaveCount(1);
  await expect(changed).toContainText("Depósito de ensayo");
  await expect(changed).toContainText("90 L");

  for (const bot of BOTS) await mountVehicle(p, bot);
}

async function mountVehicle(p: Page, bot: string) {
  await p.getByLabel("Bot", { exact: true }).selectOption({ label: bot });
  await p.getByLabel("Movimiento, centro").selectOption("movement.trial_tracks_fuel@1");
  await p.getByLabel("Energía, centro").selectOption("power.trial_generator@1");
  await p.getByLabel("Almacén, izquierda").selectOption("storage.trial_tank@1");
  const fuel = p.getByLabel("Depósito de ensayo: Combustible de ensayo (L)");
  await fuel.fill("100");
  await expect(p.getByTestId("vehicle-problems")).toContainText("no cabe tanto volumen");
  await fuel.fill("90");
  await p.getByLabel("Sensor, delante").selectOption("sensor.radar@1");
  await p.getByLabel("Montura giratoria, centro").selectOption("mount.trial_ring@1");
  await p.getByLabel("Arma, centro").selectOption("weapon.cannon@1");
  await p.getByLabel("Cañón de 60 mm: va sobre").selectOption({ label: "Anillo giratorio de ensayo" });
  await p.getByLabel("Almacén, centro, tamaño mediano").selectOption("storage.trial_magazine@1");
  await p.getByLabel("Santabárbara de ensayo: Disparos perforantes de ensayo (disparo)").fill("40");
  await expect(p.getByTestId("vehicle-notices")).toHaveCount(0);
  await p.getByRole("button", { name: "Guardar el vehículo" }).click();
  await expect(p.getByTestId("vehicle-saved")).toContainText("Guardado el vehículo");
}
