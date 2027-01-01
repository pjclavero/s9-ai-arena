/**
 * v1x:F · Memoria en los simuladores locales de los SDK: mismas reglas que en la plataforma, guardada en la memoria
 * del propio simulador. Diferencia: aquí cada bot lleva su copia de la del equipo, no se funde con la de otros.
 */
import { canonicalHashInput } from "../../../packages/competition/contracts.js";
import {
  foldContributions,
  MEMORY_OFF,
  type CollectedMemory,
  type MemoryData,
  type MemoryOffer,
  type MemoryWrite,
} from "../../../packages/competition/memory.js";

export interface LocalMemory {
  /** Con qué formato se guardó. Obligatorio si hay datos; tras una batalla lo rellena el simulador. */
  memorySchema?: string;
  individual?: MemoryData | null;
  /** Presente (aunque sea null) = la batalla tiene memoria de equipo. */
  team?: MemoryData | null;
}

const { maxBytes, maxWritesPerBattle: maxWrites } = MEMORY_OFF;

export function localOffer(m: LocalMemory): MemoryOffer {
  const stored = (data: MemoryData | null | undefined) => {
    if (!data) return null;
    if (!m.memorySchema) throw new Error("La memoria de partida tiene datos pero no dice su memorySchema");
    return { snapshotId: "local", schema: m.memorySchema, json: canonicalHashInput(data) };
  };
  return { maxBytes, maxWrites, own: stored(m.individual), inherit: [], hasTeam: "team" in m, team: stored(m.team) };
}

/** Aplica lo que pidió guardar el bot. `problem` dice por qué no se guardó, si no se guardó. */
export function learnLocally(m: LocalMemory, out: CollectedMemory): { memory: LocalMemory; problem: string | null } {
  if (out.problem === "too_big") return { memory: m, problem: `La aportación supera ${maxBytes} bytes` };
  if (out.problem)
    return { memory: m, problem: "La aportación no es válida: revisa claves, tipos y líneas del registro" };
  const writes = out.writes.map((w) => JSON.parse(w) as MemoryWrite);
  const next: LocalMemory = { ...m };
  for (const kind of ["individual", "team"] as const) {
    const contributions = writes.flatMap((w, i) =>
      w[kind] ? [{ order: String(i).padStart(4, "0"), schema: out.memorySchema, changes: w[kind] }] : [],
    );
    if (contributions.length === 0 || (kind === "team" && !("team" in m))) continue;
    const base = m[kind] ? { data: m[kind], schema: m.memorySchema ?? out.memorySchema } : null;
    const folded = foldContributions(base, contributions, maxBytes);
    const bad = [...folded.outcomes.values()].find((o) => o !== "applied");
    if (bad) return { memory: m, problem: `No se guardó la memoria (${bad})` };
    next[kind] = folded.data;
    next.memorySchema = out.memorySchema;
  }
  return { memory: next, problem: null };
}
