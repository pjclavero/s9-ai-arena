/**
 * W-18 · Mi cuenta → «Exportar e importar bots y equipos». La exportación descarga un `.tar`; la importación comprueba
 * el fichero, enseña qué crearía y sólo escribe al confirmar. Repetirla no duplica nada: continúa donde se quedó.
 */
import { useEffect, useRef, useState } from "react";
import { describeApiError } from "../errors.js";
import {
  MAX_PACKAGE_BYTES,
  PanelClient,
  exportPackage,
  importPackage,
  type ExportResult,
  type ImportOptions,
  type ImportReport,
} from "../portable.js";
import { Button, Field, Panel } from "../ui/primitives.js";

type Busy = "export" | "check" | "import" | null;

const errorText = (e: unknown) => {
  const d = describeApiError(e);
  return d.kind === "unknown" ? d.detail : `${d.title}: ${d.detail}`;
};
const newVersions = (r: ImportReport) =>
  r.bots.reduce((n, b) => n + b.versions.filter((v) => /create/.test(v.action)).length, 0);
const newOnes = (rows: { action: string }[]) => rows.filter((x) => x.action === "created").length;

function download(parts: Uint8Array[]) {
  const url = URL.createObjectURL(new Blob(parts as BlobPart[], { type: "application/x-tar" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `s9-bots-${new Date().toISOString().slice(0, 10)}.tar`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function PortableSection() {
  const [busy, setBusy] = useState<Busy>(null);
  const [progress, setProgress] = useState("");
  const [error, setError] = useState<{ on: "export" | "import"; text: string } | null>(null);
  const [exported, setExported] = useState<ExportResult | null>(null);
  const [pack, setPack] = useState<{ name: string; data: Uint8Array; preview: ImportReport } | null>(null);
  const [options, setOptions] = useState({ submit: false, restoreVisibility: false });
  // Sin `report`: se detuvo antes de poder contar lo hecho.
  const [result, setResult] = useState<{ report?: ImportReport; stopped: boolean } | null>(null);
  const running = useRef<PanelClient | null>(null);
  const outcome = useRef<HTMLHeadingElement>(null);
  // Salir de la página (o cerrar la sesión) detiene lo que hubiera en marcha.
  useEffect(() => () => running.current?.stop(), []);
  useEffect(() => {
    if (pack || result) outcome.current?.focus();
  }, [pack, result]);

  async function run(kind: Exclude<Busy, null>, work: (client: PanelClient) => Promise<void>) {
    if (busy) return;
    const client = new PanelClient(setProgress);
    running.current = client;
    setBusy(kind);
    setProgress("");
    setError(null);
    try {
      await work(client);
    } catch (e) {
      setError({ on: kind === "export" ? "export" : "import", text: errorText(e) });
    } finally {
      running.current = null;
      setBusy(null);
      setProgress("");
    }
  }

  const onExport = () =>
    run("export", async (client) => {
      setExported(null);
      const r = await exportPackage(client, setProgress);
      download(r.parts);
      setExported({ ...r, parts: [] });
    });

  const importWith = (client: PanelClient, data: Uint8Array, o: ImportOptions) =>
    importPackage(client, data, o, setProgress);

  const onFile = (file: File) =>
    run("check", async (client) => {
      setPack(null);
      setResult(null);
      if (file.size > MAX_PACKAGE_BYTES * 1.1) {
        throw new Error(`El fichero pasa de ${MAX_PACKAGE_BYTES / 1024 / 1024} MB: impórtalo con el script.`);
      }
      const data = new Uint8Array(await file.arrayBuffer());
      const preview = await importWith(client, data, { dryRun: true, submit: false, restoreVisibility: false });
      setPack({ name: file.name, data, preview });
    });

  const onImport = () =>
    run("import", async (client) => {
      if (!pack) return;
      try {
        const report = await importWith(client, pack.data, { dryRun: false, ...options });
        setResult({ report, stopped: client.isStopped });
      } catch (e) {
        if (!client.isStopped) throw e;
        setResult({ stopped: true });
      }
    });

  const failures = result?.report && !result.stopped ? result.report.errors.map((e) => `${e.scope}: ${e.message}`) : [];
  const errorOn = (on: "export" | "import") =>
    error?.on === on && (
      <p className="error" role="alert" data-testid={`portable-${on}-error`}>
        {error.text}
      </p>
    );
  const option = (key: keyof typeof options, text: string) => (
    <p>
      <label>
        <input
          type="checkbox"
          data-testid={`portable-${key}`}
          checked={options[key]}
          onChange={(e) => setOptions({ ...options, [key]: e.target.checked })}
        />{" "}
        {text}
      </label>
    </p>
  );

  return (
    <Panel data-testid="portable-section">
      <h2>Exportar e importar bots y equipos</h2>
      <p>
        Descarga tus bots (código, versiones y equipamiento) y los equipos de los que eres capitán en un fichero, para
        guardarlo o llevarlo a otra instalación. No incluye batallas, torneos, puntuación ni datos de otras cuentas. El
        fichero contiene tu código: guárdalo como algo privado.
      </p>
      <Button data-testid="portable-export" aria-disabled={busy !== null} onClick={() => void onExport()}>
        {busy === "export" ? "Exportando…" : "Exportar"}
      </Button>
      {errorOn("export")}
      {exported && (
        <div role="status" data-testid="portable-exported">
          <p>
            Fichero descargado: {exported.counts.bots} bot(s), {exported.counts.versions} versión(es) y{" "}
            {exported.counts.teams} equipo(s).
          </p>
          <Notes items={exported.warnings} />
        </div>
      )}

      <Field label="Importar un fichero exportado (.tar)" hint="Primero se comprueba y se enseña qué se crearía.">
        {(c) => (
          <input
            {...c}
            type="file"
            accept=".tar,application/x-tar"
            data-testid="portable-file"
            aria-disabled={busy !== null}
            onClick={(e) => {
              if (busy) e.preventDefault();
            }}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = ""; // elegir otra vez el mismo fichero lo vuelve a comprobar
              if (file) void onFile(file);
            }}
          />
        )}
      </Field>
      {busy && (
        <p role="status" data-testid="portable-progress">
          {busy === "check" ? "Comprobando el fichero…" : "En marcha: no cambies de página."} {progress}{" "}
          <Button onClick={() => running.current?.stop()} data-testid="portable-stop">
            Detener
          </Button>
        </p>
      )}
      {errorOn("import")}

      {pack && !result && (
        <div className="card" data-testid="portable-preview">
          <h3 ref={outcome} tabIndex={-1}>
            «{pack.name}» es correcto: todavía no se ha creado nada
          </h3>
          <p>
            Se crearían {newOnes(pack.preview.bots)} bot(s), {newVersions(pack.preview)} versión(es) y{" "}
            {newOnes(pack.preview.teams)} equipo(s). Lo que ya tienes en tu cuenta no se duplica.
          </p>
          <ul>
            {pack.preview.bots.map((b) => (
              <li key={b.slug}>
                {b.name}: {b.action === "created" ? "bot nuevo" : "ya lo tienes"},{" "}
                {b.versions.filter((v) => /create/.test(v.action)).length} versión(es) por subir
              </li>
            ))}
            {pack.preview.teams.map((t) => (
              <li key={`team-${t.slug}`}>
                Equipo {t.name}:{" "}
                {t.action === "created" ? "nuevo" : t.action === "reused" ? "ya lo tienes" : "no se puede"}
              </li>
            ))}
          </ul>
          <Notes items={[...pack.preview.errors.map((e) => e.message), ...pack.preview.exportNotes.warnings]} />
          <p>
            Los bots entran como privados y las versiones como borrador: no se publica nada. Se pueden subir unas pocas
            decenas de versiones por hora; si hay más, la importación espera y sigue sola.
          </p>
          {option("submit", "Enviar a validación las versiones que estaban publicadas o validadas")}
          {option("restoreVisibility", "Dejar públicos los bots y el código que lo eran")}
          <Button data-testid="portable-import" aria-disabled={busy !== null} onClick={() => void onImport()}>
            {busy === "import" ? "Importando…" : "Importar"}
          </Button>
        </div>
      )}

      {result && pack && (
        <div className="card" data-testid="portable-result" data-errors={failures.length}>
          <h3 ref={outcome} tabIndex={-1}>
            {result.stopped
              ? "Importación detenida"
              : failures.length
                ? "Importación terminada con errores"
                : "Importación terminada"}
          </h3>
          {result.report && (
            <p>
              Creado: {newOnes(result.report.bots)} bot(s), {newVersions(result.report)} versión(es) y{" "}
              {newOnes(result.report.teams)} equipo(s).
            </p>
          )}
          <Notes items={failures} />
          {(result.stopped || failures.length > 0) && (
            <p>
              Lo creado se queda.{" "}
              <Button data-testid="portable-resume" aria-disabled={busy !== null} onClick={() => void onImport()}>
                Continuar la importación
              </Button>
            </p>
          )}
        </div>
      )}
    </Panel>
  );
}

function Notes({ items }: { items: string[] }) {
  if (!items.length) return null;
  return (
    <ul className="warn">
      {items.map((text, i) => (
        <li key={i}>{text}</li>
      ))}
    </ul>
  );
}
