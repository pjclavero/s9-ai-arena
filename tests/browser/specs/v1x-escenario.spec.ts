/**
 * Equipo G · ESCENARIO INTEGRAL de competición, la parte que se VE (docs/testing/v1x-aceptacion.md). Los cálculos, los
 * permisos y la repetición de trabajos están en apps/tournament-worker/src/v1x-escenario.e2e.test.ts.
 *
 * Con builds, contenedores y batalla reales: abre la temporada oficial, monta un campeonato con un torneo por equipos,
 * prepara mapas, salida y alineación, lo deja jugar, anula el resultado y decide al campeón. Recorre todas las pantallas a
 * 360 px y en escritorio. En cada una: sin desplazamiento lateral, sin textos internos, sin errores en la consola, y una
 * captura en `shots/escenario-*`.
 *
 * Lleva la etiqueta `@escenario`, que ninguna fase de run.sh elige: necesita a la vez temporadas, reglas, Elo,
 * alineaciones, mapas, memoria y revisión del campeón, y el veredicto de la CI no admite pruebas saltadas. Cuando estén
 * juntos hay que darle una fase propia en run.sh, la ÚLTIMA antes de parar servicios: cambia la temporada de la base que
 * comparten las demás.
 */
import { expect, test, type Browser, type Page, type TestInfo } from "@playwright/test";
import { go, login, registerNewUser, shot, watchProblems } from "./helpers.js";
import { BUILD_MS, PublicApi, waitFinished, type Creds } from "./review-lib.js";
import { forbiddenLines, mainText, showsError, visit } from "./ux-e-lib.js";
import { PY_STILL } from "./uxb-helpers.js";

const STAMP = Date.now().toString(36);
const SIZES = [
  { name: "360", width: 360, height: 800 },
  { name: "escritorio", width: 1366, height: 768 },
] as const;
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

interface Person {
  page: Page;
  api: PublicApi;
  creds: Creds;
  problems: string[];
}
const newPage = async (browser: Browser) =>
  (await browser.newContext({ ignoreHTTPSErrors: true, baseURL: process.env.S9_E2E_BASE })).newPage();
async function person(browser: Browser, creds?: Creds): Promise<Person> {
  const page = await newPage(browser);
  const problems = watchProblems(page);
  if (creds) await login(page, creds.email, creds.password);
  const who = creds ?? (await registerNewUser(page));
  const api = new PublicApi(page.request, who);
  await api.login();
  return { page, api, creds: who, problems };
}

/** Sube la v1, la envía a validar y devuelve el bot; el build se espera aparte. */
async function submitBot(p: Person, name: string): Promise<string> {
  const bot = await p.api.ok<{ id: string }>("POST", "/bots", { name });
  const { revision } = await p.api.ok<{ revision: number }>("POST", `/bots/${bot.id}/loadouts`, LOADOUT);
  const session = await p.page.request.post("/api/v1/auth/login", { data: p.creds });
  const { accessToken } = (await session.json()) as { accessToken: string };
  const up = await p.page.request.post(`/api/v1/bots/${bot.id}/versions`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    multipart: {
      source: { name: "bot.py", mimeType: "text/plain", buffer: Buffer.from(PY_STILL) },
      runtime: "python",
      loadoutRevision: String(revision),
    },
  });
  expect(up.status(), await up.text()).toBe(201);
  await p.api.ok("POST", `/bots/${bot.id}/versions/1/actions/submit`);
  return bot.id;
}
async function publishWhenBuilt(p: Person, botId: string): Promise<void> {
  const state = async () =>
    (await p.api.ok<{ version: number; state: string }[]>("GET", `/bots/${botId}/versions`))[0]?.state;
  await expect.poll(state, { timeout: BUILD_MS * 2, intervals: [3000] }).toMatch(/validated|rejected/);
  expect(await state()).toBe("validated");
  await p.api.ok("POST", `/bots/${botId}/versions/1/actions/publish`, { codePublic: false });
}
async function put(p: Person, path: string, body: object) {
  const r = await p.api.raw("PUT", path, body);
  expect(r.status, `PUT ${path}: ${JSON.stringify(r.body)}`).toBeLessThan(300);
  return r.body;
}

/** Lo que hay en pantalla, a los dos tamaños: nada fuera de la página y nada interno a la vista. */
async function shots(p: Person, info: TestInfo, name: string, open?: (where: string) => Promise<void>) {
  for (const size of SIZES) {
    await p.page.setViewportSize({ width: size.width, height: size.height });
    const where = `${name} a ${size.name}`;
    await open?.(where);
    const extra = await p.page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect.soft(extra, `${where}: desborda ${extra}px`).toBeLessThanOrEqual(1);
    expect.soft(forbiddenLines(await mainText(p.page)), where).toEqual([]);
    expect.soft(await showsError(p.page), `${where}: enseña un error`).toBe(false);
    await shot(p.page, info, `escenario-${name}-${size.name}`);
  }
}
/** Abre la pantalla a cada tamaño, con el contenido que se espera en ella. */
const look = (p: Person, info: TestInfo, name: string, hash: string, testId: string) =>
  shots(p, info, name, async (where) => {
    await visit(p.page, hash);
    await expect.soft(p.page.getByTestId(testId).first(), where).toBeVisible();
  });

/** Copia la frase que pide la pantalla, pone la contraseña y espera a que se cierre la confirmación. */
async function confirmAction(page: Page, password: string) {
  await page.getByTestId("confirm-phrase-input").fill(await page.getByTestId("confirm-phrase").innerText());
  await page.getByTestId("confirm-password-input").fill(password);
  await page.getByTestId("confirm-submit").click();
  await expect(page.getByTestId("confirm-destructive")).toHaveCount(0);
}

test.describe("@escenario competición completa en pantalla", () => {
  test("temporada, campeonato, equipos, mapas, alineación, batalla y resultados", async ({ browser }, info) => {
    test.setTimeout(1_500_000);
    const password = process.env.S9_E2E_DEV_PASSWORD ?? "";
    const admin = await person(browser, { email: "admin@dev.arena.local", password });
    const red = await person(browser);
    const blue = await person(browser);

    // Seis bots: dos titulares y una reserva por equipo.
    const teams = [];
    for (const [p, side] of [
      [red, "Rojo"],
      [blue, "Azul"],
    ] as const) {
      const bots: string[] = [];
      for (const n of [1, 2, 3]) bots.push(await submitBot(p, `${side}-${n}-${STAMP}`));
      const { id } = await p.api.ok<{ id: string }>("POST", "/teams", { name: `${side} ${STAMP}` });
      teams.push({ p, id, bots });
    }
    for (const t of teams)
      for (const botId of t.bots) {
        await publishWhenBuilt(t.p, botId);
        await t.p.api.ok("POST", `/teams/${t.id}/bots`, { botId });
      }

    // Temporada oficial, desde la pantalla y con su confirmación.
    const name = `Oficial ${STAMP}`;
    await go(admin.page, "#/seasons");
    await admin.page.getByTestId("season-name").fill(name);
    await admin.page.getByTestId("season-kind").selectOption("official");
    await admin.page.getByTestId("season-save").click();
    await expect(admin.page.getByTestId("seasons-table")).toContainText(name);
    type Season = { id: string; name: string; version: number };
    const { items: seasons } = await admin.api.ok<{ items: Season[] }>("GET", "/admin/seasons");
    const season = seasons.find((s) => s.name === name)!;
    const plan = await admin.api.ok("POST", `/admin/seasons/${season.id}/preview`, { action: "activate" });
    await admin.api.ok("POST", `/admin/seasons/${season.id}/activate`, {
      version: plan.season.version,
      closesSeasonId: plan.closes?.id ?? null,
      reason: "escenario",
      confirmPhrase: plan.confirmPhrase,
      password,
    });

    // Campeonato desde la pantalla; su torneo, por la API.
    await go(admin.page, "#/championships");
    await admin.page.getByTestId("championship-name").fill(`Copa ${STAMP}`);
    await admin.page.getByTestId("championship-kind").selectOption("team");
    await admin.page.getByTestId("championship-save").click();
    await expect(admin.page.getByTestId("championships-panel")).toContainText(`Copa ${STAMP}`);
    const { id: tid } = await admin.api.ok<{ id: string }>("POST", "/tournaments", {
      name: `Jornada ${STAMP}`,
      format: "teams",
      mode: "team_deathmatch",
      rulesetId: "team-deathmatch-mvp",
      rules: { preset: "team_deathmatch", teamSize: 2 },
      mapPool: ["mvp-arena-01"],
    });
    type Cup = { id: string; name: string; version: number };
    const cups = await admin.api.ok<{ items: Cup[] }>("GET", "/championships");
    let cup = cups.items.find((c) => c.name === `Copa ${STAMP}`)!;
    cup = await put(admin, `/championships/${cup.id}/tournaments`, { version: cup.version, tournamentIds: [tid] });
    cup = await admin.api.ok("POST", `/championships/${cup.id}/state`, { version: cup.version, state: "active" });

    // Política de alineación, mapa secreto, memoria e inscripciones.
    await put(admin, `/tournaments/${tid}/roster-policy`, {
      version: 0,
      policy: {
        policy: "strategic",
        maxReserves: 1,
        lockMinutesBefore: 1,
        firstMatchAt: new Date(Date.now() + 8 * 60_000).toISOString(),
        reveal: "at_start",
      },
    });
    await put(admin, `/tournaments/${tid}/map-policy`, {
      version: 0,
      config: { schema: 1, policy: "fixed", fixedMapId: "mvp-arena-01", sidePolicy: "draw", secret: true },
    });
    const memory = await admin.api.ok("GET", `/tournaments/${tid}/memory-policy`);
    await put(admin, `/tournaments/${tid}/memory-policy`, {
      version: 0,
      policy: { ...memory.policy, enabled: true, start: "previous" },
    });
    for (const t of teams) {
      const members = t.bots.slice(0, 2).map((botId) => ({ botId, version: 1 }));
      await t.p.api.ok("POST", `/tournaments/${tid}/team-entries`, { teamId: t.id, members });
      const reserves = [{ botId: t.bots[2], version: 1 }];
      await put(t.p, `/tournaments/${tid}/teams/${t.id}/roster`, { version: 0, reserves });
    }
    await admin.api.ok("POST", `/tournaments/${tid}/actions/close-entries`, {});
    type Match = { matchId: string; battles?: { id: string }[] };
    const own = `/tournaments/${tid}/teams/${teams[0].id}/lineups`;
    await expect
      .poll(async () => (await red.api.ok<{ matches: Match[] }>("GET", own)).matches.length, { timeout: 60_000 })
      .toBe(1);
    const [{ matchId }] = (await red.api.ok<{ matches: Match[] }>("GET", own)).matches;

    const lineups = `#/lineups?tournament=${tid}&team=${teams[0].id}`;
    // Antes de empezar.
    await look(red, info, "alineacion-propia", lineups, `lineup-match-${matchId}`);
    await look(red, info, "mapas-y-salida", `#/tournaments/${tid}/maps`, "tournament-maps");
    await look(red, info, "formaciones-vacias", "#/formations", "formations-empty");
    await look(red, info, "memoria-vacia", "#/memory", "memory-empty");
    await look(admin, info, "temporadas", "#/seasons", "seasons-table");
    await look(admin, info, "perfiles-de-elo", "#/rating-profiles", "rating-profiles-page");
    await look(admin, info, "plantillas-de-reglas", "#/rule-templates", "rule-templates");

    // El capitán rojo mete a la reserva y el rival no lo ve en ninguna de sus pantallas.
    const starters = [teams[0].bots[2], teams[0].bots[1]].map((botId, i) => ({ slot: i + 1, botId, version: 1 }));
    await put(red, `${own}/${matchId}`, { version: 0, starters, reserves: [] });
    await visit(red.page, lineups);
    await expect(red.page.getByTestId(`lineup-match-${matchId}`)).toContainText(`Rojo-3-${STAMP}`);
    for (const hash of [`#/lineups?tournament=${tid}`, `#/tournaments/${tid}`, `#/tournaments/${tid}/maps`]) {
      await visit(blue.page, hash);
      expect(await mainText(blue.page), `el rival en ${hash}`).not.toContain(`Rojo-3-${STAMP}`);
    }

    // Se juega sola a su hora.
    const list = await admin.api.ok(`GET`, `/tournaments/${tid}/battles`);
    const [battle] = (Array.isArray(list) ? list : list.items) as { id: string }[];
    expect((await waitFinished(admin.api, battle.id, 900_000)).status).toBe("finished");
    await expect
      .poll(async () => (await admin.api.ok("GET", `/tournaments/${tid}`)).state, { timeout: 60_000 })
      .toBe("finished");

    // Después: lo que ve cualquiera, con y sin cuenta.
    await look(blue, info, "alineacion-revelada", `#/lineups?tournament=${tid}`, "public-lineups");
    await expect(blue.page.getByTestId("public-lineups")).toContainText(`Rojo-3-${STAMP}`);
    await look(red, info, "torneo-y-puntos", `#/tournaments/${tid}`, "tournament-rules");
    await look(red, info, "mapas-revelados", `#/tournaments/${tid}/maps`, "map-decisions");
    for (const scope of ["bot", "bot_version", "team"])
      await look(red, info, `elo-${scope}`, `#/ratings?scope=${scope}&mode=team_deathmatch`, "ratings-table");
    await look(admin, info, "campeonato-gestion", "#/championships", `championship-${cup.id}`);
    const visitor = await newPage(browser);
    await visitor.goto("/");
    const anonymous: Person = { ...red, page: visitor, problems: watchProblems(visitor) };
    await look(anonymous, info, "campeonato-publico", "#/championships", `championship-${cup.id}`);

    // Anular el resultado y decidir al campeón, desde la pantalla. Sin la final no sale ninguno: el que consta sigue,
    // provisional, hasta que el administrador lo confirma o elige a otro.
    const where = `#/tournaments/${tid}`;
    await look(admin, info, "anular-antes", `#/battles/${battle.id}`, "annul-battle");
    await admin.page.getByTestId("annul-open").click();
    await expect(admin.page.getByTestId("annul-champion")).toContainText("provisional");
    await admin.page.getByTestId("annul-reason").fill("prueba del escenario");
    await shots(admin, info, "anular-vista-previa");
    await confirmAction(admin.page, password);
    await look(admin, info, "batalla-anulada", `#/battles/${battle.id}`, "battle-annulled");
    await look(anonymous, info, "campeon-provisional-publico", where, "champion-status");
    await expect(visitor.getByTestId("champion-status")).toContainText("provisional");

    await look(admin, info, "campeon-provisional", where, "champion-review");
    await admin.page.getByTestId("champion-ratify").click();
    await admin.page.getByTestId("champion-reason").fill("prueba del escenario");
    await shots(admin, info, "campeon-ratificar");
    await confirmAction(admin.page, password);
    await expect(admin.page.getByTestId("champion-status")).toContainText("confirmado");

    await admin.page.getByTestId("champion-rectify").click();
    await admin.page.getByTestId("champion-choice").selectOption({ index: 1 });
    await admin.page.getByTestId("champion-reason").fill("prueba del escenario");
    await shots(admin, info, "campeon-rectificar");
    await confirmAction(admin.page, password);
    await expect(admin.page.getByTestId("champion-status")).toContainText("rectificado");
    await look(admin, info, "campeon-historial", where, "champion-history");
    await look(anonymous, info, "campeon-rectificado-publico", where, "champion-status");
    await expect(visitor.getByTestId("champion-status")).toContainText("rectificado");
    expect(await mainText(visitor)).not.toContain("prueba del escenario");

    for (const p of [admin, red, blue, anonymous]) expect(p.problems).toEqual([]);
  });
});
