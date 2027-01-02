/**
 * R8.2 · Gestión de mapas en el panel: listar versiones, importar (validación
 * REAL de E4/T4.2), generar procedural (E4/T4.4) y publicar (inmutable).
 *
 * La interfaz solo OCULTA/deshabilita; la autorización la hace la API (cap. 16):
 * importar exige rol `user`, generar exige `organizer`; publicar lo puede el DUEÑO
 * del mapa (FC-C) y cualquier organizer+. UX-C: el botón «Publicar» sólo se ofrece
 * a quien puede usarlo; a los demás se les dice quién puede (antes salía a todos y
 * acababa en un 403). Un rechazo
 * de la API se ANUNCIA con role="alert" (nunca se traga), igual que el resto del
 * panel (R3.7). La ejecución real de batallas (mapa publicado ⇒ jugable) vive en
 * el pipeline de producción y NO se dispara desde aquí.
 *
 * R16: Panel / LoadingState / ErrorState / EmptyState / StatusBadge adoptan las
 * primitivas de ui/primitives.tsx. El `stateClass` local se reemplaza por
 * `stateVariant` que devuelve el tipo de StatusBadge; la clase CSS subyacente
 * (.ok/.warn) la aplica la misma primitiva. Comportamiento visible idéntico.
 */
import { useEffect, useState } from "react";
import { api, ApiRequestError, type Me } from "../api.js";
import { Panel, LoadingState, ErrorState, EmptyState, StatusBadge, type StatusVariant } from "../ui/primitives.js";

interface MapVersion {
  mapId: string;
  name?: string;
  mine?: boolean;
  version: number;
  state: "draft" | "validated" | "published";
  /** Publicada pero retirada por un administrador: no se elige para batallas ni torneos nuevos. */
  retired?: boolean;
  checksum?: string;
  widthM?: number;
  heightM?: number;
  supportedModes: string[];
  thumbnailUrl?: string;
  generation?: { seed?: string; generator?: string };
}

interface ValidationCheck {
  check: string;
  severity: "error" | "warning" | "info";
  message: string;
}

/** Extrae los `checks` del validador de E4 que la API adjunta a un 422. */
function checksOf(e: unknown): ValidationCheck[] {
  if (e instanceof ApiRequestError && Array.isArray((e.body as { checks?: unknown }).checks)) {
    return (e.body as { checks: ValidationCheck[] }).checks;
  }
  return [];
}

/** Estado legible: el usuario no tiene por qué saber qué es `validated`. */
export function mapStateLabel(state: MapVersion["state"]): string {
  if (state === "published") return "publicado";
  if (state === "validated") return "validado, sin publicar";
  return "borrador";
}

function stateVariant(state: MapVersion["state"]): StatusVariant {
  if (state === "published") return "ok";
  if (state === "validated") return "warn";
  return "neutral";
}

export function MapsPage(props: { me: Me }) {
  const canCurate = (props.me.roles ?? []).some((r) => r === "organizer" || r === "admin");
  const [maps, setMaps] = useState<MapVersion[] | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [actionError, setActionError] = useState("");
  const [checks, setChecks] = useState<ValidationCheck[]>([]);
  const [notice, setNotice] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [seed, setSeed] = useState("");
  const [params, setParams] = useState('{ "widthM": 40, "heightM": 40, "modes": ["deathmatch"] }');
  const [busy, setBusy] = useState(false);

  async function refresh() {
    setLoadError(null);
    try {
      const page = await api<{ items: MapVersion[] }>("GET", "/maps");
      setMaps(page.items);
    } catch (e) {
      setMaps(null);
      setLoadError(e);
    }
  }
  useEffect(() => {
    void refresh();
  }, []);

  function resetFeedback() {
    setActionError("");
    setChecks([]);
    setNotice("");
  }

  async function importMap() {
    if (!file) return;
    resetFeedback();
    setBusy(true);
    try {
      const fd = new FormData();
      fd.append("file", file);
      const created = await api<MapVersion>("POST", "/maps", undefined, { formData: fd });
      setNotice(`Mapa "${created.mapId}" importado y validado (v${created.version}, borrador).`);
      setFile(null);
      await refresh();
    } catch (e) {
      const c = checksOf(e);
      if (c.length > 0) setChecks(c);
      setActionError(`No se pudo importar el mapa: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  async function generateMap() {
    resetFeedback();
    let parsed: unknown;
    try {
      parsed = JSON.parse(params);
    } catch {
      setActionError("Los parámetros deben ser JSON válido.");
      return;
    }
    setBusy(true);
    try {
      const created = await api<MapVersion>("POST", "/maps/generate", { params: parsed, seed });
      setNotice(`Mapa "${created.mapId}" generado y validado (semilla ${seed}).`);
      await refresh();
    } catch (e) {
      const c = checksOf(e);
      if (c.length > 0) setChecks(c);
      setActionError(`No se pudo generar el mapa: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  async function publish(m: MapVersion) {
    resetFeedback();
    setBusy(true);
    try {
      await api("POST", `/maps/${encodeURIComponent(m.mapId)}/versions/${m.version}/actions/publish`);
      setNotice(`Mapa "${m.mapId}" v${m.version} publicado: ya es jugable en batallas.`);
      await refresh();
    } catch (e) {
      setActionError(`No se pudo publicar: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <Panel>
        <h2>Mapas</h2>
        <p>
          <a href="#/maps/editor">Abrir el editor de mapas</a> — diseña un mapa, guárdalo en el servidor como borrador,
          reábrelo cuando quieras y publícalo. Lo que exporta el editor (mapa interno) se puede importar aquí.
        </p>
        <p>
          <a href="#/formations">Formaciones de salida</a> — prepara dónde empiezan tus bots, en un mapa concreto o en
          cualquiera.
        </p>
        <p>
          Importa un mapa (JSON interno o export de Tiled) o genera uno procedural. Ambos pasan por el validador real
          antes de guardarse. Solo un mapa <strong>publicado</strong> puede usarse en una batalla, y sólo en los{" "}
          <strong>modos</strong> que declara (columna «Modos»): al crear una batalla sólo aparecen los mapas que
          soportan el modo elegido. Puede publicar un mapa su dueño. El borde del mapa es un muro: no hace falta dibujar
          el perímetro.
        </p>

        <fieldset>
          <legend>Importar un mapa existente</legend>
          <input
            type="file"
            accept="application/json,.json"
            aria-label="archivo-mapa"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          />{" "}
          <button type="button" disabled={busy || !file} onClick={() => void importMap()}>
            Importar mapa
          </button>
        </fieldset>

        <fieldset>
          <legend>Generar un mapa procedural</legend>
          <label>
            Semilla{" "}
            <input
              aria-label="semilla"
              value={seed}
              onChange={(e) => setSeed(e.target.value)}
              placeholder="p. ej. s9-01"
            />
          </label>{" "}
          <label>
            Parámetros (JSON)
            <br />
            <textarea
              aria-label="parámetros"
              rows={3}
              cols={48}
              value={params}
              onChange={(e) => setParams(e.target.value)}
            />
          </label>
          <br />
          <button type="button" disabled={busy || !seed} onClick={() => void generateMap()}>
            Generar mapa
          </button>
        </fieldset>

        {notice && (
          <p className="ok" role="status" aria-live="polite">
            {notice}
          </p>
        )}
        {actionError && (
          <div role="alert">
            <p className="error">{actionError}</p>
            {checks.length > 0 && (
              <ul data-testid="validation-checks">
                {checks.map((c, i) => (
                  <li key={i} className={c.severity === "error" ? "error" : "warn"}>
                    [{c.check}] {c.message}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </Panel>

      <Panel>
        <h3>Mapas registrados</h3>
        {loadError !== null ? (
          <ErrorState label="los mapas" error={loadError} onRetry={() => void refresh()} />
        ) : maps === null ? (
          <LoadingState label="los mapas" />
        ) : maps.length === 0 ? (
          <EmptyState message="No hay mapas todavía." />
        ) : (
          <table className="stack-table stack-table--wide">
            <thead>
              <tr>
                <th scope="col">Mapa</th>
                <th scope="col">Versión</th>
                <th scope="col">Estado</th>
                <th scope="col">Dimensiones</th>
                <th scope="col">Modos</th>
                <th scope="col">Vista previa</th>
                <th scope="col">Acciones</th>
              </tr>
            </thead>
            <tbody>
              {maps.map((m) => (
                <tr key={`${m.mapId}@${m.version}`}>
                  <td>
                    {m.name ? `${m.name} · ` : ""}
                    {m.mapId}
                    {m.mine ? " (tuyo)" : ""}
                  </td>
                  <td>v{m.version}</td>
                  <td>
                    <StatusBadge variant={stateVariant(m.state)}>{mapStateLabel(m.state)}</StatusBadge>
                  </td>
                  <td>{m.widthM != null && m.heightM != null ? `${m.widthM}×${m.heightM} m` : "—"}</td>
                  <td>{m.supportedModes.length ? m.supportedModes.join(", ") : "—"}</td>
                  <td>
                    {m.thumbnailUrl ? (
                      <img
                        src={m.thumbnailUrl}
                        alt={`vista previa de ${m.mapId} v${m.version}`}
                        width={64}
                        height={64}
                      />
                    ) : (
                      "—"
                    )}
                  </td>
                  <td>
                    <a
                      href={`#/maps/editor?map=${encodeURIComponent(m.mapId)}&v=${m.version}`}
                      aria-label={`editar-${m.mapId}-v${m.version}`}
                    >
                      {m.mine ? "Editar" : "Abrir en el editor"}
                    </a>{" "}
                    {m.retired ? (
                      <StatusBadge variant="neutral">Retirado: no se ofrece para batallas nuevas</StatusBadge>
                    ) : m.state === "published" ? (
                      <StatusBadge variant="ok">Disponible para batallas</StatusBadge>
                    ) : !m.mine && !canCurate ? (
                      <small data-testid={`no-publish-${m.mapId}-v${m.version}`}>Sólo su dueño puede publicarlo</small>
                    ) : (
                      <button
                        type="button"
                        aria-label={`publicar-${m.mapId}-v${m.version}`}
                        disabled={busy}
                        onClick={() => void publish(m)}
                      >
                        Publicar
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>
    </div>
  );
}
