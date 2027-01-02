/**
 * MB-045, MB-046 · Administración → Streaming → Grabaciones en navegador REAL, con vídeos sintéticos
 * (env/recordings-env.ts). `@fase1` corre sin streamer; `@grabaciones`, con su servidor de control en marcha.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { login, shot } from "./helpers.js";
import { runAxe } from "./ux-e-lib.js";

const PASSWORD = process.env.S9_E2E_DEV_PASSWORD ?? "";
const VIDEO = readFileSync("fixtures/grabacion.mp4");
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const name = (day: number) => `broadcast-2026-10-0${day}T10-00-00-000Z.mp4`;
const row = (page: Page, day: number) => page.locator(`[data-recording="${name(day)}"]`);

async function open(page: Page) {
  await login(page, "admin@dev.arena.local", PASSWORD);
  await page.goto("/#/streaming?tab=recordings");
  await expect(page.getByTestId("rec-table")).toBeVisible();
}

/** Desde arriba: en una captura de página entera, el menú fijo sale a la altura del desplazamiento. */
async function capture(page: Page, info: TestInfo, as: string) {
  await page.evaluate(() => window.scrollTo(0, 0));
  await shot(page, info, as);
}

/** El vídeo carga, avanza y salta: no basta con que aparezca el reproductor. */
async function plays(page: Page, day: number) {
  await row(page, day).getByRole("button", { name: /^Ver/ }).click();
  const video = page.getByTestId("rec-video");
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(1);
  const info = await video.evaluate((v: HTMLVideoElement) => [Math.round(v.duration), v.videoWidth, v.videoHeight]);
  expect(info).toEqual([4, 320, 180]);
  await video.evaluate((v: HTMLVideoElement) => ((v.muted = true), v.play()));
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(0.5);
  await video.evaluate((v: HTMLVideoElement) => (v.pause(), (v.currentTime = 3)));
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => !v.seeking && v.readyState >= 2 && v.currentTime))
    .toBe(3);
}

async function downloads(page: Page, day: number) {
  const waiting = page.waitForEvent("download");
  await row(page, day)
    .getByRole("button", { name: /^Descargar/ })
    .click();
  const file = await waiting;
  expect(file.suggestedFilename()).toBe(name(day));
  const bytes = readFileSync(await file.path());
  expect([bytes.length, sha(bytes)]).toEqual([VIDEO.length, sha(VIDEO)]);
}

test("@fase1 grabaciones con el streamer parado: se listan, se ven y se descargan; no se borran", async ({
  page,
}, info) => {
  const urls: string[] = [];
  page.on("request", (r) => urls.push(r.url()));
  await open(page);
  await expect(page.getByTestId("rec-no-streamer")).toContainText("«Borrar» está desactivado");
  await expect(page.getByTestId("rec-no-backup")).toContainText("no están en las copias de seguridad");
  await expect(page.getByTestId("rec-row")).toHaveCount(5);
  await expect(row(page, 1)).toContainText("Completa");
  await expect(row(page, 1)).toContainText("0:00:04");
  await expect(row(page, 1)).toContainText("320×180");
  await expect(row(page, 1)).toContainText("No se sabe");
  await expect(row(page, 3)).toContainText("Incompleta");
  await plays(page, 1);
  await capture(page, info, "grabaciones-sin-streamer-video");
  await downloads(page, 1);
  for (const b of await page
    .getByTestId("rec-table")
    .getByRole("button", { name: /^Borrar/ })
    .all()) {
    await expect(b).toBeDisabled();
  }
  await expect(page.getByTestId("rec-select-all")).toBeDisabled();
  const media = urls.filter((u) => u.includes("/media"));
  expect(media.length).toBeGreaterThan(0);
  expect(media.filter((u) => /eyJ|token|ticket/i.test(u))).toEqual([]);

  await page.goto("/#/backups");
  await expect(page.getByTestId("backups-no-recordings")).toContainText("no entran en las copias");
});

test("@grabaciones proteger, simular, limpiar y borrar varias: la protegida y la que se graba siguen", async ({
  page,
}, info) => {
  await open(page);
  await expect(page.getByTestId("rec-no-streamer")).toHaveCount(0);
  await expect(row(page, 5)).toContainText("Grabando");
  await expect(row(page, 5).getByRole("button", { name: /^Borrar/ })).toBeDisabled();
  await plays(page, 2);
  await downloads(page, 2);

  // De una se sabe todo y los enlaces llevan; de la otra, no se sabe. Se busca por torneo y por bot.
  await expect(row(page, 1)).toContainText("Torneo Copa Grabada");
  await expect(row(page, 1)).toContainText("grabado-1");
  await expect(row(page, 2)).toContainText("No se sabe");
  for (const q of ["copa grabada", "grabado-2"]) {
    await page.getByTestId("rec-q").fill(q);
    await page.getByTestId("rec-search").click();
    await expect(page.getByTestId("rec-row")).toHaveCount(1);
    await expect(row(page, 1)).toHaveCount(1);
  }
  await page.getByTestId("rec-clear").click();
  await expect(page.getByTestId("rec-row")).toHaveCount(5);
  await capture(page, info, "grabaciones-contenido");
  for (const [link, text] of [
    ["Copa Grabada", "Copa Grabada"],
    [/grabado-1/, "grabado-1"],
  ] as const) {
    await row(page, 1).getByRole("link", { name: link }).click();
    await expect(page).toHaveURL(/#\/(tournaments|battles)\/[0-9a-f-]{36}/);
    await expect(page.locator("#root")).toContainText(text);
    await expect(page.getByTestId("rec-table")).toHaveCount(0);
    await page.goto("/#/streaming?tab=recordings");
    await expect(page.getByTestId("rec-table")).toBeVisible();
  }

  await row(page, 1)
    .getByRole("button", { name: /^Proteger/ })
    .click();
  await expect(row(page, 1)).toContainText("Protegida");
  await expect(row(page, 1).getByRole("checkbox")).toBeDisabled();

  await page.getByTestId("rec-filter-status").selectOption("incomplete");
  await page.getByTestId("rec-search").click();
  await expect(page.getByTestId("rec-row")).toHaveCount(1);
  await page.getByTestId("rec-clear").click();
  await expect(page.getByTestId("rec-row")).toHaveCount(5);

  // Borrado de una: cancelar no borra; aceptar quita la fila.
  page.once("dialog", (d) => void d.dismiss());
  await row(page, 2)
    .getByRole("button", { name: /^Borrar/ })
    .click();
  await expect(row(page, 2)).toHaveCount(1);
  page.once("dialog", (d) => void d.accept());
  await row(page, 2)
    .getByRole("button", { name: /^Borrar/ })
    .click();
  await expect(page.getByTestId("rec-result")).toContainText("Borradas: 1");
  await expect(row(page, 2)).toHaveCount(0);

  // Otra pestaña protege la 4 cuando aquí ya estaba marcada: el servidor no la borra y se dice.
  await page.getByTestId("rec-select-all").click();
  await expect(page.getByTestId("rec-delete-selected")).toContainText("(2)");
  const other = await page.context().newPage();
  await other.goto("/#/streaming?tab=recordings");
  await row(other, 4)
    .getByRole("button", { name: /^Proteger/ })
    .click();
  await expect(row(other, 4)).toContainText("Protegida");
  await other.close();
  page.once("dialog", (d) => void d.accept());
  await page.getByTestId("rec-delete-selected").click();
  await expect(page.getByTestId("rec-result")).toContainText("Borradas: 1");
  await expect(page.getByTestId("rec-result")).toContainText(`${name(4)}: está protegida`);
  await expect(page.getByTestId("rec-row")).toHaveCount(3);
  await capture(page, info, "grabaciones-borrado-multiple");

  // La limpieza: simular enseña cuál borraría, y aplicarla borra ésa y deja la protegida y la que se graba.
  await row(page, 4)
    .getByRole("button", { name: /^Quitar la protección/ })
    .click();
  await expect(row(page, 4)).not.toContainText("Protegida");
  await page.getByTestId("ret-age").selectOption("7");
  await page.getByTestId("ret-save").click();
  await expect(page.getByTestId("streaming-notice")).toContainText("Retención guardada");
  await page.getByTestId("ret-dry").click();
  await expect(page.getByTestId("ret-plan").getByRole("listitem")).toHaveCount(1);
  await expect(page.getByTestId("ret-plan")).toContainText(name(4));
  await expect(page.getByTestId("ret-plan")).toContainText("Protegidas que se quedan: 1");
  await expect(page.getByTestId("rec-row")).toHaveCount(3);
  await capture(page, info, "grabaciones-simular-limpieza");
  page.once("dialog", (d) => void d.accept());
  await page.getByTestId("ret-apply").click();
  await expect(page.getByTestId("streaming-notice")).toContainText("Borradas: 1 grabación.");
  await expect(page.getByTestId("rec-row")).toHaveCount(2);
  await expect(row(page, 1)).toContainText("Protegida");
  await expect(row(page, 5)).toContainText("Grabando");

  const axe = (await runAxe(page)).filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(axe.map((v) => `${v.id}: ${v.nodes.join(", ")}`)).toEqual([]);
  await page.setViewportSize({ width: 360, height: 780 });
  const wide = await page.evaluate(() =>
    Math.max(...[document.documentElement, document.getElementById("root")!].map((e) => e.scrollWidth - e.clientWidth)),
  );
  expect(wide).toBeLessThanOrEqual(0);
  await capture(page, info, "grabaciones-360");

  await page.getByTestId("streaming-tab-audit").click();
  for (const action of ["play", "download", "protect", "unprotect", "deleted"]) {
    await expect(page.getByTestId("streaming-audit")).toContainText(`streaming.recording.${action}`);
  }
});
