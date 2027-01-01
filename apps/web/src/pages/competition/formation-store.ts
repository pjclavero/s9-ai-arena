/** Formaciones guardadas en este navegador. */
import {
  exportFormation,
  validateFormation,
  type FormationFile,
} from "../../../../../packages/competition/formation.js";
import type { FormationDraft } from "./FormationEditor.js";

export interface SavedFormation extends FormationDraft {
  id: string;
}
const KEY = "s9.formations.v1";

export function readFormations(): SavedFormation[] {
  try {
    const d = JSON.parse(window.localStorage.getItem(KEY) ?? "[]") as SavedFormation[];
    return Array.isArray(d)
      ? d.filter((f) => typeof f?.id === "string" && !validateFormation(f).some((p) => p.severity === "error"))
      : [];
  } catch {
    return [];
  }
}

/** Lanza si el navegador no deja guardar: decir «guardada» sin estarlo sería mentir. */
function write(list: SavedFormation[]): void {
  try {
    window.localStorage.setItem(KEY, JSON.stringify(list));
  } catch {
    throw new Error("Este navegador no deja guardar datos. Exporta la formación para no perderla.");
  }
}

export function saveFormation(f: FormationDraft, id?: string): void {
  const list = readFormations();
  const { name, shape, slots, map }: FormationFile = exportFormation(f);
  if (id) write(list.map((x) => (x.id === id ? { id, name, shape, slots, map } : x)));
  else write([...list, { id: `f${Date.now()}-${list.length}`, name, shape, slots, map }]);
}

export const deleteFormation = (id: string): void => write(readFormations().filter((f) => f.id !== id));
