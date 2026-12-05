/**
 * R8.6 · Panel de sistema/operaciones (SOLO LECTURA, admin). Muestra el estado
 * agregado de `GET /system/status`: salud de BD, entorno, conteos por estado y
 * los invariantes de seguridad del runtime. NO permite reiniciar servicios ni
 * ejecutar batallas: si el runner real no está habilitado, se avisa claramente.
 */
import { useEffect, useState } from "react";
import { ErrorState } from "../ui/primitives.js";
import { api, type Me } from "../api.js";

interface RuntimePolicyInvariants {
  privileged: boolean;
  dockerSocketMounted: boolean;
  seccompEnforced: boolean;
  digestRequired: boolean;
  signatureRequired: boolean;
  networkMode: string;
}
/** DIAG-1 · Capacidad real de ejecutar batallas: latido del tournament-worker. */
interface BattleExecution {
  executor: string;
  state: "ok" | "stale" | "no_heartbeat" | "unknown";
  lastHeartbeatAt: string | null;
  workerCommit: string | null;
  heartbeatMaxAgeSeconds: number;
}
interface SystemStatus {
  /** null = no declarado (dato ausente, no un fallo). */
  env: string | null;
  commit: string | null;
  databaseOk: boolean;
  /** Ausente en una API anterior a DIAG-1: se muestra como «sin dato», nunca como fallo. */
  battleExecution?: BattleExecution;
  realRunnerEnabled: boolean;
  smokeDigestConfigured: boolean;
  battlesByStatus: Record<string, number>;
  buildsByStatus: Record<string, number>;
  botVersionsByState: Record<string, number>;
  readyBots: number;
  publishedMaps: number;
  runtimePolicy: RuntimePolicyInvariants;
}

function Counts({ label, data }: { label: string; data: Record<string, number> }) {
  const entries = Object.entries(data);
  return (
    <div>
      <strong>{label}</strong>
      {entries.length === 0 ? (
        <p>—</p>
      ) : (
        <ul>
          {entries.map(([k, v]) => (
            <li key={k}>
              {k}: {v}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function SystemPage(_props: { me: Me }) {
  const [status, setStatus] = useState<SystemStatus | null>(null);
  const [error, setError] = useState<unknown>(null);

  async function refresh() {
    setError(null);
    try {
      setStatus(await api<SystemStatus>("GET", "/system/status"));
    } catch (e) {
      setStatus(null);
      setError(e);
    }
  }
  useEffect(() => {
    void refresh();
  }, []);

  if (error) {
    // FC-D · componente común: 403 «No tienes permiso», 5xx, timeout… con detalle real.
    return (
      <div className="card">
        <h2>Estado del sistema</h2>
        <ErrorState label="el estado del sistema" error={error} onRetry={() => void refresh()} />
      </div>
    );
  }
  if (!status) {
    return (
      <div className="card">
        <p role="status" aria-live="polite">
          Cargando estado del sistema…
        </p>
      </div>
    );
  }

  const rp = status.runtimePolicy;
  const ex = status.battleExecution;
  const exState = ex?.state ?? "unknown";
  // DIAG-1 · Sólo se afirma que las batallas NO se ejecutan cuando hay evidencia (el
  // worker dejó de latir). Un dato no observable se dice como tal, sin presentarlo como fallo.
  const EXEC_TEXT: Record<BattleExecution["state"], string> = {
    // El latido prueba que el proceso del worker está vivo, NO que tenga el ejecutor cableado
    // (TD-075): por eso no se dice «operativa». El detalle de la cola está en «Estado y avisos».
    ok: "worker de torneos activo",
    stale: "el worker de torneos ha dejado de latir",
    no_heartbeat: "sin latido registrado del worker de torneos",
    unknown: "no se puede determinar desde aquí",
  };
  const EXEC_CLASS: Record<BattleExecution["state"], string> = {
    ok: "ok",
    stale: "error",
    no_heartbeat: "warn",
    unknown: "",
  };
  return (
    <div>
      <div className="card">
        <h2>Estado del sistema</h2>
        {exState === "stale" && (
          <p className="warn" role="status" data-testid="execution-unavailable">
            El worker de torneos no late desde {ex?.lastHeartbeatAt ?? "—"}: es probable que las batallas estén
            detenidas. Lo pendiente sigue en la cola y se jugará cuando vuelva; revisa «Estado y avisos».
          </p>
        )}

        <h3>Ejecución de batallas</h3>
        <table>
          <tbody>
            <tr>
              <td>Ejecución de batallas</td>
              <td className={EXEC_CLASS[exState]} data-testid="battle-execution-state">
                {EXEC_TEXT[exState]}
              </td>
            </tr>
            <tr>
              <td>Último latido del worker</td>
              <td>{ex?.lastHeartbeatAt ?? "—"}</td>
            </tr>
            <tr>
              <td>Bots listos (jugables)</td>
              <td>{status.readyBots}</td>
            </tr>
            <tr>
              <td>Mapas publicados</td>
              <td>{status.publishedMaps}</td>
            </tr>
          </tbody>
        </table>

        <h3>Servicios</h3>
        <table>
          <tbody>
            <tr>
              <td>Base de datos</td>
              <td className={status.databaseOk ? "ok" : "error"}>{status.databaseOk ? "OK" : "no accesible"}</td>
            </tr>
          </tbody>
        </table>
        <p>
          El estado detallado de cada servicio está en <a href="#/status">Estado y avisos</a>.
        </p>

        <h3>Versión desplegada</h3>
        <table>
          <tbody>
            <tr>
              <td>Commit de la API</td>
              <td data-testid="deployed-commit">{status.commit ?? "no declarado en la imagen"}</td>
            </tr>
            <tr>
              <td>Commit del worker</td>
              <td>{ex?.workerCommit ?? "no declarado"}</td>
            </tr>
            <tr>
              <td>Entorno (NODE_ENV)</td>
              <td data-testid="deployed-env">{status.env ?? "no declarado"}</td>
            </tr>
          </tbody>
        </table>

        <h3>Pruebas automáticas (CI)</h3>
        <p>
          Configuración del arnés de pruebas E2E. No indica si las batallas se ejecutan en este entorno; en producción
          es normal que esté desactivada.
        </p>
        <table data-testid="ci-test-config">
          <tbody>
            <tr>
              <td>Runner real de pruebas E2E</td>
              <td>{status.realRunnerEnabled ? "activado" : "desactivado"}</td>
            </tr>
            <tr>
              <td>Digest de smoke bot configurado</td>
              <td>{status.smokeDigestConfigured ? "sí" : "no"}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div className="card">
        <h3>Conteos por estado</h3>
        <Counts label="Batallas" data={status.battlesByStatus} />
        <Counts label="Builds" data={status.buildsByStatus} />
        <Counts label="Versiones de bot" data={status.botVersionsByState} />
      </div>

      <div className="card">
        <h3>Política de runtime (solo lectura)</h3>
        <p>Invariantes de seguridad que la plataforma exige siempre. No configurables desde este panel.</p>
        <table>
          <tbody>
            <tr>
              <td>privileged</td>
              <td className={rp.privileged ? "error" : "ok"}>{String(rp.privileged)}</td>
            </tr>
            <tr>
              <td>docker socket montado</td>
              <td className={rp.dockerSocketMounted ? "error" : "ok"}>{String(rp.dockerSocketMounted)}</td>
            </tr>
            <tr>
              <td>seccomp</td>
              <td className={rp.seccompEnforced ? "ok" : "error"}>{rp.seccompEnforced ? "enforced" : "off"}</td>
            </tr>
            <tr>
              <td>digest requerido</td>
              <td className={rp.digestRequired ? "ok" : "error"}>{String(rp.digestRequired)}</td>
            </tr>
            <tr>
              <td>firma requerida</td>
              <td className={rp.signatureRequired ? "ok" : "error"}>{String(rp.signatureRequired)}</td>
            </tr>
            <tr>
              <td>red</td>
              <td>{rp.networkMode}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}
