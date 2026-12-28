/**
 * W-18 · Exportar e importar bots y equipos desde el panel. Es el MISMO código que `scripts/portable/portable.mjs`
 * (formato, comprobaciones, orden de importación), ejecutado en el navegador con la sesión abierta y ficheros en
 * memoria: no hay operaciones ni permisos nuevos en la API, y lo que sale de un lado entra por el otro.
 */
import { api, apiFile } from "./api.js";
import engineDeps from "../../arena-engine/src/engine-deps.json";
import { detectEngineVersion, resolveEngineVersion, runExport } from "../../../scripts/portable/lib/export.mjs";
import { runImport } from "../../../scripts/portable/lib/import.mjs";
import { createMemoryPlatform, toBytes } from "../../../scripts/portable/lib/memory.mjs";
import { usePlatform as setPlatform } from "../../../scripts/portable/lib/platform.mjs";
import { readTar, tarParts } from "../../../scripts/portable/lib/tar.mjs";

/** Un paquete vive entero en la memoria del navegador; uno mayor, con el script. */
export const MAX_PACKAGE_BYTES = 256 * 1024 * 1024;
const LIMITS = { maxTotalBytes: MAX_PACKAGE_BYTES };
/** Espera ante un 429 que no dice cuánto (el mismo minuto que el script). */
const RATE_WAIT_MS = 60_000;

export const STOPPED = "Detenido.";

interface RequestOptions {
  json?: unknown;
  form?: FormData;
}

/** Lo que export.mjs e import.mjs piden de su cliente, sobre el cliente del panel (sesión, renovación y plazos). */
export class PanelClient {
  writes = 0;
  private stopped = false;
  private wake: (() => void) | null = null;
  private uploaded = 0;

  constructor(private readonly log: (message: string) => void = () => {}) {}

  /** Deja de hacer peticiones: lo ya hecho se queda, y repetir la importación continúa donde estaba. */
  stop(): void {
    this.stopped = true;
    this.wake?.();
  }
  get isStopped(): boolean {
    return this.stopped;
  }

  private async send<T>(method: string, call: () => Promise<T>): Promise<T> {
    for (;;) {
      if (this.stopped) throw new Error(STOPPED);
      if (method !== "GET") this.writes++;
      try {
        return await call();
      } catch (e) {
        const err = e as { status?: number; retryAfterSeconds?: number };
        if (err.status !== 429) throw e;
        const ms = err.retryAfterSeconds ? err.retryAfterSeconds * 1000 : RATE_WAIT_MS;
        this.log(`Límite de peticiones: espero ${Math.ceil(ms / 60_000)} min y sigo solo.`);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, ms);
          this.wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }
    }
  }

  async json(method: string, path: string, opts: RequestOptions = {}): Promise<any> {
    const reply = await this.send(method, () =>
      api(method, path, opts.json, opts.form ? { formData: opts.form, timeoutMs: 120_000 } : {}),
    );
    if (opts.form) this.log(`Versiones subidas: ${++this.uploaded}.`);
    return reply;
  }

  async request(method: string, path: string) {
    const { bytes, headers } = await this.send(method, () => apiFile(path));
    return { bytes: toBytes(bytes), headers };
  }

  async listAll(path: string, params: Record<string, string> = {}): Promise<any[]> {
    const out: any[] = [];
    let cursor: string | undefined;
    do {
      const q = new URLSearchParams({ ...params, limit: "100", ...(cursor ? { cursor } : {}) });
      const page = await this.json("GET", `${path}?${q}`);
      out.push(...(page?.items ?? []));
      cursor = page?.nextCursor ?? undefined;
    } while (cursor);
    return out;
  }
}

/** Cada operación tiene su carpeta en memoria; al terminar se vacía. */
const memory = createMemoryPlatform();
let runs = 0;
async function withFolder<T>(work: (dir: string) => Promise<T>): Promise<T> {
  setPlatform(memory);
  const dir = `/${++runs}`;
  try {
    return await work(dir);
  } finally {
    for (const path of [...memory.files.keys()]) if (path.startsWith(`${dir}/`)) memory.files.delete(path);
  }
}

export interface ExportResult {
  parts: Uint8Array[];
  counts: { bots: number; versions: number; loadouts: number; teams: number };
  warnings: string[];
}

/*
 * Los mensajes de `runExport` y `runImport` son para una consola (órdenes, el tope de fábrica): el panel no los pide.
 * Lo que enseña mientras trabaja lo dice su cliente.
 */
export function exportPackage(client: PanelClient): Promise<ExportResult> {
  return withFolder(async (dir) => {
    const detected = await detectEngineVersion(client);
    // Sin ninguna batalla de la que leerlo vale el motor de esta misma instalación, que es la que sirve el panel.
    const engine = detected
      ? resolveEngineVersion(undefined, detected)
      : { engineVersion: engineDeps.engine.version, engineVersionSource: "panel" };
    const status = await client.json("GET", "/system/status").catch(() => null);
    const { manifest } = await runExport({
      client,
      dest: dir,
      sourceSha: status?.commit ?? "unknown",
      ...engine,
      limits: LIMITS,
    });
    const entries = [...memory.files]
      .filter(([path]) => path.startsWith(`${dir}/`))
      .map(([path, bytes]) => [path.slice(dir.length + 1), bytes]);
    return {
      parts: tarParts(entries, Math.floor(Date.now() / 1000)),
      counts: manifest.counts,
      warnings: manifest.warnings,
    };
  });
}

export interface ImportOptions {
  dryRun: boolean;
  submit: boolean;
  restoreVisibility: boolean;
}
export interface ImportReport {
  bots: { slug: string; name: string; action: string; versions: { version: number; action: string }[] }[];
  teams: { slug: string; name: string; action: string }[];
  errors: { scope: string; message: string }[];
  exportNotes: { warnings: string[] };
}

/** Con `dryRun` no escribe nada: comprueba el paquete entero y dice qué se crearía. */
export function importPackage(
  client: PanelClient,
  data: Uint8Array,
  options: ImportOptions,
): Promise<ImportReport> {
  return withFolder((dir) => {
    for (const [path, bytes] of readTar(data)) memory.writeFileSync(`${dir}/${path}`, bytes);
    return runImport({ client, src: dir, targetEngine: engineDeps.engine.version, limits: LIMITS, ...options });
  });
}
