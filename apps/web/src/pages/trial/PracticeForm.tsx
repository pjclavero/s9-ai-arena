/** v2x:H · Lanzar un uno contra uno de práctica con vehículos montados en esta versión de la variante. */
import { useState } from "react";
import { api, type Me } from "../../api.js";
import { ResourceView, useResource } from "../../resource.js";
import { Button, EmptyState, Field, FormError, Panel } from "../../ui/primitives.js";
import { findPreset, RULES_LIMITS } from "../../../../../packages/game-rules/battle-rules.js";
import type { TerrainDef } from "../../../../../packages/vehicle-systems/catalog.js";
import { refOf } from "./catalog-fields.js";
import type { Variant } from "./TrialPage.js";

interface OwnBot {
  id: string;
  name: string;
  ownerId?: string;
  latestPublishedVersion?: number | null;
}
interface MapVersion {
  mapId: string;
  name?: string;
  version: number;
  state: string;
  retired?: boolean;
  modeCompatibility?: Record<string, { ok: boolean }>;
}
interface Ready extends OwnBot {
  vehicles: { revision: number; name?: string }[];
}
interface Side {
  botId: string;
  revision: number;
}

const MODE = "deathmatch";
/** Sin reaparición: con el catálogo de ensayo no se puede rearmar a todos. */
const RULES = { preset: "duel", teamSize: 1 };
const LIMITS = {
  botCredits: { label: "Créditos máximos por bot", what: "los créditos" },
  botMassKg: { label: "Masa máxima por bot (kg)", what: "la masa" },
};
type Limits = Record<keyof typeof LIMITS, string>;

/** El mismo duelo; con algún límite, como reglas personalizadas, que son las que los admiten. */
function practiceRules(limits: Limits): { rules?: object; error?: string } {
  const chosen: Partial<Record<keyof Limits, number>> = {};
  for (const key of Object.keys(LIMITS) as (keyof Limits)[]) {
    const text = limits[key].trim();
    if (text === "") continue;
    const { min, max } = RULES_LIMITS[key];
    const n = /^\d+$/.test(text) ? Number(text) : NaN;
    if (!(n >= min && n <= max))
      return { error: `El límite de ${LIMITS[key].what} va de ${min} a ${max}, sin decimales.` };
    chosen[key] = n;
  }
  if (Object.keys(chosen).length === 0) return { rules: RULES };
  return { rules: { preset: "custom", teamSize: 1, params: { ...findPreset(RULES.preset)!.params, ...chosen } } };
}

export function PracticeForm({ variant, me }: { variant: Variant; me: Me }) {
  const [res, reload] = useResource(async () => {
    const [bots, maps, rulesets] = await Promise.all([
      api<{ items: OwnBot[] }>("GET", `/bots?limit=100&ownerId=${me.id}`),
      api<{ items: MapVersion[] }>("GET", "/maps?limit=100"),
      api<{ items: { id: string; mode: string | null }[] }>("GET", "/rulesets"),
    ]);
    const own = bots.items.filter((b) => b.ownerId === me.id && b.latestPublishedVersion);
    const ready: Ready[] = [];
    for (const b of own) {
      const { items } = await api<{
        items: { revision: number; catalogId: string; catalogVersion: number; config: { name?: string } }[];
      }>("GET", `/bots/${b.id}/vehicles`);
      const vehicles = items
        .filter((v) => v.catalogId === variant.id && v.catalogVersion === variant.version)
        .map((v) => ({ revision: v.revision, name: v.config.name }));
      if (vehicles.length > 0) ready.push({ ...b, vehicles });
    }
    return {
      ready,
      maps: maps.items.filter((m) => m.state === "published" && !m.retired && m.modeCompatibility?.[MODE]?.ok),
      rulesetId: rulesets.items.find((r) => r.mode === MODE)?.id,
    };
  }, [variant.id, variant.version, me.id]);
  return (
    <Panel data-testid="trial-practice">
      <h3>Jugar una práctica</h3>
      <p>Uno contra uno, a una vida. Cada bot juega con su última versión publicada.</p>
      <Button onClick={() => reload()}>Actualizar la lista</Button>
      <ResourceView resource={res} label="lo que puede jugar" onRetry={reload}>
        {({ ready, maps, rulesetId }) =>
          ready.length < 2 ? (
            <EmptyState message="Necesitas dos bots publicados, cada uno con un vehículo montado con esta versión." />
          ) : maps.length === 0 || !rulesetId ? (
            <EmptyState message="No hay ningún mapa publicado para jugar uno contra uno." />
          ) : (
            <Launch ready={ready} maps={maps} rulesetId={rulesetId} terrains={variant.content.terrains ?? []} />
          )
        }
      </ResourceView>
    </Panel>
  );
}

function Launch(props: { ready: Ready[]; maps: MapVersion[]; rulesetId: string; terrains: TerrainDef[] }) {
  const { ready, maps, rulesetId, terrains } = props;
  const first = (b: Ready): Side => ({ botId: b.id, revision: b.vehicles[0].revision });
  const [sides, setSides] = useState<[Side, Side]>([first(ready[0]), first(ready[1])]);
  const [map, setMap] = useState(0);
  const [terrain, setTerrain] = useState("");
  const [limits, setLimits] = useState<Limits>({ botCredits: "", botMassKg: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const same = sides[0].botId === sides[1].botId;
  const set = (i: number, s: Side) => setSides(sides.map((x, j) => (j === i ? s : x)) as [Side, Side]);
  const botOf = (s: Side) => ready.find((b) => b.id === s.botId)!;
  async function play() {
    if (busy) return;
    const { rules, error: wrong } = practiceRules(limits);
    if (wrong) return setError(new Error(wrong));
    setBusy(true);
    setError(null);
    try {
      const made = await api<{ id: string }>("POST", "/battles", {
        mode: MODE,
        rulesetId,
        rules,
        mapId: maps[map].mapId,
        mapVersion: maps[map].version,
        participants: sides.map((s, i) => ({
          botId: s.botId,
          version: botOf(s).latestPublishedVersion,
          team: i === 0 ? "red" : "blue",
        })),
        trial: { vehicles: sides, ...(terrain ? { terrain } : {}) },
      });
      window.location.hash = `#/battles/${made.id}`;
    } catch (e) {
      setError(e);
      setBusy(false);
    }
  }
  return (
    <>
      {sides.map((s, i) => (
        <div key={i}>
          <Field label={`Bot ${i + 1}`}>
            {(c) => (
              <select
                {...c}
                value={s.botId}
                onChange={(e) => set(i, first(ready.find((b) => b.id === e.target.value)!))}
              >
                {ready.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field label={`Vehículo del bot ${i + 1}`}>
            {(c) => (
              <select {...c} value={s.revision} onChange={(e) => set(i, { ...s, revision: Number(e.target.value) })}>
                {botOf(s).vehicles.map((v) => (
                  <option key={v.revision} value={v.revision}>
                    {v.revision}
                    {v.name ? ` · ${v.name}` : ""}
                  </option>
                ))}
              </select>
            )}
          </Field>
        </div>
      ))}
      <Field label="Mapa">
        {(c) => (
          <select {...c} value={map} onChange={(e) => setMap(Number(e.target.value))}>
            {maps.map((m, i) => (
              <option key={`${m.mapId}@${m.version}`} value={i}>
                {m.name ?? m.mapId} (versión {m.version})
              </option>
            ))}
          </select>
        )}
      </Field>
      {terrains.length > 0 && (
        <Field label="Suelo" hint="El mismo en todo el mapa.">
          {(c) => (
            <select {...c} value={terrain} onChange={(e) => setTerrain(e.target.value)}>
              <option value="">Normal</option>
              {terrains.map((t) => (
                <option key={refOf(t)} value={refOf(t)}>
                  {t.name}
                </option>
              ))}
            </select>
          )}
        </Field>
      )}
      {(Object.keys(LIMITS) as (keyof Limits)[]).map((key) => (
        <Field
          key={key}
          label={LIMITS[key].label}
          hint="Opcional. Cuenta todo lo que lleva el vehículo al salir, también la carga."
        >
          {(c) => (
            <input
              {...c}
              inputMode="numeric"
              autoComplete="off"
              value={limits[key]}
              onChange={(e) => setLimits({ ...limits, [key]: e.target.value })}
            />
          )}
        </Field>
      ))}
      {same && <p className="warn">Elige dos bots distintos.</p>}
      <FormError error={error} data-testid="trial-practice-error" />
      <Button onClick={() => void play()} disabled={same} aria-disabled={busy}>
        Lanzar la batalla
      </Button>
    </>
  );
}
