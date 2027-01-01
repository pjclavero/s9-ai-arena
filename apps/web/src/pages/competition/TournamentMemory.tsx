/** v1x:F · MB-201 · Ficha del torneo → «Memoria de los bots». Se carga al abrirla. */
import { useState } from "react";
import type { MemoryPolicy } from "../../../../../packages/competition/contracts.js";
import { api } from "../../api.js";
import { ResourceView, useResource } from "../../resource.js";
import { PolicyForm, size } from "./memory-common.js";

interface Answer {
  policy: MemoryPolicy;
  version: number;
  canEdit: boolean;
}

export function TournamentMemory(props: { tournamentId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="card" data-testid="tournament-memory" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>Memoria de los bots</summary>
      {open && <Policy path={`/tournaments/${encodeURIComponent(props.tournamentId)}/memory-policy`} />}
    </details>
  );
}

function Policy({ path }: { path: string }) {
  const [res, reload] = useResource(() => api<Answer>("GET", path), [path]);
  const [saved, setSaved] = useState(false);
  return (
    <ResourceView resource={res} label="la memoria del torneo" onRetry={reload}>
      {({ policy, version, canEdit }) => (
        <>
          <p>{describe(policy)}</p>
          {canEdit && (
            <PolicyForm
              key={version}
              policy={policy}
              onSave={async (next) => {
                setSaved(false);
                await api("PUT", path, { policy: next, version });
                setSaved(true);
                reload({ silent: true });
              }}
            />
          )}
          <p role="status">{saved && "Guardado. Se puede cambiar hasta que se cierren las inscripciones."}</p>
        </>
      )}
    </ResourceView>
  );
}

function describe(p: MemoryPolicy): string {
  if (!p.enabled) return "Apagada: ningún bot recuerda nada de una batalla a otra.";
  return [
    "Encendida: los bots pueden guardar datos al acabar cada batalla.",
    p.start === "previous"
      ? "Cada batalla empieza con lo último guardado."
      : "Cada batalla empieza con la memoria vacía.",
    p.allowImport ? "Se puede importar memoria con las inscripciones abiertas." : "No se puede importar memoria.",
    `Máximo por memoria: ${size(p.maxBytes)}.`,
  ].join(" ");
}
