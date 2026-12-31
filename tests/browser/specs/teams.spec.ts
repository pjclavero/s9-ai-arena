/**
 * UX-C · C1 · Equipos de punta a punta en navegador real contra la API real
 * (fase 1, sin builds): crear, renombrar, invitar a otra persona real (que lo ve en
 * su sesión y acepta con el código, TD-041), quitarla, añadir/quitar bot y borrar. Y que la página EXPLICA qué es un
 * equipo y que el bando de una batalla no lo es.
 */
import { test, expect } from "@playwright/test";
import { go, registerNewUser, shot, watchProblems } from "./helpers.js";

test.describe("@fase1 UX-C equipos", () => {
  test("crear → renombrar → invitar, aceptar y quitar → bot (alta/baja) → borrar", async ({ page, browser }, info) => {
    // Segunda persona REAL a la que invitar por email (otro contexto: otra sesión, abierta a la vez).
    const other = await browser.newContext();
    const otherPage = await other.newPage();
    const { email: otherEmail } = await registerNewUser(otherPage);

    const problems = watchProblems(page);
    await registerNewUser(page);
    const stamp = Date.now().toString(36);
    const bot = `equipo-bot-${stamp}`;
    const name = `UXC Equipo ${stamp}`;
    const renamed = `UXC Renombrado ${stamp}`;

    await go(page, "#/bots");
    await page.getByLabel("nuevo-bot").fill(bot);
    await page.getByRole("button", { name: "Crear bot" }).click();
    await expect(page.getByText(bot).first()).toBeVisible();

    await go(page, "#/teams");
    await expect(page.getByTestId("teams-concepts")).toContainText("agrupa personas y bots");
    await expect(page.getByTestId("teams-concepts")).toContainText("mismo equipo pueden enfrentarse");
    await expect(page.getByTestId("teams-empty")).toBeVisible();
    await page.getByLabel("nuevo-equipo").fill(name);
    await page.getByRole("button", { name: "Crear equipo" }).click();
    await expect(page.getByRole("region", { name: `equipo ${name}` })).toBeVisible();

    // Renombrar
    await page.getByLabel(`renombrar-${name}`).fill(renamed);
    await page.getByRole("button", { name: "Renombrar" }).click();
    const team = page.getByRole("region", { name: `equipo ${renamed}` });
    await expect(team).toBeVisible();

    // Invitar: no entra hasta que acepta; el código se ve una sola vez.
    await team.getByLabel(`invitar-${renamed}`).fill(otherEmail);
    await team.getByRole("button", { name: "Invitar" }).click();
    const code = (await team.getByTestId("invitation-code").textContent()) ?? "";
    expect(code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    await expect(team.getByTestId("sent-invitations")).toContainText(otherEmail);
    await expect(team.getByText("Miembros (1)")).toBeVisible();
    await shot(page, info, "td041-invitacion-enviada");

    // La otra persona ve el aviso en la web, abre la bandeja y acepta con el código.
    const otherProblems = watchProblems(otherPage);
    await otherPage.reload();
    await expect(otherPage.getByTestId("team-invitations-notice")).toContainText("Te han invitado a un equipo");
    await otherPage.getByRole("link", { name: "Ver invitaciones" }).click();
    const received = otherPage.getByTestId(`received-invitation-${renamed}`);
    await received.getByLabel(`código para ${renamed}`).fill(code.toLowerCase());
    await shot(otherPage, info, "td041-invitacion-recibida");
    await received.getByRole("button", { name: `aceptar ${renamed}` }).click();
    await expect(otherPage.getByRole("region", { name: `equipo ${renamed}` })).toBeVisible();
    await expect(otherPage.getByTestId("team-invitations-notice")).toHaveCount(0);
    expect(otherProblems).toEqual([]);

    // El capitán la ve dentro y la quita.
    await page.reload();
    await expect(team.getByText("Miembros (2)")).toBeVisible();
    await expect(team.getByTestId("sent-invitations")).toHaveCount(0);
    page.once("dialog", (d) => void d.accept());
    await team.getByRole("button", { name: /^quitar-miembro-/ }).click();
    await expect(team.getByText("Miembros (1)")).toBeVisible();
    await other.close();

    // Bot: alta y baja
    await team.getByLabel(`añadir-bot-${renamed}`).selectOption({ label: bot });
    await team.getByRole("button", { name: "Añadir bot" }).click();
    await expect(team.getByText("Bots del equipo (1)")).toBeVisible();
    await shot(page, info, "uxc-equipo-con-bot");
    await team.getByRole("button", { name: `quitar-bot-${bot}` }).click();
    await expect(team.getByText("Bots del equipo (0)")).toBeVisible();

    // Borrar (confirmación nativa aceptada)
    page.once("dialog", (d) => void d.accept());
    await team.getByRole("button", { name: "Borrar equipo" }).click();
    await expect(page.getByTestId("teams-notice")).toContainText("borrado");
    await expect(page.getByRole("region", { name: `equipo ${renamed}` })).toHaveCount(0);
    await expect(page.getByTestId("teams-error")).toHaveCount(0);
    expect(problems).toEqual([]);
  });
});
