/**
 * Administración web, lote E · lo que sólo se puede comprobar en un navegador de verdad: la exportación e importación
 * corre ENTERA en él (sin módulos de Node), con la descarga y la elección del fichero reales. Y las reglas de
 * plataforma, en móvil y sin guardar nada: las demás pruebas del entorno usan las de fábrica.
 */
import { test, expect, type Page } from "@playwright/test";
import { go, login, registerNewUser, shot, watchProblems } from "./helpers.js";
import { newBotWithLoadout, openBotSection } from "./uxb-helpers.js";

async function expectNoOverflow(page: Page, what: string) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, what).toBeLessThanOrEqual(1);
}

test.describe("@fase1 administración web, lote E", () => {
  test("exportar los bots de una cuenta e importarlos en otra", async ({ page, browser, baseURL }, info) => {
    const problems = watchProblems(page);
    await registerNewUser(page);
    const name = `lote-e-${Date.now().toString(36)}`;
    await newBotWithLoadout(page, name);
    await openBotSection(page, "codigo");
    await page.getByRole("button", { name: "Subir como versión nueva" }).click();
    // Subir lleva solo a «Versiones y build».
    await expect(page.getByTestId("version-row-1")).toContainText("draft");

    await go(page, "#/account");
    const download = page.waitForEvent("download");
    await page.getByTestId("portable-export").click();
    const file = info.outputPath("mis-bots.tar");
    await (await download).saveAs(file);
    await expect(page.getByTestId("portable-exported")).toContainText("1 bot(s), 1 versión(es)");
    // En la misma cuenta no hay nada que crear.
    await page.getByTestId("portable-file").setInputFiles(file);
    await expect(page.getByTestId("portable-preview")).toContainText("Se crearían 0 bot(s), 0 versión(es)");

    const context = await browser.newContext({
      baseURL,
      ignoreHTTPSErrors: true,
      viewport: { width: 390, height: 844 },
    });
    try {
      const other = await context.newPage();
      const otherProblems = watchProblems(other);
      await registerNewUser(other);
      await go(other, "#/account");
      await other.getByTestId("portable-file").setInputFiles(file);
      await expect(other.getByTestId("portable-preview")).toContainText("Se crearían 1 bot(s), 1 versión(es)");
      await expectNoOverflow(other, "Importar en móvil");
      await shot(other, info, "importar-bots");
      await other.getByTestId("portable-import").click();
      await expect(other.getByTestId("portable-result")).toContainText("Importación terminada");
      await expect(other.getByTestId("portable-result")).toHaveAttribute("data-errors", "0");
      await go(other, "#/bots");
      await expect(other.getByRole("link", { name })).toBeVisible();
      expect(otherProblems).toEqual([]);
    } finally {
      await context.close();
    }
    expect(problems).toEqual([]);
  });

  test("la vista previa de las reglas de plataforma cabe en un móvil", async ({ page }, info) => {
    const problems = watchProblems(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await login(page, "admin@dev.arena.local", process.env.S9_E2E_DEV_PASSWORD ?? "");
    await go(page, "#/content");
    await page.getByTestId("platform-rules-budget").fill("300");
    await page.getByTestId("platform-rules-preview").click();
    await expect(page.getByTestId("platform-rules-result")).toContainText("1000 → 300");
    await expectNoOverflow(page, "Reglas de plataforma en móvil");
    await shot(page, info, "reglas-de-plataforma");
    expect(problems).toEqual([]);
  });
});
