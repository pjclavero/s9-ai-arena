/**
 * v1x:F · Memoria entre batallas: el MISMO guion que juega el SDK de Python
 * (sdks/shared-contract-tests/memory-scenario.json), contra el motor real.
 */
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ArenaBot, type Envelope, type WelcomePayload } from "../src/index.js";
import type { LocalMemory } from "../src/local-simulator.js";
import { startLocalBattle } from "./helpers.js";

const here = dirname(fileURLToPath(import.meta.url));
const scenario = JSON.parse(readFileSync(join(here, "../../shared-contract-tests/memory-scenario.json"), "utf8"));

class MemoryBot extends ArenaBot {
  override memorySchema: string | null = scenario.memorySchema;
  early: boolean | null = null;
  sent: boolean | null = null;
  messages: Envelope[] = [];
  constructor(private readonly saves: object) {
    super("bot_memoria1");
  }
  override onWelcome(_w: WelcomePayload) {
    this.early = this.saveMemory({ individual: { set: { antes: true } } });
  }
  override onShutdown() {
    this.sent = this.saveMemory(this.saves);
  }
  protected override debugOnSend(msg: Envelope) {
    this.messages.push(msg);
  }
}

async function play(bot: ArenaBot, memory?: Record<string, LocalMemory>) {
  const battle = await startLocalBattle({
    externalBots: [{ botId: "bot_memoria1", archetype: "scout" }],
    stubBots: [{ botId: "bot_opp01", archetype: "scout", kind: "idle" }],
    ticks: 30,
    seed: "memoria",
    ...(memory ? { memory } : {}),
  });
  try {
    await bot.run(`ws://127.0.0.1:${battle.port}`, battle.battleTokenFor.get("bot_memoria1")!);
    return await battle.waitForMemory();
  } finally {
    battle.free();
  }
}

describe("memoria entre batallas · SDK de JavaScript", () => {
  it("guion compartido con Python: recibe y deja exactamente lo mismo", async () => {
    let memory: Record<string, LocalMemory> = { bot_memoria1: scenario.start };
    for (const step of scenario.battles) {
      const bot = new MemoryBot(step.saves);
      memory = await play(bot, memory);
      const { individual, team } = bot.welcome!.memory!;
      expect({ individual, team }).toEqual(step.receives);
      expect([bot.early, bot.sent]).toEqual([false, true]);
      expect({ individual: memory.bot_memoria1.individual, team: memory.bot_memoria1.team }).toEqual(step.leaves);
    }
  }, 20_000);

  it("un bot que no declara memorySchema no recibe ni envía nada nuevo", async () => {
    const bot = new MemoryBot({ individual: { set: { a: 1 } } });
    bot.memorySchema = null;
    expect(await play(bot, { bot_memoria1: {} })).toEqual({ bot_memoria1: {} });
    expect(bot.welcome).not.toHaveProperty("memory");
    expect(bot.sent).toBe(false);
    const hello = bot.messages.find((m) => m.type === "HELLO")!;
    expect(Object.keys(hello.payload).sort()).toEqual(["battleToken", "botId", "botVersion", "sdk"]);
  }, 20_000);

  it("una aportación rechazada dice por qué y deja la memoria como estaba", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const saves = { individual: { set: JSON.parse('{"__proto__":1}') } };
    const before = { bot_memoria1: { memorySchema: scenario.memorySchema, individual: { a: 1 } } };
    expect(await play(new MemoryBot(saves), before)).toEqual(before);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("bot_memoria1"));
    warn.mockRestore();
  }, 20_000);

  it("una etiqueta mal escrita o un NaN fallan en el bot, no en silencio", () => {
    const bot = new MemoryBot({});
    bot.memorySchema = "con espacios";
    expect(() => bot.run("ws://127.0.0.1:1", "x")).toThrow(/memorySchema/);
    Object.assign(bot, { ws: { send: () => undefined }, canSaveMemory: true });
    expect(() => bot.saveMemory({ individual: { set: { a: Number.NaN } } })).toThrow(/NaN/);
  });
});
