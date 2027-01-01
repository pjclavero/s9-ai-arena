/** v1x:F · MB-201 · Una memoria: historial, descargar, copiar a una rama, comparar, proteger y borrar. */
import { useState } from "react";
import { api } from "../../api.js";
import { ResourceView, useResource } from "../../resource.js";
import { Button, Field, FormError, Panel } from "../../ui/primitives.js";
import {
  loadPages,
  ownerName,
  placeName,
  size,
  when,
  type Snapshot,
  type SpaceDetail,
  type SpaceInfo,
  type SpaceList,
} from "./memory-common.js";

const KIND: Record<Snapshot["kind"], string> = {
  battle: "Aprendida en una batalla",
  inherit: "Heredada de otra versión",
  import: "Importada de un fichero",
  copy: "Copiada de otra memoria",
};

export function MemorySpacePage({ id }: { id: string }) {
  const path = `/memory/spaces/${id}`;
  const [pages, setPages] = useState(1);
  const [res, reload] = useResource(
    () =>
      loadPages<SpaceDetail>(pages, async (prev) =>
        prev === null
          ? api<SpaceDetail>("GET", path)
          : prev.nextBefore
            ? api<SpaceDetail>("GET", `${path}?before=${prev.nextBefore}`)
            : null,
      ).then((all) => ({ ...all.at(-1)!, snapshots: all.flatMap((p) => p.snapshots) })),
    [path, pages],
  );
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  async function run(action: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
      reload({ silent: true });
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div>
      <p>
        <a href="#/memory">← Todas las memorias</a>
      </p>
      <ResourceView resource={res} label="la memoria" onRetry={reload}>
        {(s) => (
          <>
            <h2>
              {ownerName(s)} · {placeName(s)}
            </h2>
            {s.kind === "branch" && (
              <p>
                <label>
                  <input
                    type="checkbox"
                    data-testid="memory-use-branch"
                    checked={s.inPractice}
                    onChange={(e) => {
                      const active = e.target.checked;
                      void run(() => api("PUT", `${path}/practice`, { active }));
                    }}
                  />{" "}
                  Usar esta rama en mis próximas prácticas
                </label>
              </p>
            )}
            {!s.canExport && <p>En esta competición no se pueden ver, descargar ni copiar los datos.</p>}
            <FormError error={error} data-testid="memory-error" />
            <Panel>
              <h3>Historial</h3>
              <p>
                {s.snapshotCount} de {s.keepSnapshots} instantáneas. La primera de la lista es la que se usa.
              </p>
              <ul data-testid="memory-snapshots">
                {s.snapshots.map((n) => (
                  <SnapshotItem key={n.id} space={s} snapshot={n} run={run} />
                ))}
              </ul>
              {s.nextBefore && <Button onClick={() => setPages(pages + 1)}>Ver más antiguas</Button>}
            </Panel>
            {s.canExport && s.snapshots.length > 0 && <Compare space={s} />}
            {s.canManage && (
              <Panel>
                <h3>Borrar esta memoria</h3>
                <p>Se borran todas sus instantáneas. Las ramas que copiaste de ella se quedan.</p>
                <Confirm
                  label="Borrar la memoria entera"
                  onConfirm={() =>
                    void run(async () => {
                      await api("DELETE", path);
                      window.location.hash = "#/memory";
                    })
                  }
                />
              </Panel>
            )}
          </>
        )}
      </ResourceView>
    </div>
  );
}

/** Borrar no tiene vuelta atrás: dos pulsaciones. */
export function Confirm(props: { label: string; onConfirm: () => void }) {
  const [asking, setAsking] = useState(false);
  if (!asking) return <Button onClick={() => setAsking(true)}>{props.label}</Button>;
  return (
    <span role="group" aria-label={props.label}>
      No se puede deshacer.{" "}
      <Button
        onClick={() => {
          setAsking(false);
          props.onConfirm();
        }}
      >
        Sí, borrar
      </Button>{" "}
      <Button onClick={() => setAsking(false)}>Cancelar</Button>
    </span>
  );
}

function SnapshotItem(props: {
  space: SpaceDetail;
  snapshot: Snapshot;
  run: (action: () => Promise<unknown>) => Promise<void>;
}) {
  const { space, snapshot: n, run } = props;
  const path = `/memory/snapshots/${n.id}`;
  const [branch, setBranch] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  return (
    <li data-testid={`memory-snapshot-${n.n}`}>
      <strong>N.º {n.n}</strong> · {when(n.createdAt)} ·{" "}
      {n.battleId ? <a href={`#/battles/${n.battleId}`}>{KIND[n.kind]}</a> : KIND[n.kind]} · {size(n.countedBytes)} ·
      formato «{n.memorySchema}»{n.protected && " · protegida"}
      {n.note && <> · {n.note}</>}
      <p>
        {space.canExport && (
          <>
            <Button
              onClick={() =>
                void run(async () =>
                  download(await api("GET", `${path}/export`), `memoria-${ownerName(space)}-${n.n}.json`),
                )
              }
            >
              Descargar
            </Button>{" "}
            <Button onClick={() => setBranch(branch === null ? `Copia de la ${n.n}` : null)}>
              Probar en una rama
            </Button>{" "}
          </>
        )}
        {space.canManage && (
          <>
            <Button onClick={() => void run(() => api("PATCH", path, { protected: !n.protected }))}>
              {n.protected ? "Quitar protección" : "Proteger"}
            </Button>{" "}
            <Button onClick={() => setNote(note === null ? (n.note ?? "") : null)}>Nota</Button>{" "}
            {!n.protected && (
              <Confirm label={`Borrar la n.º ${n.n}`} onConfirm={() => void run(() => api("DELETE", path))} />
            )}
          </>
        )}
      </p>
      {note !== null && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              await api("PATCH", path, { note: note.trim() || null });
              setNote(null);
            });
          }}
        >
          <Field label="Nota para ti" hint="Vacía, se quita.">
            {(c) => <input {...c} maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} />}
          </Field>
          <Button type="submit">Guardar la nota</Button>
        </form>
      )}
      {branch !== null && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              const made = await api<SpaceInfo>("POST", `${path}/branches`, { name: branch });
              window.location.hash = `#/memory/${made.id}`;
            });
          }}
        >
          <Field label="Nombre de la rama" hint="Es una copia para tus prácticas. Esta memoria no cambia.">
            {(c) => <input {...c} required maxLength={64} value={branch} onChange={(e) => setBranch(e.target.value)} />}
          </Field>
          <Button type="submit">Crear la rama</Button>
        </form>
      )}
    </li>
  );
}

function download(content: unknown, name: string) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(content, null, 2)], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name.replace(/[^\p{L}\p{N}._-]+/gu, "-");
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// ───────────────────────────── Comparar ─────────────────────────────

interface Comparison {
  sameSchema: boolean;
  environmentDifferences: string[];
  equalKeys: number;
  differentKeys: number;
  changes: { key: string; a: string | null; b: string | null }[];
}
const CONDITION: Record<string, string> = {
  engineVersion: "la versión del motor",
  rulesHash: "las reglas",
  mapChecksum: "el mapa",
  seed: "la semilla",
};

function Compare({ space }: { space: SpaceDetail }) {
  const [list] = useResource(() => api<SpaceList>("GET", "/memory/spaces?limit=100"), []);
  const [a, setA] = useState(space.snapshots[0]!.id);
  const [other, setOther] = useState(space.id);
  const [others] = useResource(
    () => (other === space.id ? Promise.resolve(space) : api<SpaceDetail>("GET", `/memory/spaces/${other}?limit=100`)),
    [other, space],
  );
  const [b, setB] = useState("");
  const [result, setResult] = useState<Comparison | null>(null);
  const [error, setError] = useState<unknown>(null);
  const options = (snapshots: Snapshot[]) =>
    snapshots.map((n) => (
      <option key={n.id} value={n.id}>
        N.º {n.n} · {when(n.createdAt)}
      </option>
    ));
  return (
    <Panel data-testid="memory-compare">
      <h3>Comparar</h3>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setError(null);
          setResult(null);
          api<Comparison>("GET", `/memory/compare?a=${a}&b=${b}`).then(setResult, setError);
        }}
      >
        <Field label="Esta instantánea">
          {(c) => (
            <select {...c} value={a} onChange={(e) => setA(e.target.value)}>
              {options(space.snapshots)}
            </select>
          )}
        </Field>
        <Field label="Con la memoria">
          {(c) => (
            <select
              {...c}
              value={other}
              onChange={(e) => {
                setOther(e.target.value);
                setB("");
              }}
            >
              <option value={space.id}>Esta misma</option>
              {list.status === "ready" &&
                list.data.items
                  .filter((s) => s.id !== space.id)
                  .map((s) => (
                    <option key={s.id} value={s.id}>
                      {ownerName(s)} · {placeName(s)}
                    </option>
                  ))}
            </select>
          )}
        </Field>
        <Field label="Y su instantánea">
          {(c) => (
            <select {...c} required value={b} onChange={(e) => setB(e.target.value)}>
              <option value="">Elige…</option>
              {others.status === "ready" && options(others.data.snapshots)}
            </select>
          )}
        </Field>
        <Button type="submit">Comparar</Button>
      </form>
      <FormError error={error} data-testid="memory-compare-error" />
      <div role="status">{result && <Result r={result} />}</div>
    </Panel>
  );
}

function Result({ r }: { r: Comparison }) {
  const conditions = r.environmentDifferences.map((d) => CONDITION[d] ?? d);
  return (
    <>
      <p>
        {conditions.length === 0
          ? "Se guardaron en las mismas condiciones: las pruebas son comparables, aunque el resultado puede variar."
          : `No se guardaron en las mismas condiciones. Cambia ${conditions.join(", ")}.`}
        {!r.sameSchema && " Además usan formatos distintos."}
      </p>
      {r.differentKeys === 0 ? (
        <p>Los datos son iguales.</p>
      ) : (
        <>
          <p>
            {r.differentKeys} claves distintas y {r.equalKeys} iguales.
            {r.changes.length < r.differentKeys && ` Se enseñan las primeras ${r.changes.length}.`}
          </p>
          <table className="stack-table">
            <thead>
              <tr>
                <th>Clave</th>
                <th>Ésta</th>
                <th>La otra</th>
              </tr>
            </thead>
            <tbody>
              {r.changes.map((c) => (
                <tr key={c.key}>
                  <td>{c.key}</td>
                  <td>{c.a ?? "no está"}</td>
                  <td>{c.b ?? "no está"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </>
  );
}
