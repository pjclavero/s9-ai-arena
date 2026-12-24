/**
 * STREAMER · criterio del bitrate constante de `cbr-selftest.ts`, separado para poder probarlo con series
 * conocidas (`cbr-criteria.test.ts`). Sólo lo usan las pruebas: no interviene en la emisión.
 *
 * Con CBR y un búfer, la tasa de cada segundo oscila; lo que no puede pasar es que a la salida le falten más
 * datos de los que caben en el búfer. Por eso no se exige un mínimo por segundo, sino un déficit máximo.
 */

export interface CbrShape {
  /** Tasa configurada, en kbit/s. */
  rateKbps: number;
  /** Búfer del codificador (`-bufsize`), en kbit. */
  bufferKbit: number;
  /** Segundos con movimiento, desde el principio. */
  movingS: number;
  /** Segundos quietos, a continuación. */
  stillS: number;
  /** Segundos que la media y el tramo quieto descartan alrededor del arranque y del cambio de escena. */
  edgeS: number;
}

export interface Verdict {
  id: "captura" | "quieta" | "media" | "déficit";
  ok: boolean;
  what: string;
}

const fmt = (v: number[]) => v.map((n) => Math.round(n)).join(" ");
const mean = (v: number[]) => v.reduce((s, n) => s + n, 0) / v.length;

/**
 * Mayor déficit acumulado (kbit) de CUALQUIER intervalo de segundos seguidos, y qué segundos abarca.
 * Dentro de un intervalo, un exceso compensa lo que falta; un exceso ANTERIOR no: el intervalo peor empieza
 * después de él (suma máxima de subsecuencia contigua). Una serie vacía o con huecos no se puede juzgar.
 */
export function worstDeficit(kbps: number[], rateKbps: number): { kbit: number; from: number; to: number } {
  if (kbps.length === 0 || !kbps.every(Number.isFinite)) throw new Error("serie de bitrate vacía o no numérica");
  let worst = { kbit: 0, from: 0, to: 0 };
  let sum = 0;
  let from = 0;
  kbps.forEach((k, i) => {
    if (sum <= 0) {
      sum = 0;
      from = i;
    }
    sum += rateKbps - k;
    if (sum > worst.kbit) worst = { kbit: sum, from, to: i };
  });
  return worst;
}

/** Los tres criterios de tasa de la captura CBR: tramo quieto, media en movimiento y déficit acumulado. */
export function judgeCbr(kbps: number[], s: CbrShape): Verdict[] {
  const total = s.movingS + s.stillS;
  // El último segundo puede quedar incompleto.
  const series = kbps.slice(0, total - 1);
  if (series.length < total - 1)
    return [
      { id: "captura", ok: false, what: `la captura tiene ${series.length} s de vídeo y hacen falta ${total - 1}` },
    ];
  const moving = series.slice(s.edgeS, s.movingS - s.edgeS);
  const still = series.slice(s.movingS + s.edgeS);
  const worst = worstDeficit(series, s.rateKbps);
  return [
    {
      id: "quieta",
      ok: still.length >= 10 && still.every((k) => Math.abs(k - s.rateKbps) <= s.rateKbps * 0.03),
      what: `quieta: cada segundo a ${s.rateKbps} ±3 % (${fmt(still)})`,
    },
    {
      id: "media",
      ok: moving.length >= 10 && Math.abs(mean(moving) - s.rateKbps) <= s.rateKbps * 0.05,
      what: `en movimiento: media ${Math.round(mean(moving))} (±5 %) (${fmt(moving)})`,
    },
    {
      id: "déficit",
      ok: worst.kbit <= s.bufferKbit,
      what:
        `déficit acumulado máximo de ${Math.round(worst.kbit)} kbit (segundos ${worst.from}-${worst.to}), ` +
        `dentro del búfer (${s.bufferKbit})`,
    },
  ];
}
