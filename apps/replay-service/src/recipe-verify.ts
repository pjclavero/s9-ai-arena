/**
 * V1 REPLAYS PR-4 · verify() del motor sobre una RECETA S9R/1 en disco, leída por fragmentos
 * (RecipeCursor): misma decisión que `verify()` (cabecera, hashes intermedios, checkpoints por
 * componente y resultado completo) sin cargar el replay. Lo usan la API (`verifyReplay`) y
 * quien verifica un crudo descargado (CLI, tests).
 */
import { verifyFromSource, type CommandSource, type VerifyResult } from "../../arena-engine/src/replay.js";
import { RecipeCursor } from "./s9r/recipe.js";
import type { OpenOptions } from "./s9r/reader.js";

/** Cada cuántos ticks se cede el turno. No cambia el resultado: sólo cuándo se da el paso siguiente. */
export const YIELD_EVERY_TICKS = 30;

/** Volver a simular ocupa el hilo minutos enteros en una batalla larga: se cede para que el proceso siga atendiendo. */
const yielding = (cursor: RecipeCursor): CommandSource => ({
  async ensure(tick) {
    if (tick % YIELD_EVERY_TICKS === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    await cursor.ensure(tick);
  },
  commandFor: (vehicleId, tick) => cursor.commandFor(vehicleId, tick),
});

export async function verifyRecipePath(
  path: string,
  opts: OpenOptions = {},
): Promise<{ verification: VerifyResult; header: any; result: any; fragmentReads: number; peakWindowTicks: number }> {
  const cursor = await RecipeCursor.open(path, opts);
  try {
    const verification = await verifyFromSource(cursor.header, yielding(cursor), () => cursor.official());
    return {
      verification,
      header: cursor.header,
      result: cursor.result,
      fragmentReads: cursor.fragmentReads,
      peakWindowTicks: cursor.peakWindowTicks,
    };
  } finally {
    await cursor.close();
  }
}
