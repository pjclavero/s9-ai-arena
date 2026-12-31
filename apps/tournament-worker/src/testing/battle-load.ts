/**
 * SÓLO TESTS / MEDIDAS · batallas LARGAS por el camino real del worker, en un proceso aparte.
 *
 * El fallo original de captura de bandera (22-nov-2026) sólo se veía con las tres cosas a la vez: una 4v4 sin
 * capturas hasta el límite técnico (9000 + 36 000 ticks), el `run_battle` REAL (motor, grabación, cierre en la BD
 * y estadísticas) y un heap de V8 con tope. Por eso se ejecuta como proceso hijo con `--max-old-space-size`:
 *
 *   node --max-old-space-size=160 --import tsx apps/tournament-worker/src/testing/battle-load.ts '{"mode":"ctf"}'
 *
 * Escribe UNA línea `RESULT {json}` y sale con 0; si V8 agota el heap, el proceso muere sin escribirla. Los bots
 * son agentes en proceso (sin Docker ni protocolo): la memoria de la conexión con los contenedores no está aquí.
 */
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { engineRulesetFor, RULES_PRESETS } from "../../../../packages/game-rules/battle-rules.js";
import { startTestDb } from "../../../api/src/testing/test-db.js";
import { seedDev } from "../../../api/src/db/seeds/dev.js";
import type { BotAgent } from "../../../arena-engine/src/sim/battle.js";
import { HunterBot, IdleBot, SeekBot } from "../../../arena-engine/src/stubs.js";
import { verifyRecipePath } from "../../../replay-service/src/recipe-verify.js";
import {
  inProcessAgents,
  makeDefaultHandlers,
  type AgentDriver,
  type EngineExecutorOptions,
} from "../engine-executor.js";
import { createPublishedBot } from "./fixtures.js";

export interface LoadOptions {
  mode: "ctf" | "tdm";
  /** Bots por equipo. */
  teamSize?: number;
  /** Batallas SIMULTÁNEAS en el mismo proceso. */
  battles?: number;
  /**
   * `fighter` deambula disparando sin parar y se detiene si coge la bandera (nunca captura); `runner` captura con
   * el primer bot rojo y el resto quieto.
   */
  bots?: "fighter" | "runner";
  /** Límite de tiempo reglamentario; por defecto, el del conjunto oficial del modo. */
  timeLimitTicks?: number;
}

export interface LoadBattleResult {
  status: string;
  failureKind: string;
  winner: string | null;
  endReason: string;
  ticks: number;
  score: Record<string, number>;
  /** De arrancar la carga al cierre en la BD, y de ahí al final de sus estadísticas. */
  battleMs: number;
  statsMs: number;
  statsRows: number;
  flagCaptures: number;
  shotsFired: number;
  /** La grabación publicada, vuelta a simular, da el mismo resultado y los mismos hashes. */
  replayVerified: boolean;
}

export interface LoadResult {
  heapStartMb: number;
  heapPeakMb: number;
  rssStartMb: number;
  rssPeakMb: number;
  /** Mayor hueco (ms) sin atender el bucle de eventos, antes y después de cerrarse la primera batalla. */
  maxGapBattleMs: number;
  maxGapStatsMs: number;
  /** Lo que ocupan en disco las grabaciones de TODAS las batallas. */
  replaysMb: number;
  battles: LoadBattleResult[];
}

/** Deambula como HunterBot y dispara SIEMPRE, con la torreta girando. Con la bandera encima se para: no captura. */
class Fighter implements BotAgent {
  private readonly hunter: HunterBot;

  constructor(readonly botId: string) {
    this.hunter = new HunterBot(botId);
  }

  decide(obs: any): any {
    const { x, y } = obs.self.position;
    const angle = obs.tick * 0.02;
    return {
      ...this.hunter.decide(obs),
      ...(obs.self.carryingFlag ? { move: { throttle: 0, steer: 0 } } : {}),
      turret: { targetPoint: { x: x + 20 * Math.cos(angle), y: y + 20 * Math.sin(angle) } },
      fire: ["turret_main"],
    };
  }
}

/** Lleva la bandera azul a la base roja rodeando el muro central de `mvp-arena-02` por el lado norte. */
class CtfRunner implements BotAgent {
  private static readonly ROUTE = [
    { x: 20, y: 40 },
    { x: 30, y: 75.5 },
    { x: 90, y: 75.5 },
    { x: 100, y: 40 },
    { x: 112, y: 40 },
  ];
  private route = [...CtfRunner.ROUTE];
  private carrying = false;
  private readonly seek: SeekBot;

  constructor(readonly botId: string) {
    this.seek = new SeekBot(botId, this.route[0]);
  }

  decide(obs: any): any {
    const carrying = Boolean(obs.self.carryingFlag);
    if (carrying !== this.carrying) {
      this.carrying = carrying;
      const out = CtfRunner.ROUTE;
      this.route = carrying ? [...out.slice(0, -1).reverse(), { x: 8, y: 40 }] : [...out];
    }
    const next = this.route[0];
    if (this.route.length > 1 && Math.hypot(next.x - obs.self.position.x, next.y - obs.self.position.y) < 3) {
      this.route.shift();
    }
    this.seek.setTarget(this.route[0]);
    return this.seek.decide(obs);
  }
}

const mb = (b: number) => Math.round(b / 104857.6) / 10;

/** `extra` y `agents` permiten medir lo mismo con otro transporte o con el espectador enganchado. */
export async function runLoad(
  o: LoadOptions,
  extra: Partial<EngineExecutorOptions> = {},
  agents?: AgentDriver,
): Promise<LoadResult> {
  const teamSize = o.teamSize ?? 4;
  const presetId = o.mode === "ctf" ? "ctf" : "team_deathmatch";
  const preset = RULES_PRESETS.find((p) => p.id === presetId);
  if (!preset) throw new Error(`preset ${presetId} inexistente`);
  // Las MISMAS reglas que crea la plataforma (la prórroga de CTF incluida), no las del catálogo del motor.
  const rulesetId = o.mode === "ctf" ? "ctf_mvp@1" : "tdm_mvp@1";
  const ruleset = engineRulesetFor({ ...preset.params, teamSize } as never, rulesetId);
  const h = await startTestDb();
  const replaysDir = mkdtempSync(join(tmpdir(), "battle-load-"));
  try {
    await seedDev(h.db);
    const n = o.battles ?? 1;
    const ids: string[] = [];
    let runner = "";
    for (let b = 0; b < n; b++) {
      const [row] = await h
        .db("battles")
        .insert({
          status: "scheduled",
          official: false,
          mode: ruleset.mode,
          ruleset_id: o.mode === "ctf" ? "capture-the-flag-mvp" : "team-deathmatch-mvp",
          map_id: "mvp-arena-02",
          map_version: 1,
          seed: `load-${b}`,
        })
        .returning("id");
      ids.push(row.id as string);
      for (let i = 0; i < teamSize * 2; i++) {
        const bot = await createPublishedBot(h.db, `load-${b}-${i}`);
        if (b === 0 && i === 0) runner = bot.botId;
        await h
          .db("participants")
          .insert({ battle_id: row.id, bot_id: bot.botId, version: 1, team: i < teamSize ? "red" : "blue" });
      }
    }
    const agentFor = (botId: string): BotAgent =>
      o.bots === "runner" ? (botId === runner ? new CtfRunner(botId) : new IdleBot(botId)) : new Fighter(botId);
    const wired = await makeDefaultHandlers({
      db: h.db,
      agents: agents ?? inProcessAgents((botId) => agentFor(botId)),
      rulesetOverrides: { ...ruleset, ...(o.timeLimitTicks ? { timeLimitTicks: o.timeLimitTicks } : {}) },
      replaysDir,
      ...extra,
    });

    const start = process.memoryUsage();
    let heapPeak = start.heapUsed;
    let rssPeak = start.rss;
    const gaps: { at: number; ms: number }[] = [];
    let last = Date.now();
    const sampler = setInterval(() => {
      const now = Date.now();
      if (now - last > 40) gaps.push({ at: now, ms: now - last - 20 });
      last = now;
      const m = process.memoryUsage();
      heapPeak = Math.max(heapPeak, m.heapUsed);
      rssPeak = Math.max(rssPeak, m.rss);
    }, 20);

    const t0 = Date.now();
    const ends = await Promise.all(
      ids.map(async (battleId, i) => {
        const job = { id: undefined, payload: { battleId }, attempts: i };
        await wired.handlers.run_battle(job as never, { db: h.db, workerId: `load-${i}` } as never);
        return Date.now();
      }),
    );
    clearInterval(sampler);

    const battles: LoadBattleResult[] = [];
    let firstClose = Infinity;
    for (const [i, id] of ids.entries()) {
      const b = await h.db("battles").where({ id }).first();
      const rows = await h.db("battle_stats").where({ battle_id: id });
      const closed = new Date(b.finished_at).getTime();
      firstClose = Math.min(firstClose, closed);
      battles.push({
        status: b.status,
        failureKind: b.failure_kind,
        winner: b.result.winner,
        endReason: b.result.endReason,
        ticks: b.result.ticks,
        score: b.result.score,
        battleMs: closed - t0,
        statsMs: ends[i] - closed,
        statsRows: rows.length,
        flagCaptures: rows.reduce((a: number, r: any) => a + Number(r.stats.flagCaptures ?? 0), 0),
        shotsFired: rows.reduce((a: number, r: any) => a + Number(r.stats.shotsFired ?? 0), 0),
        replayVerified: (await verifyRecipePath(b.replay_ref)).verification.matches,
      });
    }
    const files = readdirSync(replaysDir, { withFileTypes: true }).filter((f) => f.isFile());
    const replayBytes = files.reduce((a, f) => a + statSync(join(replaysDir, f.name)).size, 0);
    // `finished_at` es la hora de INICIO de la transacción de cierre: un hueco posterior es de las estadísticas.
    const maxGap = (f: (g: { at: number }) => boolean) => Math.max(0, ...gaps.filter(f).map((g) => g.ms));
    return {
      heapStartMb: mb(start.heapUsed),
      heapPeakMb: mb(heapPeak),
      rssStartMb: mb(start.rss),
      rssPeakMb: mb(rssPeak),
      maxGapBattleMs: maxGap((g) => g.at <= firstClose),
      maxGapStatsMs: maxGap((g) => g.at > firstClose),
      replaysMb: Math.round(replayBytes / 10485.76) / 100,
      battles,
    };
  } finally {
    rmSync(replaysDir, { recursive: true, force: true });
    await h.stop();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await runLoad(JSON.parse(process.argv[2] ?? "{}") as LoadOptions);
  process.stdout.write(`RESULT ${JSON.stringify(result)}\n`, () => process.exit(0));
}
