/**
 * Administración web, lote D · recorrido completo en un navegador de verdad: un administrador crea una cuenta, otra
 * persona abre el enlace en su navegador, elige contraseña y entra. También en móvil y sin que el enlace quede a la
 * vista en la barra ni salga en ninguna petición.
 */
import { randomUUID } from "node:crypto";
import { test, expect, type Page } from "@playwright/test";
import { go, login, shot, watchProblems } from "./helpers.js";

async function expectNoOverflow(page: Page, what: string) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, what).toBeLessThanOrEqual(1);
}

test.describe("@fase1 administración web, lote D", () => {
  test("crear una cuenta, activarla con su enlace y entrar", async ({ page, browser, baseURL }, info) => {
    const problems = watchProblems(page);
    const email = `e2e-${randomUUID().slice(0, 8)}@example.internal`;
    const password = `e2e-${randomUUID()}`;
    await login(page, "admin@dev.arena.local", process.env.S9_E2E_DEV_PASSWORD ?? "");
    await go(page, "#/admin");
    await page.getByTestId("pending-email").fill(email);
    await page.getByTestId("pending-name").fill("Persona E2E");
    await page.getByTestId("pending-create").click();
    const link = await page.getByTestId("activation-link").inputValue();
    expect(link).toContain("#/activate/");
    await expect(page.getByTestId("pending-table")).toContainText(email);
    await page.setViewportSize({ width: 390, height: 844 });
    await expectNoOverflow(page, "Usuarios en móvil");
    await page.getByTestId("activation-link-close").click();
    await shot(page, info, "cuentas-pendientes");

    // Otra persona, en otro navegador (sin la sesión del administrador) y en un móvil.
    const context = await browser.newContext({
      baseURL,
      ignoreHTTPSErrors: true,
      viewport: { width: 390, height: 844 },
    });
    try {
      const guest = await context.newPage();
      const guestProblems = watchProblems(guest);
      const token = link.split("/").pop() ?? "";
      const leaks: string[] = [];
      guest.on("request", (r) => {
        if (r.url().includes(token) || (r.headers()["referer"] ?? "").includes(token)) leaks.push(r.url());
      });
      await guest.goto(link);
      await expect(guest.getByTestId("activate-page")).toBeVisible();
      expect(guest.url()).not.toContain(token);
      await expectNoOverflow(guest, "Activar en móvil");
      await shot(guest, info, "activar-cuenta");
      await guest.getByTestId("activate-password").fill(password);
      await guest.getByTestId("activate-repeat").fill(password);
      await guest.getByTestId("activate-submit").click();
      await expect(guest.getByTestId("activate-done")).toContainText(email);
      await login(guest, email, password);
      await expect(guest.getByTestId("nav-user")).toContainText("Persona E2E");
      expect(leaks).toEqual([]);
      expect(guestProblems).toEqual([]);
    } finally {
      await context.close();
    }
    expect(problems).toEqual([]);
  });
});
