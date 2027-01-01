/**
 * Tope de tamaño de los mensajes de un bot, con WebSocket y motor reales, en los dos servidores que los reciben: el del
 * sandbox (batallas con contenedores) y el propio del motor (simuladores).
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { loadRuleset } from "../../../packages/game-rules/index.js";
import { MAX_BOT_MESSAGE_BYTES } from "../../../packages/protocol/limits.js";
import { emptyArena, scoutLoadout } from "../../arena-engine/src/fixtures.js";
import { ProtocolServer } from "../../arena-engine/src/protocol-server.js";
import { Battle } from "../../arena-engine/src/sim/battle.js";
import { initPhysics } from "../../arena-engine/src/sim/physics.js";
import { SandboxHost } from "../../bot-manager/src/sandbox-host.js";

beforeAll(async () => {
  await initPhysics();
});
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

/** Juega una batalla. El bot 1 hace `onFirst` en su primera observación; el 2 responde siempre. */
async function play(kind: "sandbox" | "motor", onFirst: (ws: WebSocket, command: string) => void) {
  const battle = await Battle.create({
    battleId: "limite",
    seed: "limite",
    ruleset: loadRuleset("dm_practice@1", { timeLimitTicks: 300 }),
    map: emptyArena(),
    participants: [1, 2].map((n) => ({
      id: `veh_${n}`,
      botId: `bot_ws${n}`,
      team: n === 1 ? "red" : "blue",
      spec: scoutLoadout(),
    })),
  });
  let host: SandboxHost | null = null;
  if (kind === "sandbox") {
    host = await SandboxHost.start({ advertiseHost: "127.0.0.1", bindHost: "127.0.0.1", port: 0 });
    cleanup.push(() => host!.close());
  }
  const token = (n: number) => String(n).repeat(16);
  const server = new ProtocolServer({
    battle,
    catalogVersion: "mvp@1",
    expected: [1, 2].map((n) => ({ botId: `bot_ws${n}`, vehicleId: `veh_${n}`, battleToken: token(n) })),
    tickIntervalMs: 5,
    decisionDeadlineMs: 40,
    ...(host ? { wss: host.wss } : {}),
  });
  cleanup.push(() => server.stop());
  const port = host ? host.port : server.port;
  let seq = 0;
  const message = (type: string, payload: object, more: object = {}) =>
    JSON.stringify({ proto: "arena/1", type, seq: seq++, ...more, payload });
  const command = (tick: number) =>
    message("COMMAND", { forTick: tick + 3, move: { throttle: 0.5, steer: 0 } }, { tick: tick + 3 });
  const closed = [1, 2].map((n) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    cleanup.push(() => ws.terminate());
    let first = true;
    ws.on("open", () =>
      ws.send(
        message("HELLO", {
          botId: `bot_ws${n}`,
          botVersion: "1",
          sdk: { name: "custom", version: "1" },
          battleToken: token(n),
        }),
      ),
    );
    ws.on("message", (raw) => {
      const m = JSON.parse(String(raw));
      if (m.type !== "OBSERVATION") return;
      if (n === 1 && first) onFirst(ws, command(m.payload.tick));
      else if (ws.readyState === WebSocket.OPEN) ws.send(command(m.payload.tick));
      first = false;
    });
    const state: { code: number | null } = { code: null };
    ws.on("close", (code) => (state.code = code));
    ws.on("error", () => undefined);
    return state;
  });
  await server.whenAllConnected();
  server.start();
  const result = await server.waitForResult();
  return { result, codes: closed.map((c) => c.code), diagnostics: server.protocolDiagnostics() };
}
const padded = (text: string, bytes: number) => text + " ".repeat(bytes - Buffer.byteLength(text));

describe.each(["sandbox", "motor"] as const)("tope de mensaje · %s", (kind) => {
  it("por encima del tope se cierra sólo ese bot y se aplica la regla de desconexión de siempre", async () => {
    const over = await play(kind, (ws, command) => ws.send(padded(command, MAX_BOT_MESSAGE_BYTES + 1)));
    expect(over.codes).toEqual([1009, null]);
    const left = await play(kind, (ws) => ws.terminate());
    const outcome = (r: typeof over.result) => ({ winner: r.winner, disqualified: r.disqualified });
    expect(outcome(over.result)).toEqual(outcome(left.result));
    expect(over.result.winner).toBe("blue");
  }, 30_000);

  it("un mensaje del tamaño del tope se atiende como cualquier otro", async () => {
    const { result, codes, diagnostics } = await play(kind, (ws, command) =>
      ws.send(padded(command, MAX_BOT_MESSAGE_BYTES)),
    );
    expect(codes).toEqual([null, null]);
    expect(result.disqualified).toEqual([]);
    expect(diagnostics.veh_1.invalidJson + diagnostics.veh_1.invalidCommands).toBe(0);
  }, 30_000);
});
