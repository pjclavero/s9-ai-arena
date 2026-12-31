/**
 * Torneo · excluir desde la ficha la inscripción que bloquea el cierre y cerrar, contra el stack real de run.sh:
 *
 *   un jugador nuevo publica 3 bots (build REAL) y los inscribe → retira la versión de uno → el organizador
 *   pulsa «Cerrar inscripciones» y se rechaza → ve cuál no compite y por qué, sin el nombre (es privado) →
 *   lo excluye confirmando → cierra → el torneo se juega y termina.
 *
 * Los bots y las inscripciones van por la API pública (la UI ya la cubren otras specs); la UI se reserva para el
 * organizador. Se espera al final del torneo para no dejar batallas corriendo durante las specs siguientes;
 * por eso las reglas son de 1 minuto: con bots quietos la batalla agota el tiempo, y con las clásicas serían 5.
 */
import { test, expect } from "@playwright/test";
import { go, login, registerNewUser, shot, watchProblems } from "./helpers.js";
import { BUILD_MS, PublicApi } from "./review-lib.js";
import { PY_STILL } from "./uxb-helpers.js";

const ORGANIZER = {
  email: "organizer@dev.arena.local", // semilla de la BD efímera
  password: process.env.S9_E2E_DEV_PASSWORD ?? "",
};
const LOADOUT = {
  catalogVersion: "mvp@1",
  chassis: "chassis.medium@1",
  modules: [
    { slot: "drive", moduleId: "movement.wheels@1" },
    { slot: "power", moduleId: "power.battery@1" },
    { slot: "sensor_a", moduleId: "sensor.radar@1" },
    { slot: "turret_main", moduleId: "weapon.cannon@1", ammo: "ammo.ap@1" },
  ],
};

test.describe("@golden torneo · excluir lo que bloquea el cierre", () => {
  test("cierre rechazado → excluir en la ficha → cerrar → el torneo termina", async ({ page, browser }, info) => {
    test.setTimeout(1_200_000);
    const problems = watchProblems(page);
    const stamp = Date.now().toString(36);

    // --- jugador (otra sesión): 3 bots privados publicados ----------------------------
    const ctx = await browser.newContext({ ignoreHTTPSErrors: true, baseURL: info.project.use.baseURL });
    const creds = await registerNewUser(await ctx.newPage());
    const player = new PublicApi(ctx.request, creds);
    await player.login();
    const names = ["uno", "dos", "retirado"].map((n) => `excl-${n}-${stamp}`);
    const ids: string[] = [];
    for (const name of names) {
      const bot = await player.ok<{ id: string }>("POST", "/bots", { name });
      const loadout = await player.ok<{ revision: number }>("POST", `/bots/${bot.id}/loadouts`, LOADOUT);
      const auth = await ctx.request.post("/api/v1/auth/login", { data: creds });
      const up = await ctx.request.post(`/api/v1/bots/${bot.id}/versions`, {
        headers: { Authorization: `Bearer ${((await auth.json()) as { accessToken: string }).accessToken}` },
        multipart: {
          source: { name: "bot.py", mimeType: "text/plain", buffer: Buffer.from(PY_STILL) },
          runtime: "python",
          loadoutRevision: String(loadout.revision),
        },
      });
      expect(up.status(), `subir v1 de ${name}: ${await up.text()}`).toBe(201);
      await player.ok("POST", `/bots/${bot.id}/versions/1/actions/submit`);
      ids.push(bot.id);
    }
    for (const id of ids) {
      const state = async () =>
        (await player.ok<{ version: number; state: string }[]>("GET", `/bots/${id}/versions`))[0]?.state;
      await expect.poll(state, { timeout: BUILD_MS, intervals: [3000, 5000] }).toMatch(/^(validated|rejected)$/);
      expect(await state(), `build de ${id}`).toBe("validated");
      await player.ok("POST", `/bots/${id}/versions/1/actions/publish`, { codePublic: false });
    }

    // --- torneo del organizador, con los 3 inscritos y uno retirado después ----------
    await login(page, ORGANIZER.email, ORGANIZER.password);
    const org = new PublicApi(page.request, ORGANIZER);
    await org.login();
    const t = await org.ok<{ id: string }>("POST", "/tournaments", {
      name: `Copa exclusión ${stamp}`,
      format: "round_robin",
      mode: "deathmatch",
      rulesetId: "mvp-default",
      rules: {
        preset: "custom",
        teamSize: 1,
        params: { respawn: { mode: "none" }, victory: "elimination", timeLimitMinutes: 1 },
      },
    });
    for (const id of ids) await player.ok("POST", `/tournaments/${t.id}/entries`, { botId: id, version: 1 });

    // --- UI: la ficha se abre con todo en orden; la versión se retira después ----------
    await go(page, `#/tournaments/${t.id}`);
    await expect(page.getByTestId("tournament-state")).toHaveAttribute("data-state", "open");
    await expect(page.getByTestId("blocked-entries")).toHaveCount(0);
    await player.ok("POST", `/bots/${ids[2]}/versions/1/actions/retire`, {});
    page.once("dialog", (d) => void d.accept());
    await page.getByTestId("close-entries").click();
    await expect(page.getByTestId("blocked-entries-announce")).toContainText("Inscripciones que no compiten");
    const row = page.getByTestId("blocked-entry");
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("Bot privado (inscripción");
    await expect(row).toContainText("su versión ya no compite");
    await expect(page.getByTestId("blocked-entries")).not.toContainText(names[2]);
    await shot(page, info, "torneo-inscripcion-bloqueada");

    // Cancelar la confirmación no excluye.
    page.once("dialog", (d) => void d.dismiss());
    await row.getByRole("button", { name: /^Excluir a/ }).click();
    await expect(row).toHaveCount(1);
    expect((await org.ok<{ entryCount: number }>("GET", `/tournaments/${t.id}`)).entryCount).toBe(3);

    page.once("dialog", (d) => void d.accept());
    await row.getByRole("button", { name: /^Excluir a/ }).click();
    await expect(page.getByTestId("blocked-entries-none")).toBeVisible();
    await expect(page.getByTestId("blocked-entries").getByRole("status")).toBeFocused();
    await expect(row).toHaveCount(0);
    await shot(page, info, "torneo-inscripcion-excluida");

    page.once("dialog", (d) => void d.accept());
    await page.getByTestId("close-entries").click();
    await expect(page.getByTestId("tournament-state")).toHaveAttribute("data-state", /^(closed|running|finished)$/);
    await expect
      .poll(async () => (await org.ok<{ state: string }>("GET", `/tournaments/${t.id}`)).state, {
        timeout: 300_000,
        intervals: [3000, 5000],
      })
      .toBe("finished");
    await ctx.close();
    expect(problems).toEqual([]);
  });
});
