/**
 * El criterio de `cbr-selftest.ts` con series conocidas: acepta la oscilación normal de un codificador con
 * búfer y sigue poniéndose rojo ante una caída sostenida.
 */
import { describe, expect, it } from "vitest";
import { judgeCbr, worstDeficit, type CbrShape } from "./cbr-criteria.js";

const SHAPE: CbrShape = { rateKbps: 6800, bufferKbit: 13_600, movingS: 20, stillS: 20, edgeS: 3 };
const STILL = Array<number>(19).fill(6801);

// Tasas por segundo medidas en la CI, dentro de la imagen del streamer.
const RUN_51469649921 = [
  6791, 6423, 6726, 6880, 7312, 7115, 6480, 6061, 6309, 6560, 6905, 6734, 6764, 7059, 7118, 7057, 6860, 7041, 7263, 6482,
  5529,
  ...STILL,
];
const RUN_51424201491 = [
  6983, 6958, 6891, 6924, 6971, 6941, 6942, 6926, 6870, 6915, 6899, 6736, 6910, 6936, 6735, 6604, 6919, 6900, 6938, 5537,
  5032,
  ...STILL,
];

/** La serie buena con `kbps` a partir del segundo `at`. */
const patched = (at: number, kbps: number[]) => RUN_51424201491.map((k, i) => kbps[i - at] ?? k);
const failed = (kbps: number[]) =>
  judgeCbr(kbps, SHAPE)
    .filter((v) => !v.ok)
    .map((v) => v.what.split(/[: ]/)[0]);

describe("cbr-criteria", () => {
  it("CASO_ORIGINAL: la ejecución que falló por un segundo a 6061 pasa, y el mínimo por segundo la rechazaba", () => {
    const moving = RUN_51469649921.slice(3, 17);
    expect(moving.every((k) => k >= 6800 * 0.9)).toBe(false);
    expect(failed(RUN_51469649921)).toEqual([]);
    // Segundos 6 a 9: 320 + 739 + 491 + 240.
    expect(worstDeficit(RUN_51469649921, 6800)).toEqual({ kbit: 1790, from: 6, to: 9 });
  });

  it("una ejecución normal pasa, con el cambio de escena como peor intervalo", () => {
    expect(failed(RUN_51424201491)).toEqual([]);
    expect(worstDeficit(RUN_51424201491, 6800)).toEqual({ kbit: 3031, from: 19, to: 20 });
  });

  it("CAÍDA_SOSTENIDA: 5 s a 4000 kbit/s en movimiento ⇒ rojo por el déficit", () => {
    expect(failed(patched(5, Array(5).fill(4000)))).toContain("déficit");
  });

  it("CAÍDA_COMPENSADA: con la media en 6800, un exceso anterior no oculta la caída posterior", () => {
    // 7 s a 9000 y 7 s a 4600: la media del tramo es exacta y su suma no delata nada.
    const kbps = patched(3, [...Array(7).fill(9000), ...Array(7).fill(4600)]);
    expect(failed(kbps)).toEqual(["déficit"]);
    expect(worstDeficit(kbps.slice(3, 17), 6800)).toEqual({ kbit: 15_400, from: 7, to: 13 });
    // En la serie entera, la caída enlaza con el cambio de escena.
    expect(worstDeficit(kbps, 6800)).toEqual({ kbit: 18_193, from: 10, to: 20 });
  });

  it("CAÍDA_LEVE_SOSTENIDA: un 8 % menos durante todo el movimiento cabe en el búfer, pero no en la media", () => {
    expect(failed(patched(3, Array(14).fill(6256)))).toEqual(["en"]);
  });

  it("CAÍDA_EN_EL_CAMBIO: el déficit cubre también el cambio de escena, que la media y el tramo quieto no miran", () => {
    expect(failed(patched(18, Array(5).fill(3500)))).toEqual(["déficit"]);
  });

  it("SIN_RELLENO: quieta a 35 kbit/s, como sin CBR ⇒ rojos el tramo quieto y el déficit", () => {
    expect(failed(patched(21, Array(19).fill(35)))).toEqual(["quieta", "déficit"]);
  });

  it("el límite es el búfer exacto: 13600 pasa y un kbit más no", () => {
    const flat = Array<number>(40).fill(6800);
    const only = (deficit: number) =>
      judgeCbr(
        flat.map((k, i) => (i === 18 ? k - deficit : k)),
        SHAPE,
      );
    expect(only(13_600).every((v) => v.ok)).toBe(true);
    expect(only(13_601).map((v) => v.ok)).toEqual([true, true, false]);
  });

  it("no hay verde en vacío: una serie corta, vacía o con huecos no pasa", () => {
    expect(judgeCbr([], SHAPE).every((v) => v.ok)).toBe(false);
    expect(judgeCbr(RUN_51424201491.slice(0, 30), SHAPE).every((v) => v.ok)).toBe(false);
    expect(() => worstDeficit([], 6800)).toThrow();
    expect(() => worstDeficit([6800, Number.NaN], 6800)).toThrow();
  });
});
