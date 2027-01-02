/**
 * v2x:H · «Ensayo» con la API real, a 360 px y en escritorio: con el ajuste apagado no existe; encendido, se crea una
 * variante, se cambia un número, se compara y se monta un vehículo. Enciende un ajuste de la instancia y lo apaga al acabar.
 */
import { expect, test, type Page } from "@playwright/test";
import { login, registerNewUser, shot, watchProblems } from "./helpers.js";
import { PublicApi } from "./review-lib.js";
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

test("@escenario catálogo de ensayo", async ({ browser, page }, info) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, baseURL: process.env.S9_E2E_BASE });
  const creds = { email: "admin@dev.arena.local", password: process.env.S9_E2E_DEV_PASSWORD ?? "" };
  const admin = new PublicApi(context.request, creds);
  await admin.login();
  const who = await registerNewUser(page);
  const api = new PublicApi(page.request, who);
  await api.login();
  await api.ok("POST", "/bots", { name: "Ensayista", visibility: "private" });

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
  await expect(p.getByTestId("trial-differences")).toContainText("90 L");

  await p.getByLabel("Bot", { exact: true }).selectOption({ label: "Ensayista" });
  await p.getByLabel("Movimiento, centro").selectOption("movement.trial_tracks_fuel@1");
  await p.getByLabel("Energía, centro").selectOption("power.trial_generator@1");
  await p.getByLabel("Almacén, izquierda").selectOption("storage.trial_tank@1");
  const fuel = p.getByLabel("Depósito de ensayo: Combustible de ensayo (L)");
  await fuel.fill("100");
  await expect(p.getByTestId("vehicle-problems")).toContainText("no cabe tanto volumen");
  await fuel.fill("90");
  await p.getByRole("button", { name: "Guardar el vehículo" }).click();
  await expect(p.getByTestId("vehicle-saved")).toContainText("Guardado el vehículo");
}
