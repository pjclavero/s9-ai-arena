/**
 * TD-041 · Invitaciones a equipos en la web: el aviso que se ve en cualquier pantalla (no se envía ningún correo), la
 * bandeja de quien las recibe y el panel de quien invita.
 *
 * La web no sabe si un correo tiene cuenta, ni debe parecer que lo sabe: el texto es el mismo siempre y el panel del
 * capitán no distingue una invitación rechazada de una sin contestar, porque la API tampoco lo hace.
 */
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { api } from "../api.js";
import { Button, FormError } from "../ui/primitives.js";

interface ReceivedInvitation {
  id: string;
  teamId: string;
  teamName: string;
  invitedBy: string | null;
  expiresAt: string;
}
interface SentInvitation {
  id: string;
  email: string;
  expiresAt: string;
}

/** Quien responde una invitación avisa a la cabecera, que no vuelve a preguntar hasta el siguiente minuto. */
const CHANGED = "s9:team-invitations-changed";
const day = (iso: string) => new Date(iso).toLocaleDateString();

async function fetchReceived(): Promise<ReceivedInvitation[]> {
  const r = await api<{ items?: ReceivedInvitation[] } | undefined>("GET", "/users/me/team-invitations");
  return Array.isArray(r?.items) ? r.items : [];
}

/** Aviso para quien tiene invitaciones sin responder. Si la lectura falla no pinta nada: la bandeja sí lo dice. */
export function TeamInvitationsNotice(props: { pollMs?: number }) {
  const [count, setCount] = useState(0);
  useEffect(() => {
    let alive = true;
    const load = async () => {
      const n = await fetchReceived().then(
        (items) => items.length,
        () => 0,
      );
      if (alive) setCount(n);
    };
    const onChanged = () => void load();
    void load();
    const t = setInterval(onChanged, props.pollMs ?? 60_000);
    window.addEventListener(CHANGED, onChanged);
    return () => {
      alive = false;
      clearInterval(t);
      window.removeEventListener(CHANGED, onChanged);
    };
  }, [props.pollMs]);
  if (count === 0) return null;
  return (
    <div className="warn" role="status" data-testid="team-invitations-notice">
      {count === 1 ? "Te han invitado a un equipo." : `Tienes ${count} invitaciones a equipos.`}{" "}
      <a href="#/teams">Ver invitaciones</a>
    </div>
  );
}

/** Bandeja: aceptar (con el código que da quien invita) o rechazar. No ocupa sitio si no hay nada. */
export function ReceivedInvitations(props: { onAccepted: (teamId: string) => void }) {
  const [items, setItems] = useState<ReceivedInvitation[]>([]);
  const [failed, setFailed] = useState(false);
  const [codes, setCodes] = useState<Record<string, string>>({});
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState("");
  const busy = useRef(false);

  const load = useCallback(async () => {
    try {
      setItems(await fetchReceived());
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  async function answer(i: ReceivedInvitation, how: "accept" | "decline") {
    if (busy.current) return;
    busy.current = true;
    setError(null);
    setNotice("");
    try {
      const path = `/users/me/team-invitations/${encodeURIComponent(i.id)}/${how}`;
      if (how === "accept") await api("POST", path, { code: codes[i.id] ?? "" });
      else await api("POST", path);
      setNotice(how === "accept" ? `Ya eres miembro de «${i.teamName}».` : `Has rechazado entrar en «${i.teamName}».`);
      if (how === "accept") props.onAccepted(i.teamId);
    } catch (e) {
      setError(e ?? new Error("error desconocido"));
    } finally {
      busy.current = false;
    }
    await load();
    window.dispatchEvent(new Event(CHANGED));
  }

  const wrongCode = (error as { body?: { error?: unknown } } | null)?.body?.error === "invitation_code_invalid";
  return (
    <div data-testid="received-invitations">
      <p role="status" className="ok" data-testid="received-invitations-status">
        {notice}
      </p>
      {wrongCode ? (
        <p role="alert" className="error" data-testid="received-invitations-error">
          Ese código no es el de esta invitación. Pídeselo a quien te ha invitado.
        </p>
      ) : (
        <FormError error={error} data-testid="received-invitations-error" />
      )}
      {failed && (
        <p className="warn">
          No se han podido leer tus invitaciones. <Button onClick={() => void load()}>Volver a leerlas</Button>
        </p>
      )}
      {items.length > 0 && (
        <section className="card" aria-labelledby="received-invitations-title">
          <h3 id="received-invitations-title">Te han invitado</h3>
          <p>
            Para aceptar necesitas el código que te dé quien te ha invitado. Si aceptas, los miembros del equipo verán tu
            nombre y quien te invitó sabrá que este correo es tuyo. Si rechazas, no se le dice.
          </p>
          <ul>
            {items.map((i) => (
              <li key={i.id} data-testid={`received-invitation-${i.teamName}`}>
                <strong>{i.teamName}</strong>
                {i.invitedBy ? ` · te invita ${i.invitedBy}` : ""} · hasta el {day(i.expiresAt)}
                <form
                  onSubmit={(e: FormEvent) => {
                    e.preventDefault();
                    void answer(i, "accept");
                  }}
                >
                  <input
                    aria-label={`código para ${i.teamName}`}
                    placeholder="XXXX-XXXX-XXXX"
                    autoComplete="off"
                    maxLength={64}
                    value={codes[i.id] ?? ""}
                    onChange={(e) => setCodes((s) => ({ ...s, [i.id]: e.target.value }))}
                  />{" "}
                  <Button type="submit" aria-label={`aceptar ${i.teamName}`}>
                    Aceptar
                  </Button>{" "}
                  <Button aria-label={`rechazar ${i.teamName}`} onClick={() => void answer(i, "decline")}>
                    Rechazar
                  </Button>
                </form>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

/** Panel de quien gestiona el equipo: invitar, ver el código una vez y cancelar las pendientes. */
export function TeamInvitePanel(props: { team: { id: string; name: string } }) {
  const { id, name } = props.team;
  const [items, setItems] = useState<SentInvitation[]>([]);
  const [email, setEmail] = useState("");
  const [issued, setIssued] = useState<{ id: string; email: string; code: string } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const busy = useRef(false);
  const base = `/teams/${encodeURIComponent(id)}/invitations`;

  const load = useCallback(async () => {
    const r = await api<{ items?: SentInvitation[] } | undefined>("GET", base);
    setItems(Array.isArray(r?.items) ? r.items : []);
  }, [base]);
  useEffect(() => {
    load().catch((e: unknown) => setError(e ?? new Error("error desconocido")));
  }, [load]);

  async function run(fn: () => Promise<void>) {
    if (busy.current) return;
    busy.current = true;
    setError(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setError(e ?? new Error("error desconocido"));
    } finally {
      busy.current = false;
    }
  }

  return (
    <div data-testid="team-invite">
      <h4>Invitar a alguien</h4>
      <p>
        <small>
          Entra quien acepta. No se envía ningún correo: verás un código para que se lo des tú. La invitación le aparece
          al entrar en la web con ese correo, o al registrarse. Aquí no se dice si el correo tiene cuenta ni si alguien la
          ha rechazado.
        </small>
      </p>
      <form
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          void run(async () => {
            const r = await api<{ invitation: SentInvitation; code: string }>("POST", base, { email });
            setIssued({ id: r.invitation.id, email: r.invitation.email, code: r.code });
            setEmail("");
          });
        }}
        noValidate
      >
        <input
          aria-label={`invitar-${name}`}
          placeholder="correo de la persona"
          type="email"
          autoComplete="off"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />{" "}
        <Button type="submit">Invitar</Button>
      </form>
      <FormError error={error} data-testid="team-invite-error" />
      <div role="status">
        {issued && (
          <div className="card" data-testid="invitation-code-card">
            <p>
              Código para <strong>{issued.email}</strong>: <code data-testid="invitation-code">{issued.code}</code>
            </p>
            <p>
              <strong>Sólo se muestra esta vez.</strong> Dáselo por un medio que sólo lea esa persona: nadie ha comprobado
              que ese correo sea suyo. Si lo pierdes, cancela la invitación y crea otra.
            </p>
            <Button onClick={() => setIssued(null)}>Ya lo tengo</Button>
          </div>
        )}
      </div>
      {items.length > 0 && (
        <ul aria-label={`invitaciones pendientes de ${name}`} data-testid="sent-invitations">
          {items.map((i) => (
            <li key={i.id}>
              {i.email} <small>· pendiente hasta el {day(i.expiresAt)}</small>{" "}
              <Button
                aria-label={`cancelar-invitación-${i.email}`}
                onClick={() =>
                  void run(async () => {
                    await api("DELETE", `${base}/${encodeURIComponent(i.id)}`);
                    setIssued((cur) => (cur?.id === i.id ? null : cur));
                  })
                }
              >
                Cancelar
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
