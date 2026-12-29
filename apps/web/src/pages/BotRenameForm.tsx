/**
 * W-22 · Ficha del bot → «Cambiar el nombre» (`PATCH /bots/{botId}`), sólo para su dueño. El nombre repetido lo decide
 * la API (409 `bot_name_taken`); aquí sólo se comprueba lo que se puede saber sin preguntar.
 */
import { useRef, useState, type FormEvent } from "react";
import { api } from "../api.js";
import { describeApiError } from "../errors.js";
import { Button, Field } from "../ui/primitives.js";
import { BOT_NAME_MAX, botNameProblem } from "./BotsPage.js";

export function BotRenameForm(props: { botId: string; name: string; onRenamed: (name: string) => void }) {
  const [name, setName] = useState(props.name);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState("");
  const [saving, setSaving] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (saving) return;
    setSaved("");
    const problem = botNameProblem(name);
    setError(problem);
    if (problem) {
      input.current?.focus();
      return;
    }
    setSaving(true);
    try {
      const bot = await api<{ name: string }>("PATCH", `/bots/${encodeURIComponent(props.botId)}`, {
        name: name.trim(),
      });
      setName(bot.name);
      setSaved(bot.name);
      props.onRenamed(bot.name);
    } catch (err) {
      setError(describeApiError(err).detail);
      input.current?.focus();
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate aria-label="cambiar el nombre del bot" data-testid="bot-rename">
      <Field
        label="Nombre del bot"
        hint={`Máximo ${BOT_NAME_MAX} caracteres, distinto del de tus otros bots. Versiones, batallas y equipos no cambian.`}
        error={error}
      >
        {(c) => (
          <input
            {...c}
            ref={input}
            data-testid="bot-rename-input"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        )}
      </Field>
      {saved && (
        <p role="status" data-testid="bot-rename-saved">
          Nombre cambiado: ahora se llama «{saved}».
        </p>
      )}
      <Button type="submit" aria-disabled={saving} data-testid="bot-rename-save">
        {saving ? "Guardando…" : "Cambiar el nombre"}
      </Button>
    </form>
  );
}
