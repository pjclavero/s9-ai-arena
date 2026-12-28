/**
 * W-07 · «Comprobar integridad» de un replay (`POST /replays/{battleId}/verify`): la plataforma compara el archivo con
 * la huella guardada y vuelve a simular la batalla. Tres respuestas posibles, nunca una intermedia: correcto, alterado
 * o no verificable. No poder comprobarlo NO es una acusación de manipulación.
 */
import { useState } from "react";
import { api } from "../api.js";
import { Button, FormError, StatusBadge, type StatusVariant } from "../ui/primitives.js";

export interface VerifyReply {
  matches?: boolean;
  valid?: boolean;
  reason?: string;
  message?: string;
  divergedAtTick?: number;
}
/** Volver a simular una batalla larga pasa del plazo normal de una petición. */
const VERIFY_TIMEOUT_MS = 60_000;

export type VerifyOutcome = "correct" | "altered" | "unverifiable";

/**
 * Motivos que sí dicen que el archivo o el resultado no son los que se guardaron. El resto de motivos (truncado, otra
 * versión del motor o de las reglas, archivo que no se pudo leer, uno que no se conozca) es «no verificable».
 */
const ALTERED = /^(checksum_mismatch|final_state_hash_mismatch_with_db|corrupt_file(?!: unreadable))/;

export function verifyOutcome(r: VerifyReply): VerifyOutcome {
  if (r.matches === true && r.valid === true) return "correct";
  if (r.reason) return ALTERED.test(r.reason) ? "altered" : "unverifiable";
  // Sin motivo y sin coincidir: se volvió a simular y salió otra batalla.
  return r.matches === false ? "altered" : "unverifiable";
}

const TEXT: Record<VerifyOutcome, { label: string; variant: StatusVariant; detail: string }> = {
  correct: {
    label: "Correcto",
    variant: "ok",
    detail: "El archivo es el que se guardó y, al volver a simular la batalla, sale el mismo resultado.",
  },
  altered: {
    label: "Alterado",
    variant: "error",
    detail: "El archivo está dañado, no es el que se guardó o no reproduce el resultado oficial.",
  },
  unverifiable: {
    label: "No verificable",
    variant: "warn",
    detail: "No se ha podido comprobar. Eso no significa que esté alterado.",
  },
};

function explain(r: VerifyReply, outcome: VerifyOutcome): string {
  if (r.message) return r.message;
  if (outcome === "unverifiable" && /_mismatch|^unsupported_format/.test(r.reason ?? "")) {
    return "Se grabó con otra versión del motor o de las reglas, así que no se puede volver a simular. Eso no significa que esté alterado.";
  }
  if (outcome === "altered" && typeof r.divergedAtTick === "number") {
    return `${TEXT.altered.detail} La primera diferencia está en el tick ${r.divergedAtTick}.`;
  }
  return TEXT[outcome].detail;
}

export function ReplayVerify(props: { battleId: string }) {
  const [busy, setBusy] = useState(false);
  const [reply, setReply] = useState<VerifyReply | null>(null);
  const [error, setError] = useState<unknown>(null);

  async function verify() {
    if (busy) return;
    setBusy(true);
    setReply(null);
    setError(null);
    try {
      const path = `/replays/${encodeURIComponent(props.battleId)}/verify`;
      setReply(await api<VerifyReply>("POST", path, undefined, { timeoutMs: VERIFY_TIMEOUT_MS }));
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  const outcome = reply ? verifyOutcome(reply) : null;
  return (
    <>
      <Button data-testid="replay-verify" aria-disabled={busy} onClick={() => void verify()}>
        {busy ? "Comprobando…" : "Comprobar integridad"}
      </Button>
      <span role="status" data-testid="replay-verify-result" data-outcome={outcome ?? undefined}>
        {reply && outcome && (
          <>
            {" "}
            <StatusBadge variant={TEXT[outcome].variant}>
              <strong>{TEXT[outcome].label}.</strong>
            </StatusBadge>{" "}
            {explain(reply, outcome)}
          </>
        )}
      </span>
      <FormError error={error} data-testid="replay-verify-error" />
    </>
  );
}
