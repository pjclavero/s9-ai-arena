/**
 * Ejemplo del tick. TODAS las cifras son de ENSAYO: no proceden de ningún perfil oficial ni deben copiarse a uno.
 */
import {
  euToQuanta,
  eusToQuantaPerTick,
  systemsParamsOf,
  type HeatParams,
  type VehicleSystemsParams,
} from "../tick.js";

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

/** La de verdad: la misma que usa el motor. */
export const trialSystemsOf = systemsParamsOf;
