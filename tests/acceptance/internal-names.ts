/**
 * TD-008 · detector de nombres internos de máquinas y dominios. Los nombres se guardan como SHA-256 en minúsculas:
 * el repositorio es público y la propia prueba no debe publicar la lista que vigila. Para añadir uno, calcula su
 * hash fuera del repositorio. Admite una palabra o dos unidas por un guion, con los límites de `\b` en JavaScript.
 */
import { createHash } from "node:crypto";

const INTERNAL_NAMES: ReadonlySet<string> = new Set([
  "36308a02219dca4ad4408a728a292a8eb360e7501a96300180e1ebe4a771e4bf",
  "1b0b897a0771bcdd9ae4596a8cfd27f8d54640996c2003fab31bcae41bccf922",
  "0eb232d759bbcb2d3468cccaac35ca39f9b06892d9778df577d71f0514f32a70",
  "438deb8b49c0a32de7be33f66a1dea59c764423dd5d030ca252a79c3c4a781e1",
  "38c6b0e74adc371f85a1dda8443af5ac7321ee3850664759b654de24ecdbcb33",
  "da98439e26e121ac823e683e287142d38efd88be7c6c882a262951f5a9ed0629",
  "f1d2c8786dad41be4a7eb4a06e529b523e7a746000f92645d9331c4e0f3ab99c",
]);

const cache = new Map<string, string>();
export function sha256(word: string): string {
  let hash = cache.get(word);
  if (hash === undefined) cache.set(word, (hash = createHash("sha256").update(word).digest("hex")));
  return hash;
}

/** ¿Contiene `text` algún nombre interno, sin distinguir mayúsculas? */
export function hasInternalName(text: string, names: ReadonlySet<string> = INTERNAL_NAMES): boolean {
  const words = [...text.toLowerCase().matchAll(/\w+/g)];
  return words.some((m, i) => {
    if (names.has(sha256(m[0]))) return true;
    const end = m.index + m[0].length;
    const next = words[i + 1];
    return next?.index === end + 1 && text[end] === "-" && names.has(sha256(`${m[0]}-${next[0]}`));
  });
}
