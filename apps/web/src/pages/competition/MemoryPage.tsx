/** v1x:F · MB-201 · «Memoria»: lo que han aprendido mis bots, cuánto ocupa, importar, y el registro de cada batalla. */
import { useState } from "react";
import type { MemoryPolicy } from "../../../../../packages/competition/contracts.js";
import { userRank, roleRank } from "../../admin-nav.js";
import { api, type Me } from "../../api.js";
import { REPO_URL } from "../../help/content.js";
import { ResourceView, useResource } from "../../resource.js";
import { Button, EmptyState, Field, FormError, Panel } from "../../ui/primitives.js";
import { Confirm, MemorySpacePage } from "./MemorySpacePage.js";
import {
  loadPages,
  ownerName,
  placeName,
  PolicyForm,
  size,
  when,
  type SpaceDetail,
  type SpaceList,
} from "./memory-common.js";

export function MemoryPage(props: { me: Me; route: string }) {
  const id = /^#\/memory\/([0-9a-f-]+)/.exec(props.route)?.[1];
  return id ? <MemorySpacePage key={id} id={id} /> : <Overview me={props.me} />;
}

function Overview({ me }: { me: Me }) {
  const [pages, setPages] = useState(1);
  const [res, reload] = useResource(
    () =>
      loadPages<SpaceList>(pages, async (prev) =>
        prev === null
          ? api<SpaceList>("GET", "/memory/spaces")
          : prev.nextCursor
            ? api<SpaceList>("GET", `/memory/spaces?cursor=${encodeURIComponent(prev.nextCursor)}`)
            : null,
      ).then((all) => ({ ...all.at(-1)!, items: all.flatMap((p) => p.items) })),
    [pages],
  );
  return (
    <div>
      <h2>Memoria de los bots</h2>
      <p>
        Lo que tus bots guardan al acabar una batalla para usarlo en la siguiente. Sólo lo ves tú; lo que guarda un
        equipo en un torneo lo ven sus miembros. <a href={`${REPO_URL}/blob/main/docs/user/memory.md`}>Guía</a>
      </p>
      <ResourceView resource={res} label="tus memorias" onRetry={reload}>
        {(list) => (
          <>
            <Panel>
              <p data-testid="memory-usage">
                Ocupas {size(list.usedBytes)} de {size(list.maxBytes)}.{" "}
                <progress aria-label="Espacio ocupado" value={list.usedBytes} max={Math.max(1, list.maxBytes)} />
              </p>
              <p>
                Cuenta los datos, los cambios que aportó cada batalla y {size(list.journalBytes)} de líneas del
                registro.
              </p>
              <p>
                En las prácticas, la memoria está <strong>{list.practiceEnabled ? "encendida" : "apagada"}</strong>. En
                cada torneo lo decide quien lo organiza. Cuando no queda sitio se deja de guardar: nada se borra solo.
              </p>
              {list.items.length === 0 ? (
                <EmptyState message="Ninguno de tus bots ha guardado nada todavía." data-testid="memory-empty" />
              ) : (
                <table className="stack-table" data-testid="memory-spaces">
                  <thead>
                    <tr>
                      <th>De quién</th>
                      <th>Dónde</th>
                      <th>Instantáneas</th>
                      <th>Ocupa</th>
                      <th>Última vez</th>
                    </tr>
                  </thead>
                  <tbody>
                    {list.items.map((s) => (
                      <tr key={s.id}>
                        <td>
                          <a href={`#/memory/${s.id}`}>{ownerName(s)}</a>
                        </td>
                        <td>
                          {placeName(s)}
                          {s.inPractice && " · en uso en tus prácticas"}
                        </td>
                        <td>{s.snapshots}</td>
                        <td>{size(s.bytes)}</td>
                        <td>{s.lastSavedAt ? when(s.lastSavedAt) : "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              {list.nextCursor && <Button onClick={() => setPages(pages + 1)}>Ver más memorias</Button>}
            </Panel>
          </>
        )}
      </ResourceView>
      <ImportPanel me={me} />
      <Journal onCleared={() => reload({ silent: true })} />
      {userRank(me) >= roleRank("admin") && <SettingsPanel onSaved={() => reload({ silent: true })} />}
    </div>
  );
}

// ───────────────────────────── Importar ─────────────────────────────

interface Named {
  id: string;
  name: string;
}
interface MemoryFile {
  name: string;
  content: { space?: { scope?: string } };
}

function ImportPanel({ me }: { me: Me }) {
  const [file, setFile] = useState<MemoryFile | null>(null);
  const [error, setError] = useState<unknown>(null);
  async function choose(f: File | undefined) {
    setFile(null);
    setError(null);
    if (!f) return;
    try {
      const content = JSON.parse(await f.text());
      if (content?.format !== "s9-arena-memory") throw new Error();
      setFile({ name: f.name, content });
    } catch {
      setError(new Error("Ese fichero no es una memoria exportada de S9 AI Arena."));
    }
  }
  return (
    <Panel data-testid="memory-import">
      <h3>Importar</h3>
      <Field label="Fichero de memoria (.json)">
        {(c) => (
          <input
            {...c}
            type="file"
            accept=".json,application/json"
            onChange={(e) => void choose(e.target.files?.[0])}
          />
        )}
      </Field>
      <FormError error={error} data-testid="memory-import-file-error" />
      {file && <ImportForm key={file.name} me={me} file={file} />}
    </Panel>
  );
}

function ImportForm({ me, file }: { me: Me; file: MemoryFile }) {
  const team = file.content.space?.scope === "team";
  const [subjects] = useResource(
    () =>
      api<{ items: (Named & { isMember?: boolean })[] }>(
        "GET",
        team ? "/teams?limit=100" : `/bots?limit=100&ownerId=${encodeURIComponent(me.id)}`,
      ).then((r) => (team ? r.items.filter((t) => t.isMember) : r.items)),
    [team],
  );
  const [tournaments] = useResource(
    () =>
      api<{ items: (Named & { state: string })[] }>("GET", "/tournaments?limit=100").then((r) =>
        r.items.filter((t) => t.state === "open"),
      ),
    [],
  );
  const [subject, setSubject] = useState("");
  const [versions] = useResource(
    () =>
      subject && !team
        ? api<{ version: number }[]>("GET", `/bots/${encodeURIComponent(subject)}/versions`)
        : Promise.resolve([]),
    [subject, team],
  );
  const [version, setVersion] = useState("");
  const [target, setTarget] = useState("");
  const [name, setName] = useState(file.name.replace(/\.json$/i, "").slice(0, 64));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function send() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const made = await api<SpaceDetail>("POST", "/memory/import", {
        file: file.content,
        ...(team ? { teamId: subject } : { botId: subject, version: Number(version) }),
        ...(target ? { tournamentId: target } : { name }),
      });
      window.location.hash = `#/memory/${made.id}`;
    } catch (e) {
      setError(e);
      setBusy(false);
    }
  }
  const loadError = [subjects, tournaments, versions].find((r) => r.status === "error");
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <Field label={team ? "Para el equipo" : "Para el bot"}>
        {(c) => (
          <select
            {...c}
            required
            value={subject}
            onChange={(e) => {
              setSubject(e.target.value);
              setVersion("");
            }}
          >
            <option value="">Elige…</option>
            {subjects.status === "ready" &&
              subjects.data.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
          </select>
        )}
      </Field>
      {!team && subject && (
        <Field label="Versión">
          {(c) => (
            <select {...c} required value={version} onChange={(e) => setVersion(e.target.value)}>
              <option value="">Elige…</option>
              {versions.status === "ready" &&
                versions.data.map((v) => (
                  <option key={v.version} value={v.version}>
                    v{v.version}
                  </option>
                ))}
            </select>
          )}
        </Field>
      )}
      <Field label="Dónde" hint="En un torneo, sólo con las inscripciones abiertas y si su organizador lo permite.">
        {(c) => (
          <select {...c} value={target} onChange={(e) => setTarget(e.target.value)}>
            <option value="">En una rama de pruebas nueva</option>
            {tournaments.status === "ready" &&
              tournaments.data.map((t) => (
                <option key={t.id} value={t.id}>
                  En el torneo {t.name}
                </option>
              ))}
          </select>
        )}
      </Field>
      {!target && (
        <Field label="Nombre de la rama">
          {(c) => <input {...c} required maxLength={64} value={name} onChange={(e) => setName(e.target.value)} />}
        </Field>
      )}
      <Button type="submit" aria-disabled={busy} data-testid="memory-import-send">
        {busy ? "Importando…" : "Importar"}
      </Button>
      <FormError
        error={error ?? (loadError?.status === "error" ? (loadError.error ?? new Error(loadError.message)) : null)}
        data-testid="memory-import-error"
      />
    </form>
  );
}

// ───────────────────────────── Registro ─────────────────────────────

const OUTCOME: Record<string, string> = {
  saved: "Guardó memoria",
  displaced: "Se guardó, pero ya no cabe: una batalla anterior acabó después y ocupó el sitio",
  nothing: "No guardó nada",
  invalid: "No se guardó: los datos no eran válidos",
  incompatible: "No se guardó: el formato no coincide con lo que había",
  too_big: "No se guardó: era demasiado grande",
  space_full: "No se guardó: la memoria ya tiene todas sus instantáneas",
  account_full: "No se guardó: no te queda espacio",
  branch_deleted: "No se guardó: la rama se borró",
  disqualified: "No se guardó: el bot quedó descalificado",
  not_counted: "No se guardó: la batalla no cuenta",
  storage_failed: "No se guardó: fallo del servidor",
};

interface JournalRow {
  battleId: string;
  botId: string;
  botName: string;
  version: number;
  kind: "official" | "practice";
  individual: string;
  team: string | null;
  lines: string[];
  createdAt: string;
}
interface JournalPage {
  items: JournalRow[];
  nextCursor?: string;
}

function Journal({ onCleared }: { onCleared: () => void }) {
  const [res, reload] = useResource(() => api<JournalPage>("GET", "/memory/journal"), []);
  const [more, setMore] = useState<JournalPage | null>(null);
  const [error, setError] = useState<unknown>(null);
  return (
    <Panel data-testid="memory-journal">
      <h3>Registro</h3>
      <ResourceView resource={res} label="el registro" onRetry={reload}>
        {(first) => {
          const items = [...first.items, ...(more?.items ?? [])];
          const next = more ? more.nextCursor : first.nextCursor;
          if (items.length === 0)
            return <p>Aquí saldrá, batalla a batalla, si tus bots guardaron algo y por qué no.</p>;
          return (
            <>
              <ul>
                {items.map((r) => (
                  <li key={`${r.battleId}-${r.botId}`}>
                    <strong>
                      {r.botName} v{r.version}
                    </strong>{" "}
                    · <a href={`#/battles/${r.battleId}`}>{r.kind === "official" ? "torneo" : "práctica"}</a> ·{" "}
                    {when(r.createdAt)}
                    <br />
                    {OUTCOME[r.individual] ?? r.individual}.
                    {r.team && ` Equipo: ${(OUTCOME[r.team] ?? r.team).toLowerCase()}.`}
                    {r.lines.length > 0 && (
                      <ul>
                        {r.lines.map((l, i) => (
                          <li key={i}>{l}</li>
                        ))}
                      </ul>
                    )}
                  </li>
                ))}
              </ul>
              {next && (
                <Button
                  onClick={() => {
                    setError(null);
                    api<JournalPage>("GET", `/memory/journal?cursor=${encodeURIComponent(next)}`).then(
                      (p) => setMore({ items: [...(more?.items ?? []), ...p.items], nextCursor: p.nextCursor }),
                      setError,
                    );
                  }}
                >
                  Ver más
                </Button>
              )}
              {items.some((r) => r.lines.length > 0) && (
                <Confirm
                  label="Borrar las líneas de mis bots"
                  onConfirm={() => {
                    setError(null);
                    api("DELETE", "/memory/journal").then(() => {
                      setMore(null);
                      reload({ silent: true });
                      onCleared();
                    }, setError);
                  }}
                />
              )}
              <FormError error={error} />
            </>
          );
        }}
      </ResourceView>
    </Panel>
  );
}

// ───────────────────────────── Administración ─────────────────────────────

interface Settings {
  practice: MemoryPolicy;
  accountMaxBytes: number;
  version: number;
}

function SettingsPanel(props: { onSaved: () => void }) {
  const [res, reload] = useResource(() => api<Settings>("GET", "/memory/settings"), []);
  const [saved, setSaved] = useState(false);
  return (
    <Panel data-testid="memory-settings">
      <h3>Memoria en las prácticas (administración)</h3>
      <ResourceView resource={res} label="la configuración" onRetry={reload}>
        {(s) => (
          <SettingsForm
            key={s.version}
            settings={s}
            onSaved={() => {
              setSaved(true);
              reload({ silent: true });
              props.onSaved();
            }}
          />
        )}
      </ResourceView>
      <p role="status">{saved && "Guardado. Vale para las prácticas que se creen a partir de ahora."}</p>
    </Panel>
  );
}

function SettingsForm({ settings, onSaved }: { settings: Settings; onSaved: () => void }) {
  const [max, setMax] = useState(settings.accountMaxBytes / 1048576);
  return (
    <PolicyForm
      policy={settings.practice}
      onSave={async (practice) => {
        const accountMaxBytes = Math.round(max * 1048576);
        await api("PUT", "/memory/settings", { practice, accountMaxBytes, version: settings.version });
        onSaved();
      }}
      extra={
        <Field
          label="Espacio por cuenta (MB)"
          hint="Cuenta todo: prácticas, ramas y torneos. Con mucho más de 32 MB, el servidor puede quedarse sin memoria al guardar."
        >
          {(c) => (
            <input
              {...c}
              type="number"
              required
              min={0}
              max={1024}
              step="any"
              value={max}
              onChange={(e) => setMax(Number(e.target.value))}
            />
          )}
        </Field>
      }
    />
  );
}
