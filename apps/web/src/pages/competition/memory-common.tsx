/** v1x:F · MB-201 · Lo que comparten las pantallas de la memoria de los bots: tipos, textos y el formulario de reglas. */
import { useState, type ReactNode } from "react";
import type { MemoryPolicy } from "../../../../../packages/competition/contracts.js";
import { Button, Field, FormError } from "../../ui/primitives.js";

export interface SpaceInfo {
  id: string;
  scope: "bot_version" | "team";
  kind: "official" | "practice" | "branch";
  botId: string | null;
  botName: string | null;
  version: number | null;
  teamName: string | null;
  tournamentName: string | null;
  name: string | null;
  inPractice: boolean;
  canManage: boolean;
}
export interface SpaceRow extends SpaceInfo {
  snapshots: number;
  bytes: number;
  lastSavedAt: string | null;
}
export interface SpaceList {
  items: SpaceRow[];
  nextCursor?: string;
  usedBytes: number;
  journalBytes: number;
  maxBytes: number;
  practiceEnabled: boolean;
}
export interface Snapshot {
  id: string;
  n: number;
  kind: "battle" | "inherit" | "import" | "copy";
  memorySchema: string;
  countedBytes: number;
  battleId: string | null;
  protected: boolean;
  note: string | null;
  createdAt: string;
}
export interface SpaceDetail extends SpaceInfo {
  canExport: boolean;
  keepSnapshots: number;
  snapshotCount: number;
  nextBefore?: number;
  snapshots: Snapshot[];
}

/** `MEMORY_LIMITS.maxBytes`, que no se puede importar aquí: aquel módulo usa Node. Lo vigila la prueba. */
export const MEMORY_MAX_KB = 128;
/** `MEMORY_LIMITS.maxAccountBytes`, igual. */
export const ACCOUNT_MAX_MB = 32;

/** Las `pages` primeras páginas juntas. Al recargar se vuelven a pedir todas: no se mezcla lo nuevo con lo viejo. */
export async function loadPages<T>(pages: number, load: (prev: T | null) => Promise<T | null>): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < pages; i++) {
    const page = await load(out.at(-1) ?? null);
    if (page === null) break;
    out.push(page);
  }
  return out;
}

export const when = (iso: string) => new Date(iso).toLocaleString();
export const size = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  const [n, unit] = bytes < 1048576 ? [bytes / 1024, "KB"] : [bytes / 1048576, "MB"];
  return `${n.toLocaleString("es", { maximumFractionDigits: 1 })} ${unit}`;
};
export const ownerName = (s: SpaceInfo) =>
  s.scope === "team" ? `Equipo ${s.teamName ?? "—"}` : `${s.botName ?? "—"} v${s.version}`;
export const placeName = (s: SpaceInfo) =>
  s.kind === "official"
    ? `Torneo ${s.tournamentName ?? "borrado"}`
    : s.kind === "practice"
      ? "Prácticas"
      : `Rama «${s.name}»`;

/** Reglas de la memoria en un torneo o en las prácticas. `extra` añade campos antes del botón. */
export function PolicyForm(props: {
  policy: MemoryPolicy;
  onSave: (policy: MemoryPolicy) => Promise<void>;
  extra?: ReactNode;
}) {
  const [p, setP] = useState(props.policy);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const set = (change: Partial<MemoryPolicy>) => setP((cur) => ({ ...cur, ...change }));
  const check = (key: "enabled" | "inherit" | "allowImport" | "allowExport", text: string) => (
    <p>
      <label>
        <input type="checkbox" checked={p[key]} onChange={(e) => set({ [key]: e.target.checked })} /> {text}
      </label>
    </p>
  );
  const number = (
    key: "maxBytes" | "maxWritesPerBattle" | "keepSnapshots",
    label: string,
    [min, max, unit]: [number, number, number],
    hint?: string,
  ) => (
    <Field label={label} hint={hint}>
      {(c) => (
        <input
          {...c}
          type="number"
          required
          min={min}
          max={max}
          value={p[key] / unit}
          onChange={(e) => set({ [key]: Math.round(Number(e.target.value) * unit) })}
        />
      )}
    </Field>
  );
  return (
    <form
      data-testid="memory-policy-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (busy) return;
        setBusy(true);
        setError(null);
        props
          .onSave(p)
          .catch(setError)
          .finally(() => setBusy(false));
      }}
    >
      {check("enabled", "Los bots pueden aprender: guardar memoria al acabar y recibirla al empezar")}
      {p.enabled && (
        <>
          <Field label="Cada batalla empieza con">
            {(c) => (
              <select {...c} value={p.start} onChange={(e) => set({ start: e.target.value as MemoryPolicy["start"] })}>
                <option value="previous">la última memoria guardada</option>
                <option value="empty">la memoria vacía</option>
              </select>
            )}
          </Field>
          {check("inherit", "Una versión nueva hereda la memoria de la anterior, si usa el mismo formato")}
          {check("allowImport", "Se puede importar memoria desde un fichero")}
          {check("allowExport", "Cada dueño puede ver, descargar y copiar los datos de su memoria")}
          {number("maxBytes", "Tamaño máximo de cada memoria (KB)", [1, MEMORY_MAX_KB, 1024])}
          {number("maxWritesPerBattle", "Veces que un bot puede guardar por batalla", [1, 10, 1])}
          {number(
            "keepSnapshots",
            "Instantáneas que caben en cada memoria",
            [1, 1000, 1],
            "Al llenarse deja de guardar. No se borra nada solo.",
          )}
        </>
      )}
      {props.extra}
      <Button type="submit" aria-disabled={busy} data-testid="memory-policy-save">
        {busy ? "Guardando…" : "Guardar"}
      </Button>
      <FormError error={error} data-testid="memory-policy-error" />
    </form>
  );
}
