/**
 * Ejemplo del tick. TODAS las cifras son de ENSAYO: no proceden de ningún perfil oficial ni deben copiarse a uno.
 */
import type { VehicleCatalog, VehicleConfig } from "../catalog.js";
import { euToQuanta, eusToQuantaPerTick, type HeatParams, type VehicleSystemsParams } from "../tick.js";

const TRIAL_HEAT: HeatParams = { milliPerEU: 6000, coolMilliPerTick: 400, shutdownMilli: 90_000, restartMilli: 50_000 };

/** Generador de combustible, dos baterías y demanda superior a la potencia disponible. */
export const TRIAL_SYSTEMS: VehicleSystemsParams = {
  components: [
    { id: "drive_main", demandQ: eusToQuantaPerTick(60), minQ: eusToQuantaPerTick(20), priority: 1 },
    { id: "gun_main", demandQ: eusToQuantaPerTick(90), minQ: eusToQuantaPerTick(90), priority: 2, heat: TRIAL_HEAT },
    { id: "radar_a", demandQ: eusToQuantaPerTick(15), minQ: eusToQuantaPerTick(15), priority: 3 },
    { id: "radar_b", demandQ: eusToQuantaPerTick(15), minQ: eusToQuantaPerTick(15), priority: 3 },
    { id: "radio_main", demandQ: eusToQuantaPerTick(5), minQ: eusToQuantaPerTick(5), priority: 0 },
  ],
  batteries: [
    {
      id: "battery_a",
      capacityQ: euToQuanta(100),
      maxChargeQ: eusToQuantaPerTick(20),
      maxDischargeQ: eusToQuantaPerTick(60),
    },
    {
      id: "battery_b",
      capacityQ: euToQuanta(40),
      maxChargeQ: eusToQuantaPerTick(10),
      maxDischargeQ: eusToQuantaPerTick(30),
    },
  ],
  converters: [
    {
      id: "generator",
      maxOutputQ: eusToQuantaPerTick(70),
      efficiencyPermille: 350,
      source: "fuel",
      sourceUnitQ: euToQuanta(3),
    },
  ],
  burners: [],
};

/** Operación larga cualquiera a mitad: 20 unidades a 6 ticks por unidad. */
export const TRIAL_TRANSFER = { startTick: 10, ticksPerUnit: 6, totalUnits: 20, movedUnits: 0 } as const;

/**
 * Ficha de energía y combustible de uno de los dos vehículos comunes. Consumo, capacidad y generación salen de su catálogo; lo que
 * el catálogo aún no declara (prioridad, descarga, calor y de dónde saca la energía el generador) es de ENSAYO.
 */
export function trialSystemsOf(config: VehicleConfig, catalog: VehicleCatalog): VehicleSystemsParams {
  const parts = config.modules.map((m) => {
    const def = catalog.components.find((c) => `${c.id}@${c.version}` === m.moduleId);
    if (!def) throw new Error(`componente desconocido: ${m.moduleId}`);
    return { id: m.instanceId, def };
  });
  const power = parts.filter((p) => p.def.category === "power");
  return {
    components: parts
      .filter((p) => p.def.power?.passiveEUs)
      .map(({ id, def }) => {
        const demandQ = eusToQuantaPerTick(def.power!.passiveEUs!);
        const priority = def.category === "sensor" ? 2 : 1;
        // Sólo el arma lleva calor en este ejemplo.
        return { id, demandQ, minQ: demandQ, priority, ...(def.category === "weapon" ? { heat: TRIAL_HEAT } : {}) };
      }),
    batteries: power.map(({ id, def }) => ({
      id,
      capacityQ: euToQuanta(def.capacityEU!),
      maxChargeQ: eusToQuantaPerTick(10),
      maxDischargeQ: eusToQuantaPerTick(20),
    })),
    converters: power.map(({ id, def }) => ({
      id,
      maxOutputQ: eusToQuantaPerTick(def.generationEUs!),
      efficiencyPermille: 350,
      source: "fuel.trial_diesel",
      sourceUnitQ: euToQuanta(1),
    })),
    burners: parts.flatMap(({ id, def }) =>
      def.fuelUse ? [{ id, source: def.fuelUse.resource, unitsPerSecond: def.fuelUse.unitsPerSecond }] : [],
    ),
  };
}
