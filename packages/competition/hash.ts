/** Huellas y sorteos reproducibles de mapas y despliegue. Sólo servidor (usa `node:crypto`). */
import { createHash } from "node:crypto";
import { canonicalHashInput } from "./contracts.js";

export const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
export const hashOf = (value: unknown): string => sha256Hex(canonicalHashInput(value));

/** Entero en [0, n) que depende sólo de la semilla y de para qué es el sorteo. 48 bits: sesgo inapreciable. */
export function drawInt(seed: string, label: string, n: number): number {
  return parseInt(sha256Hex(`${seed}|${label}`).slice(0, 12), 16) % n;
}

/** Copia barajada (Fisher-Yates) de forma reproducible. */
export function shuffled<T>(items: readonly T[], seed: string, label: string): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = drawInt(seed, `${label}#${i}`, i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
