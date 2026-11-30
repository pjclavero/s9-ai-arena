/**
 * V1 REPLAYS PR-8 / ADM-5 · Administración → Replays en navegador real contra la API real (fase 1):
 *  - el admin semilla abre `#/admin-replays` y ve el espacio (usado y disponible medidos por el servidor) y el janitor
 *    APAGADO de fábrica;
 *  - encender el janitor está bloqueado hasta revisar una simulación; «Simular» muestra el plan del servidor (no cambia
 *    nada) y entonces se habilita (no se enciende: el resto de fases comparte el entorno);
 *  - axe (critical/serious) sin bloqueos.
 */
import { test, expect } from "@playwright/test";
import { login, shot } from "./helpers.js";
import { runAxe, visit } from "./ux-e-lib.js";

const ADMIN_EMAIL = "admin@dev.arena.local";

test.describe("@fase1 PR-8 Administración → Replays", () => {
  test("espacio, janitor apagado y simulación antes de encender", async ({ page }, info) => {
    await page.setViewportSize({ width: 1366, height: 900 });
    await login(page, ADMIN_EMAIL, process.env.S9_E2E_DEV_PASSWORD ?? "");
    await visit(page, "#/admin-replays");
    await expect(page.getByRole("heading", { name: "Replays y almacenamiento" })).toBeVisible();
    await expect(page.getByTestId("usage-used")).toBeVisible();
    await expect(page.getByTestId("usage-available")).not.toHaveText("");
    await expect(page.getByTestId("janitor-enabled")).toHaveText("apagado");
    await expect(page.getByTestId("janitor-enable")).toBeDisabled();
    await page.getByTestId("cleanup-simulate").click();
    await expect(page.getByTestId("cleanup-plan")).toBeVisible();
    await expect(page.getByTestId("cleanup-total")).toHaveText(/^\d+$/);
    if ((await page.getByTestId("cleanup-blocked").count()) === 0) {
      await expect(page.getByTestId("janitor-enable")).toBeEnabled();
    }
    const blocking = (await runAxe(page))
      .filter((v) => v.impact === "critical" || v.impact === "serious")
      .map((v) => `${v.id} (${v.impact}): ${v.nodes.join(" , ")}`);
    expect(blocking).toEqual([]);
    await shot(page, info, "pr8-admin-replays-1366");
  });
});
