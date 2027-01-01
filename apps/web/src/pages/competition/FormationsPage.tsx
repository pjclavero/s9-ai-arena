/** Formaciones de salida: lista, edición, copia, importación y exportación. */
import { useEffect, useState } from "react";
import type { Formation } from "../../../../../packages/competition/contracts.js";
import {
  deployMapOf,
  exportFormation,
  importFormation,
  MAX_FORMATION_NAME,
  presetSlots,
  type DeployMap,
  type MapDocument,
} from "../../../../../packages/competition/formation.js";
import { api } from "../../api.js";
import { EmptyState, FormError, Panel } from "../../ui/primitives.js";
import { ResourceView, useResource } from "../../resource.js";
import { FormationEditor, type FormationDraft, type KnownMap } from "./FormationEditor.js";

const SHAPE_NAME = { line: "Línea", column: "Columna", wedge: "Cuña", custom: "Personalizada" } as const;

/** Última versión publicada y en uso de cada mapa. */
async function loadMaps(): Promise<KnownMap[]> {
  const page = await api<{
    items: { mapId: string; version: number; name?: string; state: string; retired?: boolean }[];
  }>("GET", "/maps");
  const latest = new Map<string, KnownMap>();
  for (const m of page.items)
    if (m.state === "published" && !m.retired && m.version > (latest.get(m.mapId)?.mapVersion ?? 0))
      latest.set(m.mapId, { mapId: m.mapId, mapVersion: m.version, name: m.name ?? m.mapId });
  return [...latest.values()];
}

const loadArena = async (mapId: string, v: number): Promise<DeployMap> =>
  deployMapOf(await api<MapDocument>("GET", `/maps/${encodeURIComponent(mapId)}/versions/${v}/content`));

export function FormationsPage() {
  const [list, reload] = useResource(async () => (await api<{ items: Formation[] }>("GET", "/formations")).items, []);
  const [teams, setTeams] = useState<{ id: string; name: string }[]>([]);
  const [teamId, setTeamId] = useState("");
  const [busy, setBusy] = useState(false);
  const [maps, setMaps] = useState<KnownMap[]>([]);
  const [mapsError, setMapsError] = useState(false);
  const [editing, setEditing] = useState<{ saved?: Formation; draft: FormationDraft } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState("");

  useEffect(() => {
    let alive = true;
    loadMaps().then(
      (m) => alive && setMaps(m),
      () => alive && setMapsError(true),
    );
    // Sin equipos a mano se guarda como propia: no impide usar la pantalla.
    api<{ items: { id: string; name: string; isMember?: boolean }[] }>("GET", "/teams?limit=100").then(
      (t) => alive && setTeams(t.items.filter((x) => x.isMember)),
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, []);

  async function run(action: () => Promise<unknown>, done: string) {
    setError(null);
    setNotice("");
    setBusy(true);
    try {
      await action();
      setNotice(done);
      reload({ silent: true });
      return true;
    } catch (e) {
      setError(e);
      return false;
    } finally {
      setBusy(false);
    }
  }
  const create = (f: FormationDraft, team: string | null) =>
    api("POST", "/formations", { name: f.name, shape: f.shape, slots: f.slots, map: f.map, teamId: team });
  const save = (f: FormationDraft, saved?: Formation) =>
    saved
      ? api("PUT", `/formations/${saved.id}`, {
          name: f.name,
          shape: f.shape,
          slots: f.slots,
          map: f.map,
          version: saved.version,
        })
      : create(f, teamId || null);

  function download(f: Formation) {
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(exportFormation(f), null, 2)], { type: "application/json" }),
    );
    const a = document.createElement("a");
    a.href = url;
    a.download = `formacion-${f.name.replace(/[^\p{L}\p{N}]+/gu, "-").toLowerCase()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function upload(file: File) {
    const text = await file.text();
    await run(async () => create(importFormation(text), teamId || null), "Formación importada.");
  }

  if (editing)
    return (
      <Panel>
        <h2>{editing.saved ? "Editar formación" : "Nueva formación"}</h2>
        {mapsError && (
          <p className="warn">No se han podido cargar los mapas: sólo puedes hacer formaciones genéricas.</p>
        )}
        <FormError error={error} />
        <FormationEditor
          initial={editing.draft}
          maps={maps}
          loadArena={loadArena}
          onCancel={() => {
            setEditing(null);
            setError(null);
          }}
          saving={busy}
          onSave={(f) =>
            void run(() => save(f, editing.saved), "Formación guardada.").then((ok) => ok && setEditing(null))
          }
        />
      </Panel>
    );

  return (
    <Panel>
      <h2>Formaciones de salida</h2>
      <p>
        Una formación dice dónde y hacia dónde miran tus bots al empezar. En cuanto empieza la batalla deciden ellos. Si
        un puesto no cabe en el mapa, el servidor lo mueve al hueco válido más cercano.
      </p>
      <p>
        Sólo las ves tú; las de un equipo, todos sus miembros. Para usarlas, abre «Mapas, bandos y salida» en el torneo.
      </p>
      <p role="status">{notice}</p>
      <FormError error={error} />
      {teams.length > 0 && (
        <p>
          <label>
            Las nuevas son{" "}
            <select value={teamId} onChange={(e) => setTeamId(e.target.value)}>
              <option value="">mías</option>
              {teams.map((t) => (
                <option key={t.id} value={t.id}>
                  del equipo {t.name}
                </option>
              ))}
            </select>
          </label>
        </p>
      )}
      <button
        type="button"
        onClick={() => {
          setNotice("");
          setError(null);
          setEditing({ draft: { name: "", shape: "wedge", slots: presetSlots("wedge", 4), map: null } });
        }}
      >
        Nueva formación
      </button>{" "}
      <label>
        Importar{" "}
        <input
          type="file"
          accept="application/json,.json"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) void upload(file);
          }}
        />
      </label>
      <ResourceView resource={list} label="tus formaciones" onRetry={reload}>
        {(items) =>
          items.length === 0 ? (
            <EmptyState message="Todavía no tienes formaciones." data-testid="formations-empty" />
          ) : (
            <ul data-testid="formations-list">
              {items.map((f) => (
                <li key={f.id}>
                  <strong>{f.name}</strong> · {SHAPE_NAME[f.shape]} · {f.slots.length}{" "}
                  {f.slots.length === 1 ? "bot" : "bots"} · {f.map ? `mapa ${f.map.mapId}` : "cualquier mapa"}
                  {f.ownerTeamId && ` · ${teams.find((t) => t.id === f.ownerTeamId)?.name ?? "de un equipo"}`}{" "}
                  <button
                    type="button"
                    aria-label={`Editar ${f.name}`}
                    onClick={() => {
                      setNotice("");
                      setError(null);
                      setEditing({ saved: f, draft: f });
                    }}
                  >
                    Editar
                  </button>{" "}
                  <button
                    type="button"
                    aria-label={`Duplicar ${f.name}`}
                    onClick={() =>
                      void run(
                        () => create({ ...f, name: `${f.name} (copia)`.slice(0, MAX_FORMATION_NAME) }, f.ownerTeamId),
                        "Formación duplicada.",
                      )
                    }
                  >
                    Duplicar
                  </button>{" "}
                  <button type="button" aria-label={`Exportar ${f.name}`} onClick={() => download(f)}>
                    Exportar
                  </button>{" "}
                  <button
                    type="button"
                    aria-label={`Borrar ${f.name}`}
                    onClick={() =>
                      window.confirm(`¿Borrar la formación «${f.name}»?`) &&
                      void run(() => api("DELETE", `/formations/${f.id}`), "Formación borrada.")
                    }
                  >
                    Borrar
                  </button>
                </li>
              ))}
            </ul>
          )
        }
      </ResourceView>
    </Panel>
  );
}
