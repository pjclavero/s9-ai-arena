/**
 * W-13 · Administración → Usuarios → «Crear una cuenta» y «Pendientes de activar».
 *
 * No hay correo: la API devuelve el token del enlace UNA vez y aquí se enseña para copiarlo y entregarlo a mano. No se
 * guarda en ningún sitio: al ocultarlo o salir de la pantalla ya no se puede volver a ver, sólo generar otro.
 */
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { api } from "../../api.js";
import { activationLink } from "../../activation-link.js";
import { describeApiError } from "../../errors.js";
import { EmptyState, ErrorState, Field, LoadingState, Panel, StatusBadge } from "../../ui/primitives.js";
import { DISPLAY_NAME_MAX } from "../LoginPage.js";

export interface PendingAccount {
  id: string;
  email: string;
  displayName: string;
  createdAt: string;
  linkState: "active" | "expired" | "revoked";
  linkExpiresAt: string | null;
}
interface Page {
  items: PendingAccount[];
  nextCursor?: string;
}
interface Issued {
  account: PendingAccount;
  token: string;
}

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "—");
const explain = (e: unknown) => {
  const d = describeApiError(e);
  return `${d.title}: ${d.detail}`;
};

function LinkState(props: { account: PendingAccount }) {
  const { linkState } = props.account;
  const date = when(props.account.linkExpiresAt);
  if (linkState === "active") return <StatusBadge variant="ok">Enlace sin usar, vale hasta {date}</StatusBadge>;
  if (linkState === "expired") return <StatusBadge variant="warn">Enlace caducado el {date}</StatusBadge>;
  return <StatusBadge variant="warn">Sin enlace: genera uno nuevo</StatusBadge>;
}

export function PendingAccountsPanel() {
  const [items, setItems] = useState<PendingAccount[] | null>(null);
  const [next, setNext] = useState<string | undefined>();
  const [loadError, setLoadError] = useState<unknown>(null);
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [invalid, setInvalid] = useState<{ field: "email" | "name"; text: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [issued, setIssued] = useState<{ account: PendingAccount; link: string } | null>(null);
  const [busy, setBusy] = useState(false);
  // El estado no cambia hasta el siguiente pintado: la marca evita dos órdenes por una doble pulsación.
  const running = useRef(false);
  const emailRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const linkRef = useRef<HTMLInputElement>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);
  const regenerateButtons = useRef(new Map<string, HTMLButtonElement>());

  const fetchPage = useCallback(async (cursor?: string): Promise<Page> => {
    const qs = new URLSearchParams({ limit: "20", ...(cursor ? { cursor } : {}) });
    const r = await api<Page | null>("GET", `/admin/pending-accounts?${qs.toString()}`);
    return { items: Array.isArray(r?.items) ? r.items : [], nextCursor: r?.nextCursor };
  }, []);

  const load = useCallback(async () => {
    try {
      const p = await fetchPage();
      setItems(p.items);
      setNext(p.nextCursor);
      setLoadError(null);
    } catch (e) {
      setLoadError(e);
    }
  }, [fetchPage]);
  useEffect(() => void load(), [load]);

  async function run(work: () => Promise<void>) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    setInvalid(null);
    setNotice("");
    try {
      await work();
    } catch (e) {
      setError(explain(e));
      // Pudo llegar a hacerse aunque fallara la respuesta, o cambiarla otra persona: se enseña lo que hay ahora.
      await load();
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  const replace = (a: PendingAccount) => setItems((cur) => (cur ?? []).map((x) => (x.id === a.id ? a : x)));
  const show = (r: Issued) => {
    setIssued({ account: r.account, link: activationLink(r.token) });
    setNotice(`Enlace para ${r.account.email} listo. Cópialo ahora: no se puede volver a ver.`);
  };

  function create(e: FormEvent) {
    e.preventDefault();
    if (running.current) return;
    const mail = email.trim();
    const displayName = name.trim();
    setError(null);
    setNotice("");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) {
      setInvalid({ field: "email", text: "Escribe un correo válido (por ejemplo, nombre@dominio.com)." });
      emailRef.current?.focus();
      return;
    }
    if (!displayName || displayName.length > DISPLAY_NAME_MAX) {
      setInvalid({ field: "name", text: `Escribe un nombre visible (máximo ${DISPLAY_NAME_MAX} caracteres).` });
      nameRef.current?.focus();
      return;
    }
    void run(async () => {
      const r = await api<Issued>("POST", "/admin/pending-accounts", { email: mail, displayName });
      setItems((cur) => [r.account, ...(cur ?? [])]);
      setEmail("");
      setName("");
      show(r);
    });
  }

  function regenerate(a: PendingAccount) {
    if (running.current) return;
    if (
      a.linkState === "active" &&
      !window.confirm(`¿Generar un enlace nuevo para ${a.email}? El que le diste dejará de funcionar.`)
    )
      return;
    void run(async () => {
      const r = await api<Issued>("POST", `/admin/pending-accounts/${a.id}/link`, {});
      replace(r.account);
      show(r);
    });
  }

  function revoke(a: PendingAccount) {
    if (running.current) return;
    if (!window.confirm(`¿Revocar el enlace de ${a.email}? No podrá activar la cuenta hasta que generes otro.`)) return;
    void run(async () => {
      replace(await api<PendingAccount>("DELETE", `/admin/pending-accounts/${a.id}/link`));
      setIssued((cur) => (cur?.account.id === a.id ? null : cur));
      setNotice(`Enlace de ${a.email} revocado: ya no funciona.`);
      // El botón pulsado desaparece: el foco pasa al que queda en la fila.
      regenerateButtons.current.get(a.id)?.focus();
    });
  }

  function more() {
    void run(async () => {
      const p = await fetchPage(next);
      setItems((cur) => [...(cur ?? []), ...p.items]);
      setNext(p.nextCursor);
      if (!p.nextCursor) listHeading.current?.focus();
    });
  }

  async function copy() {
    if (!issued) return;
    try {
      await navigator.clipboard.writeText(issued.link);
      setNotice("Enlace copiado.");
    } catch {
      // Sin permiso, o sin portapapeles (página sin HTTPS): se deja seleccionado para copiarlo a mano.
      linkRef.current?.focus();
      linkRef.current?.select();
      setNotice("El navegador no deja copiarlo. El enlace está seleccionado: cópialo tú (Ctrl+C, o mantén pulsado).");
    }
  }

  return (
    <Panel data-testid="pending-accounts">
      <h2>Crear una cuenta</h2>
      <p>
        Funciona con el registro abierto o cerrado. Verás un enlace de activación para que lo entregues tú: no se envía
        ningún correo. Quien lo abra elige la contraseña. Cuánto vale el enlace se cambia en{" "}
        <a href="#/settings">Ajustes</a>.
      </p>
      <form onSubmit={create} noValidate aria-label="crear una cuenta">
        <Field label="Correo electrónico" error={invalid?.field === "email" ? invalid.text : null}>
          {(c) => (
            <input
              {...c}
              ref={emailRef}
              data-testid="pending-email"
              type="email"
              autoComplete="off"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          )}
        </Field>
        <Field
          label="Nombre visible"
          hint={`El que verán los demás (máximo ${DISPLAY_NAME_MAX} caracteres). Después podrá cambiarlo.`}
          error={invalid?.field === "name" ? invalid.text : null}
        >
          {(c) => (
            <input
              {...c}
              ref={nameRef}
              data-testid="pending-name"
              autoComplete="off"
              maxLength={DISPLAY_NAME_MAX}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          )}
        </Field>
        {/* `aria-disabled` y no `disabled`: mientras se guarda, el foco se queda en el botón. */}
        <button type="submit" aria-disabled={busy} data-testid="pending-create">
          Crear la cuenta
        </button>
      </form>

      {error && (
        <p className="error" role="alert" data-testid="pending-error">
          {error}
        </p>
      )}
      <p role="status" data-testid="pending-notice">
        {notice}
      </p>

      {issued && (
        <div className="card" data-testid="activation-link-card">
          <h3>Enlace de activación de {issued.account.email}</h3>
          <p>
            <strong>Sólo se muestra esta vez.</strong> Entrégaselo en persona o por un canal que sólo lea esa persona:
            quien lo tenga puede activar la cuenta. Vale una vez, hasta el {when(issued.account.linkExpiresAt)}.
          </p>
          <p>
            <input
              ref={linkRef}
              readOnly
              aria-label="enlace de activación"
              data-testid="activation-link"
              style={{ width: "100%", boxSizing: "border-box" }}
              value={issued.link}
              onFocus={(e) => e.currentTarget.select()}
            />
          </p>
          <button type="button" data-testid="activation-link-copy" onClick={() => void copy()}>
            Copiar el enlace
          </button>{" "}
          <button
            type="button"
            className="link"
            data-testid="activation-link-close"
            onClick={() => {
              setIssued(null);
              setNotice("");
              listHeading.current?.focus();
            }}
          >
            Ya lo he entregado: ocultar
          </button>
        </div>
      )}

      <h3 ref={listHeading} tabIndex={-1}>
        Pendientes de activar
      </h3>
      {items === null && loadError === null && <LoadingState label="las cuentas pendientes" />}
      {loadError !== null && (
        <ErrorState label="las cuentas pendientes" error={loadError} onRetry={() => void load()} />
      )}
      {items !== null && items.length === 0 && (
        <EmptyState data-testid="pending-empty" message="No hay ninguna cuenta pendiente de activar." />
      )}
      {items !== null && items.length > 0 && (
        <table className="stack-table" data-testid="pending-table">
          <thead>
            <tr>
              <th>Cuenta</th>
              <th>Creada</th>
              <th>Enlace</th>
              <th>Acciones</th>
            </tr>
          </thead>
          <tbody>
            {items.map((a) => (
              <tr key={a.id} data-testid={`pending-row-${a.id}`}>
                <td data-label="Cuenta">
                  <strong>{a.displayName}</strong>
                  <br />
                  <small>{a.email}</small>
                </td>
                <td data-label="Creada">{when(a.createdAt)}</td>
                <td data-label="Enlace">
                  <LinkState account={a} />
                </td>
                <td data-label="Acciones">
                  <button
                    type="button"
                    aria-disabled={busy}
                    aria-label={`Generar un enlace nuevo para ${a.email}`}
                    data-testid={`pending-regenerate-${a.id}`}
                    ref={(el) => {
                      if (el) regenerateButtons.current.set(a.id, el);
                      else regenerateButtons.current.delete(a.id);
                    }}
                    onClick={() => regenerate(a)}
                  >
                    Generar un enlace nuevo
                  </button>{" "}
                  {a.linkState === "active" && (
                    <button
                      type="button"
                      aria-disabled={busy}
                      aria-label={`Revocar el enlace de ${a.email}`}
                      data-testid={`pending-revoke-${a.id}`}
                      onClick={() => revoke(a)}
                    >
                      Revocar el enlace
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {next && (
        <p>
          <button type="button" aria-disabled={busy} data-testid="pending-more" onClick={more}>
            Cargar más
          </button>
        </p>
      )}
    </Panel>
  );
}
