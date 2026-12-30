/**
 * TD-083 · Latido del tournament-worker para el healthcheck del contenedor: se escribe sólo si la BD contesta y el
 * bucle consigue reclamar trabajo. Con la BD caída o muda más de 120 s, el contenedor queda `unhealthy` y vuelve solo
 * al recuperarse; Docker no lo reinicia por eso. Durante una batalla larga sigue latiendo: la sonda no depende del
 * bucle. Nunca rechaza ni se solapa: con una sonda en vuelo (BD muda), el latido se salta.
 */
export interface WorkerBeatOptions {
  /** Consulta mínima a la BD. */
  probe: () => Promise<unknown>;
  /** ¿El bucle no consigue reclamar trabajo? */
  stalled: () => boolean;
  write: () => void;
}

export function makeWorkerBeat(o: WorkerBeatOptions): () => Promise<boolean> {
  let inFlight = false;
  return async () => {
    if (inFlight || o.stalled()) return false;
    inFlight = true;
    try {
      await o.probe();
      if (o.stalled()) return false;
      o.write();
      return true;
    } catch {
      // El corte lo registra el bucle (worker.ts) y un fichero que no se puede escribir lo delata el healthcheck.
      return false;
    } finally {
      inFlight = false;
    }
  };
}
