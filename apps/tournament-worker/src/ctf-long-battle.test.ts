/**
 * V1-CTF · una captura de bandera ENTERA por el camino real del worker, con el heap acotado.
 *
 * Fallo original (22-nov-2026): una CTF empatada dura hasta 45 000 ticks (5 min + 20 min de prórroga), cinco veces
 * más que un combate; el motor guardaba el replay entero en memoria y lo copiaba al cerrar, así que el worker moría
 * por agotar el heap, la cola devolvía la batalla y volvía a morir. Una batalla corta no lo enseña. Aquí se juega
 * la larga, 4v4 y con las reglas de la plataforma, en un proceso con menos heap del que aquel código necesitaba
 * para UNA sola. Usa `startTestDb` (PostgreSQL embebido) dentro del proceso hijo: battle-load.ts.
 */
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { REPO_ROOT } from "./testing/fixtures.js";
import type { LoadOptions, LoadResult } from "./testing/battle-load.js";

const LOAD = join(dirname(fileURLToPath(import.meta.url)), "testing", "battle-load.ts");
/** Tope de heap del hijo. El del worker en el Compose es 640. */
const HEAP_MB = 128;
/** 9000 reglamentarios + 36 000 de prórroga (ADR-022). */
const FULL_CTF_TICKS = 45_000;

function play(o: LoadOptions): LoadResult {
  const r = spawnSync(
    process.execPath,
    [`--max-old-space-size=${HEAP_MB}`, "--import", "tsx", LOAD, JSON.stringify(o)],
    { cwd: REPO_ROOT, encoding: "utf8", timeout: 400_000, maxBuffer: 64 * 1024 * 1024 },
  );
  const line = r.stdout.split("\n").find((l) => l.startsWith("RESULT "));
  if (r.status !== 0 || !line) {
    throw new Error(`la batalla no terminó (salida ${r.status}, señal ${r.signal}):\n${r.stderr.slice(-3000)}`);
  }
  return JSON.parse(line.slice("RESULT ".length)) as LoadResult;
}

describe("V1-CTF · captura de bandera 4v4 completa con el heap acotado", () => {
  let ctf: LoadResult;
  let tdm: LoadResult;
  beforeAll(() => {
    tdm = play({ mode: "tdm", timeLimitTicks: 9000 });
    ctf = play({ mode: "ctf" });
  }, 900_000);

  it("CTF_FULL sin capturas llega al límite técnico, se cierra, se graba y verifica", () => {
    expect(ctf.battles).toEqual([
      expect.objectContaining({
        status: "finished",
        failureKind: "none",
        endReason: "technical_limit",
        winner: null,
        ticks: FULL_CTF_TICKS,
        statsRows: 8,
        replayVerified: true,
      }),
    ]);
  });

  it("CTF_MEMORY la memoria no crece con la duración: como un combate de la quinta parte", () => {
    expect(tdm.battles[0]).toMatchObject({ status: "finished", ticks: 9000, replayVerified: true });
    expect(ctf.heapPeakMb - tdm.heapPeakMb).toBeLessThan(40);
    expect(ctf.rssPeakMb).toBeLessThan(400);
    expect(ctf.replaysMb).toBeLessThan(16);
  });

  it("CTF_PACE simular va muy por delante del ritmo real, y las estadísticas no congelan el proceso", () => {
    // El ritmo real es de 34 ms por tick; el margen es para la CI cargada.
    expect(ctf.battles[0].battleMs / FULL_CTF_TICKS).toBeLessThan(5);
    expect(ctf.maxGapStatsMs).toBeLessThan(1000);
  });

  it("CTF_CAPTURES con tres capturas gana el equipo que las hace, antes del límite", () => {
    const [b] = play({ mode: "ctf", bots: "runner" }).battles;
    expect(b).toMatchObject({
      status: "finished",
      endReason: "completed",
      winner: "red",
      score: { red: 3, blue: 0 },
      flagCaptures: 3,
      replayVerified: true,
    });
    expect(b.ticks).toBeLessThan(FULL_CTF_TICKS);
  }, 420_000);
});
