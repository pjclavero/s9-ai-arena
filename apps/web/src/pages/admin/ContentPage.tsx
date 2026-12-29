/**
 * V1 MOD-WEB · Administración → Catálogo y mapas (sólo admin).
 *
 *  - CATÁLOGO: las versiones son inmutables (T7.1). Alta = importar una versión nueva (JSON); «editar» = importar una
 *    versión NUEVA derivada de otra (se cargan sus módulos, se cambian y se importan con otro nombre); retirar = la
 *    versión deja de admitir loadouts y torneos nuevos (lo ya anclado a ella sigue igual). La versión por defecto no se
 *    retira (lo impide el servidor).
 *  - MAPAS: publicar sigue en «Mapas» (dueño u organizador). Aquí se RETIRA o reactiva una versión publicada: deja de
 *    elegirse para batallas y torneos nuevos, pero las batallas agendadas, en curso y sus replays la siguen usando. No
 *    hay borrado ni archivo (TD-042): nada con batallas asociadas desaparece.
 * Cada acción pide reautenticación (y, en la web, una frase contra errores humanos) y queda en la auditoría del servidor.
 */
import { useCallback, useEffect, useState } from "react";
import { api, type Me } from "../../api.js";
import { Button, EmptyState, ErrorState, FormError, LoadingState, Panel, StatusBadge } from "../../ui/primitives.js";
import { ConfirmDestructive, type ConfirmCredentials } from "./ConfirmDestructive.js";
import { PlatformRulesPanel } from "./PlatformRulesPanel.js";

export interface CatalogRow {
  catalogVersion: string;
  moduleCount: number;
  retired?: boolean;
}
export interface MapRow {
  mapId: string;
  name?: string;
  version: number;
  state: string;
  retired?: boolean;
}

type ContentAction =
  | { kind: "catalog"; row: CatalogRow; to: "active" | "retired" }
  | { kind: "map"; row: MapRow; retired: boolean }
  | { kind: "import"; catalogVersion: string; modules: unknown[] };

export function contentPhrase(a: ContentAction): string {
  if (a.kind === "catalog") return `${a.to === "retired" ? "RETIRAR" : "REACTIVAR"} CATALOGO ${a.row.catalogVersion}`;
  if (a.kind === "map") return `${a.retired ? "RETIRAR" : "REACTIVAR"} MAPA ${a.row.mapId} v${a.row.version}`;
  return `IMPORTAR CATALOGO ${a.catalogVersion}`;
}

/** Acepta un array de módulos o `{ catalogVersion?, modules }`. Devuelve un error legible o los módulos. */
export function parseModulesJson(text: string): { modules: unknown[]; catalogVersion?: string } | { error: string } {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return { error: "El texto no es JSON válido." };
  }
  if (Array.isArray(doc)) return { modules: doc };
  if (doc && typeof doc === "object" && Array.isArray((doc as { modules?: unknown }).modules)) {
    const d = doc as { modules: unknown[]; catalogVersion?: unknown };
    return { modules: d.modules, catalogVersion: typeof d.catalogVersion === "string" ? d.catalogVersion : undefined };
  }
  return { error: "Se espera un array de módulos o un objeto { catalogVersion, modules }." };
}

export function ContentPage(props: { me: Me }) {
  const [catalogs, setCatalogs] = useState<CatalogRow[] | null>(null);
  const [maps, setMaps] = useState<MapRow[] | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [action, setAction] = useState<ContentAction | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState("");
  const [importName, setImportName] = useState("");
  const [importText, setImportText] = useState("");
  const [importError, setImportError] = useState("");

  const reload = useCallback(() => {
    setLoadError(null);
    api<CatalogRow[]>("GET", "/catalog/versions")
      .then(setCatalogs)
      .catch((e) => setLoadError(e));
    api<{ items: MapRow[] }>("GET", "/maps?limit=100")
      .then((p) => setMaps(p.items.filter((m) => m.state === "published")))
      .catch((e) => setLoadError(e));
  }, []);
  useEffect(() => reload(), [reload]);

  async function derive(from: string) {
    setImportError("");
    try {
      const modules = await api<unknown[]>("GET", `/catalog/${encodeURIComponent(from)}/modules`);
      setImportText(JSON.stringify(modules, null, 2));
      setImportName(`${from}-nuevo`);
    } catch (e) {
      setError(e);
    }
  }

  function startImport() {
    setImportError("");
    const parsed = parseModulesJson(importText);
    if ("error" in parsed) return setImportError(parsed.error);
    const name = importName.trim() || parsed.catalogVersion || "";
    if (!name) return setImportError("Indica el nombre de la versión nueva del catálogo.");
    setAction({ kind: "import", catalogVersion: name, modules: parsed.modules });
  }

  async function onConfirm(c: ConfirmCredentials) {
    const a = action;
    if (!a) return;
    setBusy(true);
    setError(null);
    try {
      const reauth = { password: c.password, ...(c.totp ? { totp: c.totp } : {}) };
      if (a.kind === "catalog") {
        await api(
          "PUT",
          `/admin/catalog/${encodeURIComponent(a.row.catalogVersion)}/status`,
          { status: a.to, reason, ...reauth },
          { reauth: true },
        );
        setNotice(`Catálogo ${a.row.catalogVersion} ${a.to === "retired" ? "retirado" : "reactivado"}.`);
      } else if (a.kind === "map") {
        await api(
          "PUT",
          `/maps/${encodeURIComponent(a.row.mapId)}/versions/${a.row.version}/retirement`,
          { retired: a.retired, reason, ...reauth },
          { reauth: true },
        );
        setNotice(`Mapa ${a.row.mapId} v${a.row.version} ${a.retired ? "retirado" : "reactivado"}.`);
      } else {
        const r = await api<{ inserted: number; unchanged: number }>(
          "POST",
          "/catalog/versions",
          { catalogVersion: a.catalogVersion, modules: a.modules, ...reauth },
          { reauth: true },
        );
        setNotice(`Catálogo ${a.catalogVersion}: ${r.inserted} módulo(s) nuevos, ${r.unchanged} sin cambios.`);
        setImportText("");
        setImportName("");
      }
      setAction(null);
      setReason("");
      reload();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  if (loadError) return <ErrorState label="el catálogo y los mapas" error={loadError} onRetry={reload} />;
  if (!catalogs || !maps) return <LoadingState label="el catálogo y los mapas" />;
  const needsReason = action !== null && action.kind !== "import";

  return (
    <Panel data-testid="content-panel">
      <h2>Catálogo y mapas</h2>
      {notice && (
        <p role="status" data-testid="content-notice">
          {notice}
        </p>
      )}
      {!action && <FormError error={error} data-testid="content-error" />}

      {action && (
        <ConfirmDestructive
          key={contentPhrase(action)}
          title={
            action.kind === "import"
              ? `Importar el catálogo ${action.catalogVersion}`
              : action.kind === "catalog"
                ? `${action.to === "retired" ? "Retirar" : "Reactivar"} el catálogo ${action.row.catalogVersion}`
                : `${action.retired ? "Retirar" : "Reactivar"} el mapa ${action.row.mapId} v${action.row.version}`
          }
          impact={{
            summary:
              action.kind === "import"
                ? `Se crea (o completa) la versión ${action.catalogVersion} con ${action.modules.length} módulo(s). Las versiones son inmutables: un módulo que ya exista con otro contenido se rechaza.`
                : action.kind === "catalog"
                  ? action.to === "retired"
                    ? "No admitirá loadouts ni torneos nuevos. Lo ya creado con él sigue igual."
                    : "Vuelve a admitir loadouts y torneos nuevos."
                  : action.retired
                    ? "No se elegirá para batallas ni torneos nuevos. Las batallas agendadas, en curso y sus replays lo siguen usando; nada se borra."
                    : "Vuelve a poder elegirse para batallas y torneos nuevos.",
            counts: {},
          }}
          phrase={contentPhrase(action)}
          needsTotp={props.me.twoFactorEnabled}
          error={error}
          busy={busy || (needsReason && !reason.trim())}
          onConfirm={onConfirm}
          onCancel={() => {
            setAction(null);
            setReason("");
            setError(null);
          }}
        >
          {needsReason && (
            <label>
              Motivo (obligatorio, queda en la auditoría){" "}
              <input
                data-testid="content-reason"
                value={reason}
                maxLength={256}
                onChange={(e) => setReason(e.target.value)}
              />
            </label>
          )}
        </ConfirmDestructive>
      )}

      <h3>Versiones del catálogo</h3>
      <table className="stack-table" data-testid="content-catalogs">
        <tbody>
          {catalogs.map((c) => (
            <tr key={c.catalogVersion} data-testid={`catalog-row-${c.catalogVersion}`}>
              <td data-label="Versión">{c.catalogVersion}</td>
              <td data-label="Módulos">{c.moduleCount}</td>
              <td data-label="Estado">
                {c.retired ? (
                  <StatusBadge variant="warn">retirado</StatusBadge>
                ) : (
                  <StatusBadge variant="ok">activo</StatusBadge>
                )}
              </td>
              <td data-label="Acciones">
                <Button
                  data-testid={`catalog-toggle-${c.catalogVersion}`}
                  onClick={() => setAction({ kind: "catalog", row: c, to: c.retired ? "active" : "retired" })}
                >
                  {c.retired ? "Reactivar" : "Retirar"}
                </Button>{" "}
                <Button
                  data-testid={`catalog-derive-${c.catalogVersion}`}
                  onClick={() => void derive(c.catalogVersion)}
                >
                  Derivar versión nueva
                </Button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="card" data-testid="catalog-import">
        <h4>Importar una versión del catálogo</h4>
        <p>
          Pega los módulos (un array JSON, o <code>{"{ catalogVersion, modules }"}</code>) o deriva de una versión
          existente. Cada módulo se valida en el servidor contra el esquema del catálogo.
        </p>
        <label>
          Nombre de la versión{" "}
          <input
            data-testid="catalog-import-name"
            value={importName}
            maxLength={64}
            onChange={(e) => setImportName(e.target.value)}
          />
        </label>
        <textarea
          aria-label="módulos del catálogo (JSON)"
          data-testid="catalog-import-json"
          rows={8}
          style={{ width: "100%" }}
          value={importText}
          onChange={(e) => setImportText(e.target.value)}
        />
        {importError && (
          <p className="error" role="alert" data-testid="catalog-import-error">
            {importError}
          </p>
        )}
        <Button data-testid="catalog-import-submit" disabled={!importText.trim()} onClick={startImport}>
          Importar
        </Button>
      </div>

      <h3>Mapas publicados</h3>
      {maps.length === 0 ? (
        <EmptyState message="No hay mapas publicados." />
      ) : (
        <table className="stack-table" data-testid="content-maps">
          <tbody>
            {maps.map((m) => (
              <tr key={`${m.mapId}@${m.version}`} data-testid={`map-row-${m.mapId}-${m.version}`}>
                <td data-label="Mapa">
                  {m.name ?? m.mapId} <small>v{m.version}</small>
                </td>
                <td data-label="Estado">
                  {m.retired ? (
                    <StatusBadge variant="warn">retirado</StatusBadge>
                  ) : (
                    <StatusBadge variant="ok">publicado</StatusBadge>
                  )}
                </td>
                <td data-label="Acción">
                  <Button
                    data-testid={`map-toggle-${m.mapId}-${m.version}`}
                    onClick={() => setAction({ kind: "map", row: m, retired: !m.retired })}
                  >
                    {m.retired ? "Reactivar" : "Retirar"}
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <PlatformRulesPanel />
    </Panel>
  );
}
