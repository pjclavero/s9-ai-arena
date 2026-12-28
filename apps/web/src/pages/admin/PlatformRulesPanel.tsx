/**
 * W-19 · Administración → Catálogo y mapas → «Reglas de plataforma»: presupuesto y categorías prohibidas con los que se
 * equipan los bots. Se guarda en dos pasos: la vista previa dice qué cambia y a qué bots afecta, y desde ella se
 * confirma. Si otro administrador las cambió entretanto (409) no se guarda nada y se enseñan las de ahora.
 */
import { useEffect, useRef, useState, type FormEvent } from "react";
import { api } from "../../api.js";
import { categoryName } from "../../help/names.js";
import { ResourceView, useResource } from "../../resource.js";
import { Button, Field, FormError } from "../../ui/primitives.js";

interface Values {
  budgetCredits: number;
  forbiddenCategories: string[];
}
interface PlatformRules extends Values {
  revision: string;
  uniform: boolean;
  limits: { min: number; max: number };
  categories: string[];
}
interface Preview {
  revision: string;
  changes: boolean;
  before: Values;
  after: Values;
  overwrites: (Values & { id: string; name: string })[];
  affectedBots: { total: number; items: { botId: string; name: string; reasons: string[] }[] };
}

const PATH = "/admin/platform-rules";
const listOf = (categories: string[]) => (categories.length ? categories.map(categoryName).join(", ") : "ninguna");

export function PlatformRulesPanel() {
  const [res, reload] = useResource(() => api<PlatformRules>("GET", PATH), []);
  const [notice, setNotice] = useState("");
  const status = useRef<HTMLParagraphElement>(null);
  /** Lo guardado ha cambiado: el formulario se vuelve a montar con lo de ahora y el foco espera en el aviso. */
  function changed(text: string) {
    setNotice(text);
    status.current?.focus();
    reload({ silent: true });
  }
  return (
    <section data-testid="platform-rules">
      <h3>Reglas de plataforma</h3>
      <p>
        Con cuántos créditos y con qué módulos se puede equipar un bot. Valen para los equipamientos y las versiones que
        se creen, se envíen a validación o se publiquen desde que las cambies. Las versiones ya publicadas siguen
        jugando, y las batallas y los torneos ya creados no cambian. Un torneo nuevo nace con las reglas de ese momento.
      </p>
      <p role="status" ref={status} tabIndex={-1} data-testid="platform-rules-notice">
        {notice}
      </p>
      <ResourceView resource={res} label="las reglas de plataforma" onRetry={reload}>
        {(rules) => (
          <>
            {res.status === "ready" && res.staleError !== undefined && (
              <p role="alert" className="warn" data-testid="platform-rules-stale">
                No se pudieron volver a leer: lo que ves puede estar desfasado.{" "}
                <Button onClick={() => reload({ silent: true })}>Reintentar</Button>
              </p>
            )}
            <RulesForm
              key={rules.revision}
              rules={rules}
              onSaved={() => changed("Reglas guardadas: valen desde este momento.")}
              onConflict={() =>
                changed(
                  "Otro administrador cambió las reglas mientras las editabas. No se ha guardado nada: revisa las de ahora.",
                )
              }
              onEdit={() => setNotice("")}
            />
          </>
        )}
      </ResourceView>
    </section>
  );
}

function RulesForm(props: { rules: PlatformRules; onSaved: () => void; onConflict: () => void; onEdit: () => void }) {
  const { rules } = props;
  const [budget, setBudget] = useState(String(rules.budgetCredits));
  const [forbidden, setForbidden] = useState<string[]>(rules.forbiddenCategories);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (preview) title.current?.focus();
  }, [preview]);

  /** Lo que se confirma es lo que se vio: tocar un valor retira la vista previa. */
  function edit(change: () => void) {
    change();
    setPreview(null);
    setError(null);
    setFieldError(null);
    props.onEdit();
  }

  async function run(work: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (e) {
      if ((e as { status?: number }).status === 409) {
        setPreview(null);
        props.onConflict();
      } else setError(e);
    } finally {
      setBusy(false);
    }
  }

  function onPreview(e: FormEvent) {
    e.preventDefault();
    const n = budget.trim() === "" ? NaN : Number(budget);
    if (!Number.isInteger(n) || n < rules.limits.min || n > rules.limits.max) {
      setFieldError(`Escribe un número entero entre ${rules.limits.min} y ${rules.limits.max}.`);
      input.current?.focus();
      return;
    }
    void run(async () => {
      const body = { budgetCredits: n, forbiddenCategories: [...forbidden].sort() };
      setPreview(await api<Preview>("POST", `${PATH}/preview`, body));
    });
  }

  const save = (p: Preview) =>
    run(async () => {
      await api("PUT", PATH, { ...p.after, expectedRevision: p.revision });
      props.onSaved();
    });

  return (
    <>
      {!rules.uniform && (
        <p role="alert" className="warn" data-testid="platform-rules-mixed">
          Alguna regla se cambió a mano y no tiene estos valores. Al guardar se igualan todas.
        </p>
      )}
      <form onSubmit={onPreview} noValidate aria-label="reglas de plataforma">
        <Field
          label="Presupuesto (créditos)"
          hint={`De ${rules.limits.min} a ${rules.limits.max}. Ahora: ${rules.budgetCredits}.`}
          error={fieldError}
        >
          {(c) => (
            <input
              {...c}
              ref={input}
              type="number"
              min={rules.limits.min}
              max={rules.limits.max}
              data-testid="platform-rules-budget"
              value={budget}
              onChange={(e) => edit(() => setBudget(e.target.value))}
            />
          )}
        </Field>
        <fieldset>
          <legend>Categorías de módulo prohibidas</legend>
          {rules.categories.map((c) => (
            <label key={c} style={{ display: "inline-block", marginRight: "1rem" }}>
              <input
                type="checkbox"
                data-testid={`platform-rules-forbid-${c}`}
                checked={forbidden.includes(c)}
                onChange={(e) =>
                  edit(() => setForbidden(e.target.checked ? [...forbidden, c] : forbidden.filter((x) => x !== c)))
                }
              />{" "}
              {categoryName(c)}
            </label>
          ))}
        </fieldset>
        <Button type="submit" data-testid="platform-rules-preview" aria-disabled={busy}>
          {busy && !preview ? "Comprobando…" : "Ver qué cambia"}
        </Button>
      </form>
      <FormError error={error} data-testid="platform-rules-error" />
      {preview && (
        <div className="card" data-testid="platform-rules-result">
          <h4 ref={title} tabIndex={-1}>
            Vista previa: todavía no se ha guardado nada
          </h4>
          {preview.changes ? (
            <>
              <ul>
                <li>
                  Presupuesto: {preview.before.budgetCredits} → <strong>{preview.after.budgetCredits}</strong>
                </li>
                <li>
                  Categorías prohibidas: {listOf(preview.before.forbiddenCategories)} →{" "}
                  <strong>{listOf(preview.after.forbiddenCategories)}</strong>
                </li>
              </ul>
              {!rules.uniform && (
                <>
                  <p className="warn">Se sobrescriben estos valores, que no eran iguales:</p>
                  <ul data-testid="platform-rules-overwrites">
                    {preview.overwrites.map((r) => (
                      <li key={r.id}>
                        <strong>{r.name}</strong>: {r.budgetCredits} créditos; categorías prohibidas:{" "}
                        {listOf(r.forbiddenCategories)}
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {preview.affectedBots.total === 0 ? (
                <p>Ningún bot en uso se queda con un equipamiento no válido.</p>
              ) : (
                <>
                  <p className="warn">
                    {preview.affectedBots.total} bot(s) tienen un último equipamiento que dejaría de valer: sus dueños
                    tendrán que cambiarlo para crear, enviar o publicar versiones. Lo que ya tienen publicado sigue
                    jugando.
                  </p>
                  <ul data-testid="platform-rules-bots">
                    {preview.affectedBots.items.map((b) => (
                      <li key={b.botId}>
                        <strong>{b.name}</strong>: {b.reasons.join("; ")}
                      </li>
                    ))}
                  </ul>
                  {preview.affectedBots.total > preview.affectedBots.items.length && (
                    <p>…y {preview.affectedBots.total - preview.affectedBots.items.length} más.</p>
                  )}
                </>
              )}
              <Button data-testid="platform-rules-save" aria-disabled={busy} onClick={() => void save(preview)}>
                {busy ? "Guardando…" : "Confirmar y guardar"}
              </Button>{" "}
              <Button variant="link" onClick={() => setPreview(null)}>
                Cancelar
              </Button>
            </>
          ) : (
            <p>Ya está guardado así: no hay nada que cambiar.</p>
          )}
        </div>
      )}
    </>
  );
}
