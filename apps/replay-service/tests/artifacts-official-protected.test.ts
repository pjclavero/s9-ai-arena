/**
 * V1 REPLAYS PR-6 · Un replay OFICIAL nace protegido (diseño 3.5): `publishRecording` lo marca al insertar su fila
 * en `replay_artifacts`, y uno de práctica no. Sin BD: se captura la fila que se inserta (la publicación de ficheros
 * falla después a propósito, porque la grabación es falsa). Mutante: M-PUB-official-protected.
 */
import { describe, expect, it } from "vitest";
import { publishRecording } from "../src/artifacts.js";

function fakeTrx(rows: Record<string, unknown>[]) {
  const trx = ((table: string) => ({
    insert: async (row: Record<string, unknown>) => {
      if (table === "replay_artifacts") rows.push(row);
    },
    where: () => ({ update: async () => 1 }),
  })) as unknown as Parameters<typeof publishRecording>[0];
  (trx as unknown as { fn: { now: () => string } }).fn = { now: () => "now()" };
  return trx;
}

const summary = { truncated: false, sha256: "a".repeat(64), bytes: 10, chain: "c" };
const rec = (battleId: string) =>
  ({
    battleId,
    attempt: 1,
    owner: "w",
    ticks: 1,
    recipe: { partial: "/nope/r.part", final: "/nope/r.s9r", summary },
    view: { partial: "/nope/v.part", final: "/nope/v.s9v", summary },
  }) as unknown as Parameters<typeof publishRecording>[2];

describe("PR-6 · protección de oficiales al publicar", () => {
  it("[P1-oficial-protegido] un oficial se inserta protected=true (motivo official); una práctica no", async () => {
    const rows: Record<string, unknown>[] = [];
    await expect(publishRecording(fakeTrx(rows), { id: "b1", official: true }, rec("b1"))).rejects.toThrow();
    await expect(publishRecording(fakeTrx(rows), { id: "b2", official: false }, rec("b2"))).rejects.toThrow();
    expect(rows[0]).toMatchObject({ class: "official", protected: true, protected_reason: "official" });
    expect(rows[1]!.class).toBe("practice");
    expect(rows[1]!.protected).toBeUndefined();
  });
});
