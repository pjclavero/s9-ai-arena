/**
 * Centinela — enumera su propio vehículo y mueve cada montura por separado: barre a velocidad constante mientras no ve a
 * nadie y apunta por ángulo en cuanto su radar capta algo. Si sólo tiene una señal (calor, una forma, una radio), mira hacia
 * ella sin disparar: no sabe de quién es. Sin nadie a la vista se para a reparar. Ahorra combustible cuando queda poco.
 *
 * Es el mismo bot que example-bots/python/sentinel.py: con las mismas observaciones envían los mismos mensajes.
 * En una batalla clásica, sin sistemas del vehículo, usa la torreta de siempre.
 */
import { ArenaBot, angleDiff, angleTo, distance, findComponents } from "@arena/sdk";

const AIM_TOLERANCE_RAD = 0.05;
const LOW_FUEL = 0.2;
/** Una orden sale un ciclo tarde y se ve en marcha al siguiente: antes de eso, repetirla sólo daría `busy`. */
const ORDER_VISIBLE_TICKS = 6;
const VEHICLE_SIGNALS = ["echo", "shape", "heat", "transmission"];

const clampSteer = (v) => Math.max(-1, Math.min(1, v));

export class SentinelBot extends ArenaBot {
  static ARCHETYPE = "gunner";

  vehicleSystems = true;
  mapCenter = { x: 60, y: 40 };
  weaponSlots = [];
  repairAskedAt = -Infinity;
  noSupplies = false;

  onWelcome(welcome) {
    this.mapCenter = { x: welcome.map.widthM / 2, y: welcome.map.heightM / 2 };
    this.weaponSlots = welcome.vehicle.modules.filter((m) => m.category === "weapon").map((m) => m.slot);
    this.repairAskedAt = -Infinity;
    this.noSupplies = false;
  }

  onObservation(observation) {
    const me = observation.self;
    // El radar también ve a los compañeros: son los únicos contactos que llevan `team`.
    const contacts = (observation.sensors?.radar ?? []).flatMap((r) => r.contacts).filter((c) => !c.team);
    let target = null;
    for (const c of contacts) {
      if (!target || distance(me.position, c.position) < distance(me.position, target.position)) target = c;
    }

    const goal = target ? target.position : this.mapCenter;
    const steer = clampSteer(angleDiff(me.heading, angleTo(me.position, goal)));
    const close = distance(me.position, goal) < (target ? 30 : 10);
    let move = { throttle: close ? 0 : this.cruise(observation), steer };

    if (!this.systemsActive) {
      return target ? { move, turret: { targetPoint: target.position }, fire: this.weaponSlots } : { move };
    }

    // Puede quedar algún repuesto y no llegar para un punto de salud: sin esto se quedaría parado pidiéndolo.
    if (observation.systems.results.some((r) => r.code === "no_supplies")) this.noSupplies = true;
    const orders = [];
    const fire = [];
    const fix = target || this.noSupplies ? null : this.repairPlan(observation);
    if (fix) {
      move = { throttle: 0, steer: 0 };
      const visible = observation.tick - this.repairAskedAt >= ORDER_VISIBLE_TICKS;
      if (visible && observation.systems.activeOrders.length === 0) {
        orders.push(this.repair(fix.kit, fix.part));
        this.repairAskedAt = observation.tick;
      }
    }
    const hint = this.strongestSignal(observation);
    const weapons = findComponents(observation, "fire", true);
    for (const mount of findComponents(observation, "aim", true)) {
      if (!target) {
        if (hint) orders.push(this.aim(mount.instanceId, hint.bearingRad));
        else orders.push(this.spin(mount.instanceId, mount.mount.turretRateRads / 2));
        continue;
      }
      const bearing = angleTo(me.position, target.position);
      orders.push(this.aim(mount.instanceId, bearing));
      const facing = me.heading + mount.mount.facingRad + mount.mount.offsetRad;
      if (Math.abs(angleDiff(facing, bearing)) > AIM_TOLERANCE_RAD) continue;
      for (const weapon of weapons) {
        const carried = weapon.linkedTo === mount.instanceId || weapon.instanceId === mount.instanceId;
        if (carried && weapon.readyInTicks === 0 && weapon.supplyUnits > 0) fire.push(weapon.slot);
      }
    }
    return { move, fire, orders };
  }

  /** Con qué kit y qué pieza: la más dañada que aún se pueda arreglar. `null` si no hay nada que hacer. */
  repairPlan(observation) {
    const kit = findComponents(observation, "repair", true).find((c) => c.supplyUnits > 0);
    if (!kit) return null;
    let worst = null;
    for (const c of observation.systems.components) {
      if (c === kit || c.carrier || c.integrity >= 1 || (c.repairLeft ?? 1) <= 0) continue;
      if (!worst || c.integrity < worst.integrity) worst = c;
    }
    return worst && { kit: kit.instanceId, part: worst.instanceId };
  }

  /** La señal más fuerte de un vehículo, sea de quien sea. */
  strongestSignal(observation) {
    let best = null;
    for (const s of observation.systems.signals) {
      if (VEHICLE_SIGNALS.includes(s.kind) && (!best || s.intensity > best.intensity)) best = s;
    }
    return best;
  }

  /** Más despacio si el depósito de combustible más vacío está casi a cero. */
  cruise(observation) {
    const tanks = findComponents(observation, "store").filter(
      (c) => c.store?.feeds && c.store.resource?.startsWith("fuel."),
    );
    return tanks.some((c) => c.store.fill < LOW_FUEL) ? 0.3 : 0.8;
  }
}

export default SentinelBot;
