/**
 * Administración web, lote C · lo que sólo se ve en un navegador de verdad: los campos de fecha de la auditoría con la
 * API real, y las dos pantallas sin desbordar en un móvil.
 */
import { test, expect } from "@playwright/test";
import { go, login, shot, watchProblems } from "./helpers.js";

test.describe("@fase1 administración web, lote C", () => {
  test("filtrar la auditoría por fecha y ver las comprobaciones, también en móvil", async ({ page }, info) => {
    const problems = watchProblems(page);
    await login(page, "admin@dev.arena.local", process.env.S9_E2E_DEV_PASSWORD ?? "");
    await go(page, "#/audit");
    await expect(page.getByTestId("audit-filters")).toBeVisible();
    // Un intervalo que ya pasó: ninguna entrada. El campo de fecha es el del navegador.
    await page.getByTestId("audit-to").fill("2020-01-01");
    await page.getByTestId("audit-apply").click();
    await expect(page.getByText("Ninguna entrada con estos filtros.")).toBeVisible();
    await page.getByTestId("audit-clear").click();
    await expect(page.getByTestId("audit-to")).toHaveValue("");

    await go(page, "#/checks");
    await expect(page.getByTestId("check-security.secret_mounted")).toContainText("No se puede comprobar desde aquí");
    await expect(page.getByTestId("check-database.migrations")).toContainText("Correcto");
    await shot(page, info, "comprobaciones");

    await page.setViewportSize({ width: 390, height: 844 });
    for (const [hash, ready] of [
      ["#/checks", "checks-summary"],
      ["#/audit", "audit-filters"],
    ] as const) {
      await go(page, hash);
      await expect(page.getByTestId(ready)).toBeVisible();
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow, hash).toBeLessThanOrEqual(1);
      await shot(page, info, `movil-${hash.slice(2)}`);
    }
    expect(problems).toEqual([]);
  });
});
