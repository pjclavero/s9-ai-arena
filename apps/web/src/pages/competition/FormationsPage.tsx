/** Formaciones de salida: lista, edición, copia, importación y exportación. */
import { useEffect, useState } from "react";
import { toEngineMap } from "../../../../map-service/src/to-engine-map.js";
import type { InternalMap } from "../../../../map-service/src/types.js";
import {
  exportFormation,
  importFormation,
  MAX_FORMATION_NAME,
  presetSlots,
  type DeployMap,
} from "../../../../../packages/competition/formation.js";
import { api } from "../../api.js";
import { EmptyState, FormError, Panel } from "../../ui/primitives.js";
import { deleteFormation, readFormations, saveFormation, type SavedFormation } from "./formation-store.js";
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
  toEngineMap(await api<InternalMap>("GET", `/maps/${encodeURIComponent(mapId)}/versions/${v}/content`));

export function FormationsPage() {
  const [list, setList] = useState<SavedFormation[]>(readFormations);
  const [maps, setMaps] = useState<KnownMap[]>([]);
  const [mapsError, setMapsError] = useState(false);
  const [editing, setEditing] = useState<{ id?: string; draft: FormationDraft } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState("");

  useEffect(() => {
    let alive = true;
    loadMaps().then(
      (m) => alive && setMaps(m),
      () => alive && setMapsError(true),
    );
    return () => {
      alive = false;
    };
  }, []);

  function run(action: () => void, done: string) {
    setError(null);
    setNotice("");
    try {
      action();
      setNotice(done);
      setList(readFormations());
      return true;
    } catch (e) {
      setError(e);
      return false;
    }
  }

  function download(f: SavedFormation) {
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
    run(() => saveFormation(importFormation(text)), "Formación importada.");
  }

  if (editing)
    return (
      <Panel>
        <h2>{editing.id ? "Editar formación" : "Nueva formación"}</h2>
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
          onSave={(f) => run(() => saveFormation(f, editing.id), "Formación guardada.") && setEditing(null)}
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
      <p>Se guardan en este navegador. Exporta las que quieras conservar o llevar a otro equipo.</p>
      <p role="status">{notice}</p>
      <FormError error={error} />
      <button
        type="button"
        onClick={() => {
          setNotice("");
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
      {list.length === 0 ? (
        <EmptyState message="Todavía no tienes formaciones." data-testid="formations-empty" />
      ) : (
        <ul data-testid="formations-list">
          {list.map((f) => (
            <li key={f.id}>
              <strong>{f.name}</strong> · {SHAPE_NAME[f.shape]} · {f.slots.length}{" "}
              {f.slots.length === 1 ? "bot" : "bots"} · {f.map ? `mapa ${f.map.mapId}` : "cualquier mapa"}{" "}
              <button type="button" aria-label={`Editar ${f.name}`} onClick={() => setEditing({ id: f.id, draft: f })}>
                Editar
              </button>{" "}
              <button
                type="button"
                aria-label={`Duplicar ${f.name}`}
                onClick={() =>
                  run(
                    () => saveFormation({ ...f, name: `${f.name} (copia)`.slice(0, MAX_FORMATION_NAME) }),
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
                  run(() => deleteFormation(f.id), "Formación borrada.")
                }
              >
                Borrar
              </button>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}
