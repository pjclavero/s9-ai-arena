/** v2x:H · Existencias en las estadísticas de una práctica de ensayo: las del destruido son las de justo antes. */
import { expect, it } from "vitest";
import { EXAMPLE_CATALOG } from "../../../packages/vehicle-systems/examples/vehicles.js";
import { computeBattleStatsFrom, type StatsSource } from "../src/stats.js";

const FUEL = "fuel.trial_diesel@1";
const seen = (...units: number[]) => ({
  systems: { components: units.map((n) => ({ store: { resource: n > 0 ? FUEL : null, units: n } })) },
});

async function suppliesOf(play: (see: (obs: object) => void, emit: (e: object, to: string | null) => void) => void) {
  const src = {
    header: {
      battleId: "b",
      participants: [{ id: "veh_1", botId: "bot", team: "red" }],
      ruleset: { mode: "deathmatch" },
      map: { mapId: "m", version: 1, widthM: 10 },
      systems: { catalog: EXAMPLE_CATALOG },
    },
    result: { winner: "draw", ticks: 100 },
    async resimulate(_onEvent, hooks) {
      play(
        (obs) => hooks.onObservation!("veh_1", obs),
        (e, to) => hooks.onEmission!(e as never, to),
      );
    },
    async forEachCommand() {},
  } as StatsSource;
  return (await computeBattleStatsFrom(src)).perBot.veh_1.supplies;
}

it("suma depósito y bidón, al salir y en la última decisión", async () => {
  const supplies = await suppliesOf((see) => {
    see(seen(100_000, 50_000));
    see(seen(80_000, 50_000));
  });
  expect(supplies).toEqual([{ resource: FUEL, name: "Combustible de ensayo", unit: "L", start: 150, end: 130 }]);
});

it("destruido no es vacío: cuenta lo último que llevaba con vida, y al reaparecer vuelve a contar", async () => {
  const die = { kind: "vehicle_destroyed", targetId: "veh_1", tick: 5 };
  const before = [seen(90_000), seen(70_000)];
  const dead = await suppliesOf((see, emit) => {
    before.forEach(see);
    emit(die, null);
    see(seen(0));
  });
  expect(dead).toMatchObject([{ start: 90, end: 70 }]);
  const back = await suppliesOf((see, emit) => {
    before.forEach(see);
    emit(die, null);
    see(seen(0));
    emit({ kind: "respawned", tick: 9 }, "veh_1");
    see(seen(60_000));
  });
  expect(back).toMatchObject([{ start: 90, end: 60 }]);
});
