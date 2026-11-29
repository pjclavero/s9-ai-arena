/**
 * V1 MOD-WEB · Administración → Moderación de bots (moderador o admin: lo que la RBAC del servidor ya preveía).
 *
 * Suspender o reactivar UNA versión de bot, con motivo, reautenticación (contraseña y TOTP si la cuenta lo tiene) y
 * auditoría en el servidor. Suspender exige además la frase literal que fija el SERVIDOR
 * (`SUSPENDER <nombre del bot> v<versión>`): puede descalificar batallas ya agendadas y eso no se deshace. Reactivar la
 * devuelve al estado que tenía; la web pide aquí también una frase, sólo contra errores humanos.
 *
 * Qué pasa al suspender (lo decide la API, la web sólo lo explica): deja de ser elegible para batallas e inscripciones
 * nuevas; sus inscripciones pendientes no compiten (el organizador puede excluirlas o su dueño cambiar de versión);
 * una batalla ya agendada la descalifica antes de lanzarse; una batalla EN CURSO no se toca.
 */
import { useCallback, useEffect, useState } from "react";
import { api, type Me } from "../../api.js";
import { Button, EmptyState, ErrorState, FormError, LoadingState, Panel, StatusBadge } from "../../ui/primitives.js";
import { ConfirmDestructive, type ConfirmCredentials } from "./ConfirmDestructive.js";

interface BotRow {
  id: string;
  name: string;
  visibility: string;
}
interface VersionRow {
  botId: string;
  version: number;
  state: string;
  runtime: string;
}
type ModAction = { kind: "suspend" | "reinstate"; bot: BotRow; v: VersionRow };

/** Frase de cada acción. La de suspender es la MISMA que exige el servidor (services/moderation.ts · suspendPhrase). */
export function moderationPhrase(a: ModAction): string {
  return `${a.kind === "suspend" ? "SUSPENDER" : "REACTIVAR"} ${a.bot.name} v${a.v.version}`;
}

/** Estados desde los que se suspende (TRANSITIONS.suspend de la API). */
const SUSPENDABLE = new Set(["draft", "validating", "rejected", "validated", "published", "frozen"]);

export function ModerationPage(props: { me: Me }) {
  const [bots, setBots] = useState<BotRow[]>([]);
  const [next, setNext] = useState<string | undefined>();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [open, setOpen] = useState<{ bot: BotRow; versions: VersionRow[] } | null>(null);
  const [action, setAction] = useState<ModAction | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState("");

  const loadPage = useCallback(async (cursor?: string) => {
    const qs = new URLSearchParams({ limit: "50" });
    if (cursor) qs.set("cursor", cursor);
    return api<{ items: BotRow[]; nextCursor?: string }>("GET", `/bots?${qs.toString()}`);
  }, []);

  useEffect(() => {
    loadPage()
      .then((p) => {
        setBots(p.items);
        setNext(p.nextCursor);
      })
      .catch((e) => setLoadError(e))
      .finally(() => setLoading(false));
  }, [loadPage]);

  async function openBot(b: BotRow) {
    setError(null);
    try {
      setOpen({ bot: b, versions: await api<VersionRow[]>("GET", `/bots/${b.id}/versions`) });
    } catch (e) {
      setError(e);
    }
  }

  async function onConfirm(c: ConfirmCredentials) {
    const a = action;
    if (!a) return;
    setBusy(true);
    setError(null);
    try {
      const reauth = { password: c.password, ...(c.totp ? { totp: c.totp } : {}) };
      const path = `/bots/${a.bot.id}/versions/${a.v.version}/actions/${a.kind}`;
      const body = a.kind === "suspend" ? { reason, ...reauth, confirmPhrase: c.phrase } : { reason, ...reauth };
      const updated = await api<VersionRow>("POST", path, body, { reauth: true });
      setNotice(
        a.kind === "suspend"
          ? `${a.bot.name} v${a.v.version} suspendida.`
          : `${a.bot.name} v${a.v.version} reactivada (estado: ${updated.state}).`,
      );
      setAction(null);
      setReason("");
      await openBot(a.bot);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  if (loading) return <LoadingState label="los bots" />;
  if (loadError) return <ErrorState label="los bots" error={loadError} />;

  return (
    <Panel data-testid="moderation-panel">
      <h2>Moderación de bots</h2>
      <p>
        Suspender una versión la saca de la competición nueva y la descalifica en las batallas ya agendadas que aún no
        han empezado; las batallas en curso no se tocan. Reactivarla la devuelve al estado que tenía.
      </p>
      {notice && (
        <p role="status" data-testid="moderation-notice">
          {notice}
        </p>
      )}
      {!action && <FormError error={error} data-testid="moderation-error" />}

      {action && (
        <ConfirmDestructive
          key={`${action.kind}-${action.bot.id}-${action.v.version}`}
          title={`${action.kind === "suspend" ? "Suspender" : "Reactivar"} ${action.bot.name} v${action.v.version}`}
          impact={{
            summary:
              action.kind === "suspend"
                ? "Deja de ser elegible para batallas e inscripciones nuevas; sus inscripciones pendientes no compiten (el organizador podrá excluirlas); las batallas agendadas que aún no empezaron la descalifican. Las batallas en curso no se tocan."
                : "Vuelve al estado que tenía al suspenderla (si estaba validándose, queda rechazada para que su dueño la reenvíe). Lo que se excluyó mientras tanto sigue excluido.",
            counts: {},
          }}
          phrase={moderationPhrase(action)}
          needsTotp={props.me.twoFactorEnabled}
          error={error}
          busy={busy || !reason.trim()}
          onConfirm={onConfirm}
          onCancel={() => {
            setAction(null);
            setReason("");
            setError(null);
          }}
        >
          <label>
            Motivo (obligatorio, queda en la auditoría){" "}
            <input
              data-testid="moderation-reason"
              value={reason}
              maxLength={256}
              onChange={(e) => setReason(e.target.value)}
            />
          </label>
        </ConfirmDestructive>
      )}

      {open && (
        <div className="card" data-testid="moderation-versions">
          <h3>
            Versiones de {open.bot.name}{" "}
            <Button variant="link" onClick={() => setOpen(null)}>
              cerrar
            </Button>
          </h3>
          {open.versions.length === 0 ? (
            <EmptyState message="Este bot no tiene versiones." />
          ) : (
            <table className="stack-table">
              <tbody>
                {open.versions.map((v) => (
                  <tr key={v.version} data-testid={`mod-version-${v.version}`}>
                    <td data-label="Versión">v{v.version}</td>
                    <td data-label="Estado">
                      {v.state === "suspended" ? (
                        <StatusBadge variant="error">suspendida</StatusBadge>
                      ) : (
                        <StatusBadge variant="ok">{v.state}</StatusBadge>
                      )}
                    </td>
                    <td data-label="Acción">
                      {v.state === "suspended" ? (
                        <Button
                          data-testid={`mod-reinstate-${v.version}`}
                          onClick={() => setAction({ kind: "reinstate", bot: open.bot, v })}
                        >
                          Reactivar
                        </Button>
                      ) : SUSPENDABLE.has(v.state) ? (
                        <Button
                          data-testid={`mod-suspend-${v.version}`}
                          onClick={() => setAction({ kind: "suspend", bot: open.bot, v })}
                        >
                          Suspender
                        </Button>
                      ) : (
                        <small>—</small>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {bots.length === 0 ? (
        <EmptyState data-testid="moderation-empty" message="No hay bots." />
      ) : (
        <table className="stack-table" data-testid="moderation-bots">
          <tbody>
            {bots.map((b) => (
              <tr key={b.id}>
                <td data-label="Bot">{b.name}</td>
                <td data-label="Visibilidad">{b.visibility}</td>
                <td data-label="Acción">
                  <Button data-testid={`mod-open-${b.id}`} onClick={() => void openBot(b)}>
                    Versiones
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {next && (
        <p>
          <Button
            onClick={() =>
              void loadPage(next).then((p) => {
                setBots((cur) => [...cur, ...p.items]);
                setNext(p.nextCursor);
              })
            }
          >
            Cargar más
          </Button>
        </p>
      )}
    </Panel>
  );
}
