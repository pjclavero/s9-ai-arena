/**
 * Administración web, lote A · lo que sólo se ve en un navegador de verdad: el campo de fecha y hora del formulario de
 * torneo (W-21), que la ficha enseñe lo guardado, y que el nombre visible (W-05) siga cambiado tras recargar.
 */
import { test, expect } from "@playwright/test";
import { go, login, registerNewUser, shot, watchProblems } from "./helpers.js";

test.describe("@fase1 administración web, lote A", () => {
  test("crear un torneo con sus cuatro opciones y verlas en la ficha", async ({ page }, info) => {
    const problems = watchProblems(page);
    await login(page, "organizer@dev.arena.local", process.env.S9_E2E_DEV_PASSWORD ?? "");
    await go(page, "#/tournaments");
    await page.getByLabel("nombre del torneo").fill(`Copa opciones ${Date.now().toString(36)}`);
    await page.getByTestId("tournament-map-mvp-arena-02").check();
    await page.getByTestId("tournament-budget").fill("750");
    await page.getByTestId("tournament-rounds").fill("3");
    await page.getByTestId("tournament-closes-at").fill("2027-01-15T18:30");
    await shot(page, info, "torneo-opciones-formulario");
    await page.getByTestId("create-tournament").click();
    await expect(page.getByTestId("tournament-settings-maps")).toHaveText("mvp-arena-02");
    await expect(page.getByTestId("tournament-settings-budget")).toHaveText("750 créditos");
    await expect(page.getByTestId("tournament-settings-rounds")).toHaveText("3");
    await expect(page.getByTestId("tournament-settings-closes-at")).toContainText("2027");
    await shot(page, info, "torneo-opciones-ficha");
    expect(problems).toEqual([]);
  });

  test("el nombre visible se cambia en Cuenta y sigue cambiado al recargar", async ({ page }) => {
    await registerNewUser(page);
    await go(page, "#/account");
    await page.getByTestId("display-name-input").fill("Nombre Lote A");
    await page.getByTestId("display-name-save").click();
    await expect(page.getByTestId("nav-user")).toContainText("Nombre Lote A");
    await page.reload();
    await expect(page.getByTestId("nav-user")).toContainText("Nombre Lote A");
  });
});
