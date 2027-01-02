// @vitest-environment jsdom
/**
 * UX-D · D1/D3/UX-06 · Detalle de batalla (#/battles/<id>) y lista con nombres.
 *
 * Antes `#/battles/<id>` era 404, la lista enseñaba UUIDs recortados y las
 * estadísticas y el diagnóstico sólo existían en la API. Mockea `fetch` con las
 * formas REALES de la API de UX-D (GET /battles/{id}, /stats, /audit).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { BattleDetailPage } from "../src/pages/BattleDetailPage.js";
import { BattlesPage } from "../src/pages/BattlesPage.js";
import { matchPanelRoute } from "../src/App.js";

const ID = "6953a070-0a7f-4b40-887b-ad2c1155acf1";
const MINE = "5cdd6306-b901-4b52-b691-3753702c0c36";
const RIVAL = "4ae23dac-d09f-49b2-a31a-8e446e5ca666";

const BATTLE = {
  id: ID,
  status: "finished",
  official: false,
  mode: "deathmatch",
  mapId: "mvp-arena-02",
  mapName: "Arena de pruebas 2",
  mapVersion: 1,
  participants: [
    {
      botId: MINE,
      botName: "Tanque Rojo",
      version: 3,
      team: "red",
      outcome: "win",
      diagnosticsVisible: true,
      cpuMs: 2148,
    },
    {
      botId: RIVAL,
      botName: "Muro Azul",
      version: 1,
      team: "blue",
      outcome: "disqualified",
      diagnosticsVisible: false,
      cpuMs: null,
    },
  ],
  result: {
    schema: "battle-result/v1",
    winner: "red",
    ticks: 9000,
    score: { red: 1, blue: 0 },
    disqualified: [RIVAL],
    endReason: "completed",
    agents: "container",
  },
  failureKind: "none",
  replayAvailable: true,
};

const STAT = (team: string, extra: Record<string, unknown> = {}) => ({
  team,
  damageDealt: 120,
  damageTaken: 30,
  shotsFired: 10,
  shotsHit: 4,
  accuracy: 0.4,
  kills: 1,
  died: false,
  survivedTicks: 9000,
  flagCaptures: 0,
  flagsTaken: 0,
  minesDeployed: 0,
  minesTriggered: 0,
  decisionTimeouts: 2,
  distanceM: 412.7,
  disqualified: false,
  perModule: {
    drive: {
      moduleId: "movement.tracks@1",
      usesKind: "move_commands",
      uses: 120,
      rejections: 0,
      damageDealt: 0,
      finalState: "operational",
    },
    power: {
      moduleId: "power.generator@1",
      usesKind: "passive",
      uses: 0,
      rejections: 0,
      damageDealt: 0,
      finalState: "operational",
    },
    turret_main: {
      moduleId: "weapon.cannon@1",
      usesKind: "shots",
      uses: 10,
      rejections: 5,
      damageDealt: 120,
      finalState: "operational",
    },
  },
  ...extra,
});

const STATS_READY = {
  battleId: ID,
  status: "ready",
  perBot: { [MINE]: STAT("red"), [RIVAL]: STAT("blue", { disqualified: true }) },
  diagnostics: {
    [MINE]: {
      botId: MINE,
      botName: "Tanque Rojo",
      version: 3,
      measured: true,
      startup: { ok: true },
      hello: { ok: true, tick: 0, reconnects: 0 },
      decisions: 280,
      decisionTimeouts: 2,
      maxConsecutiveTimeouts: 20,
      disqualified: false,
      disqualifiedReason: null,
      commands: {
        received: 290,
        invalid: 7,
        firstInvalidReason: "/move/throttle maximum",
        invalidJson: 0,
        late: 3,
        wrongTick: 0,
        extra: 0,
      },
      rejectionsByReason: { cooldown: 5, no_ammo: 1 },
      disconnectedAtTick: null,
      container: null,
      cpuMs: 2148,
    },
  },
};

function json(body: unknown, status = 200) {
  return Promise.resolve(
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
  );
}

function mockApi(routes: Record<string, () => Promise<Response>>) {
  const urls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((u: string | URL) => {
      const url = String(u).replace(/^\/api\/v1/, "");
      urls.push(url);
      const hit = routes[url];
      return hit ? hit() : json({ error: "not_found", message: "Ruta no encontrada" }, 404);
    }) as unknown as typeof fetch,
  );
  return urls;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("UX-D · ruta #/battles/<id>", () => {
  it("un UUID abre el detalle; basura y la lista siguen como estaban", () => {
    expect(matchPanelRoute(`#/battles/${ID}`)).toEqual({ kind: "battle", id: ID });
    expect(matchPanelRoute(`#/battles/${ID}?x=1`)).toEqual({ kind: "battle", id: ID });
    expect(matchPanelRoute("#/battles/basura")).toBeNull();
    expect(matchPanelRoute("#/battles")).toEqual({ kind: "battles", botFilter: undefined });
    expect(matchPanelRoute("#/battles/new")).toEqual({ kind: "battle-new" });
  });
});

describe("UX-D · D1 resultado claro", () => {
  it("ganador con nombre y versión, marcador, duración, mapa, modo, versiones y enlace al replay; ni UUIDs ni veh_", async () => {
    mockApi({
      [`/battles/${ID}`]: () => json(BATTLE),
      [`/battles/${ID}/stats`]: () => json(STATS_READY),
      [`/battles/${ID}/audit`]: () =>
        json({
          versions: {
            engine: "e2@1.4.0",
            physics: "rapier2d-compat@0.19.3",
            rules: "dm_mvp@1",
            catalog: "mvp@1",
            protocol: "arena/1",
          },
        }),
    });
    render(<BattleDetailPage id={ID} />);
    const winner = await screen.findByTestId("battle-winner");
    // UX-F (DEF-R6) · rojo/azul como en el selector de «Nueva batalla», no el código del motor.
    expect(winner.textContent).toContain("gana rojo (Tanque Rojo v3)");
    expect(winner.textContent).toContain("rojo: 1 · azul: 0");
    expect(winner.textContent).not.toMatch(/\b(red|blue)\b/);
    const teamCells = screen.getAllByTestId("participant-row").map((r) => r.textContent ?? "");
    expect(teamCells[0]).toContain("rojo");
    expect(teamCells[1]).toContain("azul");
    expect(screen.getByTestId("battle-duration").textContent).toBe("5:00 de partida (9000 ticks a 30/s)");
    const facts = screen.getByTestId("battle-facts").textContent ?? "";
    expect(facts).toContain("todos contra todos");
    expect(facts).toContain("Arena de pruebas 2 (versión 1)");
    expect((await screen.findByTestId("battle-versions")).textContent).toContain("motor e2@1.4.0");
    const rows = screen.getAllByTestId("participant-row").map((r) => r.textContent);
    expect(rows[0]).toContain("Tanque Rojo");
    expect(rows[0]).toContain("v3");
    expect(rows[1]).toContain("Muro Azul");
    expect(rows[1]).toContain("descalificado");
    expect((screen.getByTestId("battle-replay-link") as HTMLAnchorElement).getAttribute("href")).toBe(
      `#/replay/${ID}?t=0`,
    );

    const text = screen.getByTestId("battle-detail").textContent ?? "";
    expect(text).not.toContain(MINE.slice(0, 8));
    expect(text).not.toContain(RIVAL.slice(0, 8));
    expect(text).not.toMatch(/veh_\d|undefined|null|\[object Object\]/);
  });
});

describe("[WEB_ENS_BATALLA] práctica con catálogo de ensayo", () => {
  const CATALOG = "aaaaaaaa-0000-4000-8000-000000000001";
  const versions = { versions: { engine: "e2@1.4.0", catalog: `trial.${CATALOG}@2` } };
  const supplies = [{ resource: "fuel.x@1", name: "Combustible de ensayo", unit: "L", start: 90, end: 61.25 }];

  it("la variante sale por su nombre, y las existencias propias, al salir y al final", async () => {
    mockApi({
      [`/battles/${ID}`]: () => json({ ...BATTLE, trialCatalogName: "Mi variante" }),
      [`/battles/${ID}/stats`]: () =>
        json({ ...STATS_READY, perBot: { [MINE]: STAT("red", { supplies }), [RIVAL]: STAT("blue") } }),
      [`/battles/${ID}/audit`]: () => json(versions),
    });
    render(<BattleDetailPage id={ID} />);
    await screen.findByText(/catálogo de ensayo «Mi variante», versión 2/);
    expect(screen.getByTestId("battle-versions").textContent).not.toContain("trial.");
    const rows = within(await screen.findByTestId("battle-supplies")).getAllByRole("row");
    expect(rows).toHaveLength(2);
    expect([...rows[1].children].slice(1).map((c) => c.textContent)).toEqual([
      "Combustible de ensayo",
      "90 L",
      "61,3 L",
    ]);
  });

  it("quien no puede leer la variante ve sólo la versión, sin su identificador ni una petición que falle", async () => {
    const urls = mockApi({
      [`/battles/${ID}`]: () => json(BATTLE),
      [`/battles/${ID}/stats`]: () => json(STATS_READY),
      [`/battles/${ID}/audit`]: () => json(versions),
    });
    render(<BattleDetailPage id={ID} />);
    expect((await screen.findByTestId("battle-versions")).textContent).toBe(
      "motor e2@1.4.0 · catálogo de ensayo, versión 2",
    );
    await screen.findAllByTestId("stats-row");
    expect(screen.queryByTestId("battle-supplies")).toBeNull();
    expect(urls.filter((u) => u.includes("/trial/"))).toEqual([]);
  });
});

describe("UX-D · D3 estadísticas en la web", () => {
  it("disparos, aciertos, precisión, daño, bajas, supervivencia, recorrido, timeouts y uso de módulos con QUÉ mide", async () => {
    mockApi({
      [`/battles/${ID}`]: () => json(BATTLE),
      [`/battles/${ID}/stats`]: () => json(STATS_READY),
      [`/battles/${ID}/audit`]: () => json({}),
    });
    render(<BattleDetailPage id={ID} />);
    const rows = await screen.findAllByTestId("stats-row");
    const cells = within(rows[0])
      .getAllByRole("cell")
      .map((c) => c.textContent);
    expect(cells).toEqual(["Tanque Rojo v3", "10", "4", "40 %", "120", "30", "1", "sobrevivió", "413 m", "2", "—"]);
    const usage = screen.getAllByTestId("module-usage")[0].textContent ?? "";
    expect(usage).toContain("120 órdenes de movimiento"); // antes drive.uses = 0 siempre
    expect(usage).toContain("pasivo (actúa solo)");
    expect(usage).toContain("10 disparos");
  });

  it("TD-065 · stats aún no escritas: «calculando», nunca una tabla vacía", async () => {
    mockApi({
      [`/battles/${ID}`]: () => json(BATTLE),
      [`/battles/${ID}/stats`]: () => json({ battleId: ID, status: "pending", perBot: {}, diagnostics: {} }),
      [`/battles/${ID}/audit`]: () => json({}),
    });
    render(<BattleDetailPage id={ID} />);
    expect((await screen.findByTestId("stats-pending")).textContent).toMatch(/Calculando estadísticas/);
    expect(screen.queryByTestId("battle-stats")).toBeNull();
  });
});

describe("#264 · la semilla se enseña al terminar y, hasta entonces, se explica por qué no", () => {
  const COMMIT = "c".repeat(64);
  const show = async (battle: Record<string, unknown>, audit: Record<string, unknown>) => {
    mockApi({
      [`/battles/${ID}`]: () => json({ ...BATTLE, ...battle }),
      [`/battles/${ID}/stats`]: () => json({ battleId: ID, status: "unavailable", perBot: {}, diagnostics: {} }),
      [`/battles/${ID}/audit`]: () => json(audit),
    });
    render(<BattleDetailPage id={ID} />);
    return (await screen.findByTestId("battle-seed")).textContent ?? "";
  };

  it("SEED264_WEB_LIVE · en cola o en curso: dice cuándo se verá, con el compromiso si lo hay", async () => {
    expect(await show({ status: "scheduled", result: undefined }, {})).toBe(
      "se mostrará cuando termine la batalla, para que nadie la conozca antes",
    );
    cleanup();
    const text = await show({ status: "running", result: undefined }, { seedCommitment: COMMIT });
    expect(text).toContain("se mostrará cuando termine la batalla");
    expect(text).toContain(`compromiso del torneo: ${COMMIT}`);
    expect(text).not.toContain("la prueba se publicará");
  });

  it("SEED264_WEB_PROOF · terminada con el torneo en juego: la semilla y por qué falta la prueba", async () => {
    const text = await show({}, { seed: "abc123", seedCommitment: COMMIT });
    expect(text).toContain("abc123");
    expect(text).toContain("la prueba se publicará al terminar el torneo");
    cleanup();
    const all = await show({}, { seed: "abc123", seedCommitment: COMMIT, seedRevealProof: "{}" });
    expect(all).toContain("abc123");
    expect(all).not.toContain("la prueba se publicará");
  });

  it("SEED264_WEB_NONE · una batalla antigua sin semilla registrada no promete enseñarla", async () => {
    expect(await show({}, {})).toBe("no se registró en esta batalla");
  });

  it("SEED264_WEB_REFRESH · al terminar, la página vuelve a pedir la auditoría y enseña la semilla sin recargar", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let over = false;
      mockApi({
        [`/battles/${ID}`]: () => json(over ? BATTLE : { ...BATTLE, status: "running", result: undefined }),
        [`/battles/${ID}/stats`]: () => json({ battleId: ID, status: "unavailable", perBot: {}, diagnostics: {} }),
        [`/battles/${ID}/audit`]: () => json(over ? { seed: "abc123" } : {}),
      });
      render(<BattleDetailPage id={ID} />);
      expect((await screen.findByTestId("battle-seed")).textContent).toContain("se mostrará cuando termine");
      over = true;
      await vi.advanceTimersByTimeAsync(5_100);
      await waitFor(() => expect(screen.getByTestId("battle-seed").textContent).toBe("abc123"));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("UX-06 · diagnóstico de TUS bots", () => {
  it("se ve el del bot propio con motivos legibles; no aparece sección para el rival", async () => {
    mockApi({
      [`/battles/${ID}`]: () => json(BATTLE),
      [`/battles/${ID}/stats`]: () => json(STATS_READY),
      [`/battles/${ID}/audit`]: () => json({}),
    });
    render(<BattleDetailPage id={ID} />);
    const diags = await screen.findAllByTestId("bot-diagnostics");
    expect(diags.length).toBe(1);
    expect(diags[0].getAttribute("data-bot-id")).toBe(MINE);
    const problems = within(diags[0]).getByTestId("diagnostics-problems").textContent ?? "";
    expect(problems).toContain("7 COMMAND con forma inválida descartados (primero: /move/throttle maximum)");
    expect(within(diags[0]).getByTestId("diagnostics-rejections").textContent).toBe(
      "arma en enfriamiento (cadencia): 5 · sin munición: 1",
    );
    const text = diags[0].textContent ?? "";
    expect(text).toContain("se descalifica con 20 seguidos");
    expect(text).toContain("2148 ms");
    expect(text).not.toMatch(/seccomp|proxy|token|\/data\//i);
  });

  it("descalificado por no arrancar: lo dice en palabras", async () => {
    mockApi({
      [`/battles/${ID}`]: () => json(BATTLE),
      [`/battles/${ID}/stats`]: () =>
        json({
          battleId: ID,
          status: "unavailable",
          perBot: {},
          diagnostics: {
            [MINE]: {
              ...STATS_READY.diagnostics[MINE],
              startup: { ok: false, reason: "bot_execution_timeout" },
              hello: null,
              commands: null,
              decisions: null,
              decisionTimeouts: null,
              rejectionsByReason: null,
              disqualified: true,
              disqualifiedReason: "bot_execution_timeout",
            },
          },
        }),
      [`/battles/${ID}/audit`]: () => json({}),
    });
    render(<BattleDetailPage id={ID} />);
    const problems = (await screen.findByTestId("diagnostics-problems")).textContent ?? "";
    expect(problems).toContain("No arrancó: no llegó a conectarse (HELLO) dentro del plazo de arranque.");
    expect(problems).toContain("Descalificado:");
    expect(screen.getByTestId("stats-unavailable")).toBeTruthy();
  });
});

describe("UX-F (DEF-R4) · versión publicada sin hook", () => {
  it("jugó con aviso: el dueño lee que su vN no implementa on_observation", async () => {
    mockApi({
      [`/battles/${ID}`]: () => json(BATTLE),
      [`/battles/${ID}/stats`]: () =>
        json({
          ...STATS_READY,
          diagnostics: {
            [MINE]: { ...STATS_READY.diagnostics[MINE], startup: { ok: true, warning: "hook_missing" } },
          },
        }),
      [`/battles/${ID}/audit`]: () => json({}),
    });
    render(<BattleDetailPage id={ID} />);
    const problems = (await screen.findByTestId("diagnostics-problems")).textContent ?? "";
    expect(problems).toContain("Tu versión publicada v3 no implementa on_observation");
    expect(problems).toContain("tu código no decide nada");
    expect(screen.getByTestId("bot-diagnostics").textContent).toContain("arrancó, pero sin hook");
  });

  it("rechazada por el hook: el motivo es el hook, no «el proceso falló al arrancar»", async () => {
    mockApi({
      [`/battles/${ID}`]: () => json(BATTLE),
      [`/battles/${ID}/stats`]: () =>
        json({
          battleId: ID,
          status: "unavailable",
          perBot: {},
          diagnostics: {
            [MINE]: {
              ...STATS_READY.diagnostics[MINE],
              startup: { ok: false, reason: "hook_missing" },
              disqualified: true,
              disqualifiedReason: "hook_missing",
            },
          },
        }),
      [`/battles/${ID}/audit`]: () => json({}),
    });
    render(<BattleDetailPage id={ID} />);
    const problems = (await screen.findByTestId("diagnostics-problems")).textContent ?? "";
    expect(problems).toContain("No arrancó: tu clase no implementa on_observation");
    expect(problems).not.toContain("el proceso del bot falló al arrancar");
  });
});

describe("UX-D · permiso incorrecto", () => {
  it("una batalla ajena o inexistente: error visible de «no encontrado», sin datos", async () => {
    mockApi({
      [`/battles/${ID}`]: () => json({ error: "not_found", message: "Batalla no encontrada" }, 404),
      [`/battles/${ID}/stats`]: () => json({ error: "not_found", message: "Batalla no encontrada" }, 404),
      [`/battles/${ID}/audit`]: () => json({ error: "not_found", message: "Batalla no encontrada" }, 404),
    });
    render(<BattleDetailPage id={ID} />);
    const alert = await screen.findByRole("alert");
    expect(alert.getAttribute("data-error-kind")).toBe("notFound");
    expect(screen.queryByTestId("battle-winner")).toBeNull();
  });
});

describe("UX-D · las batallas de un torneo se nombran por bot, no por UUID", () => {
  it("TournamentDetailPage usa botName y versión", async () => {
    const { TournamentDetailPage } = await import("../src/pages/TournamentDetailPage.js");
    mockApi({
      "/tournaments/t1": () =>
        json({ id: "t1", name: "Copa", format: "league", mode: "deathmatch", state: "running", entryCount: 2 }),
      "/tournaments/t1/battles": () => json({ items: [{ ...BATTLE, round: 1 }] }),
      "/bots?ownerId=u1": () => json({ items: [] }),
    });
    render(
      <TournamentDetailPage
        id="t1"
        me={{ id: "u1", displayName: "u", email: "u@x.invalid", roles: ["user"], twoFactorEnabled: false }}
      />,
    );
    expect((await screen.findAllByText(/Tanque Rojo v3 vs Muro Azul v1/)).length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toContain(MINE.slice(0, 8));
  });
});

describe("UX-D · lista de batallas con nombres y enlace al detalle", () => {
  it("participantes por nombre y versión, mapa por nombre, modo en palabras", async () => {
    mockApi({ "/battles": () => json({ items: [BATTLE] }) });
    render(<BattlesPage />);
    const link = (await screen.findByTestId("battle-detail-link")) as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe(`#/battles/${ID}`);
    expect(link.textContent).toBe("Tanque Rojo v3 (rojo) vs Muro Azul v1 (azul)");
    const row = screen.getByTestId("battle-row");
    expect(row.textContent).toContain("Arena de pruebas 2");
    expect(row.textContent).toContain("todos contra todos");
    expect(within(row).getByTestId("battle-outcome").textContent).toContain("gana rojo (Tanque Rojo v3)");
    expect(row.textContent).not.toContain(MINE.slice(0, 8));
  });
});

describe("UX-R · batalla en curso anunciada con LiveStatus", () => {
  it("en curso: región viva (role=status, aria-live=polite) con aria-busy mientras no hay resultado", async () => {
    mockApi({
      [`/battles/${ID}`]: () => json({ ...BATTLE, status: "running", result: undefined, finishedAt: undefined }),
      [`/battles/${ID}/stats`]: () => json({ battleId: ID, status: "pending", perBot: {}, diagnostics: {} }),
      [`/battles/${ID}/audit`]: () => json({}),
    });
    render(<BattleDetailPage id={ID} />);
    const note = await screen.findByTestId("battle-live-note");
    expect(note.getAttribute("role")).toBe("status");
    expect(note.getAttribute("aria-live")).toBe("polite");
    expect(note.getAttribute("aria-busy")).toBe("true");
    expect(note.textContent).toMatch(/En curso/);
  });

  it("la columna del lado del campo se llama «Bando» (no es un equipo de «Equipos»)", async () => {
    mockApi({
      [`/battles/${ID}`]: () => json(BATTLE),
      [`/battles/${ID}/stats`]: () => json({ battleId: ID, status: "pending", perBot: {}, diagnostics: {} }),
      [`/battles/${ID}/audit`]: () => json({}),
    });
    render(<BattleDetailPage id={ID} />);
    const table = await screen.findByTestId("battle-participants");
    const headers = within(table)
      .getAllByRole("columnheader")
      .map((h) => h.textContent);
    expect(headers).toContain("Bando");
    expect(headers).not.toContain("Equipo");
  });
});
