/**
 * Centinela — enumera su propio vehículo y mueve cada montura por separado: barre a velocidad constante mientras no ve a
 * nadie y apunta por ángulo en cuanto su radar capta algo. Ahorra combustible cuando queda poco.
 *
 * Es el mismo bot que example-bots/python/sentinel.py: con las mismas observaciones envían los mismos mensajes.
 * En una batalla clásica, sin sistemas del vehículo, usa la torreta de siempre.
 */
import { ArenaBot, angleDiff, angleTo, distance, findComponents } from "@arena/sdk";

const AIM_TOLERANCE_RAD = 0.05;
const LOW_FUEL = 0.2;

const clampSteer = (v) => Math.max(-1, Math.min(1, v));

export class SentinelBot extends ArenaBot {
  static ARCHETYPE = "gunner";

  vehicleSystems = true;
  mapCenter = { x: 60, y: 40 };
  weaponSlots = [];

  onWelcome(welcome) {
    this.mapCenter = { x: welcome.map.widthM / 2, y: welcome.map.heightM / 2 };
    this.weaponSlots = welcome.vehicle.modules.filter((m) => m.category === "weapon").map((m) => m.slot);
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
    const move = { throttle: close ? 0 : this.cruise(observation), steer };

    if (!this.systemsActive) {
      return target ? { move, turret: { targetPoint: target.position }, fire: this.weaponSlots } : { move };
    }

    const orders = [];
    const fire = [];
    const weapons = findComponents(observation, "fire", true);
    for (const mount of findComponents(observation, "aim", true)) {
      if (!target) {
        orders.push(this.spin(mount.instanceId, mount.mount.turretRateRads / 2));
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

  /** Más despacio si el depósito de combustible más vacío está casi a cero. */
  cruise(observation) {
    const tanks = findComponents(observation, "store").filter(
      (c) => c.store?.feeds && c.store.resource?.startsWith("fuel."),
    );
    return tanks.some((c) => c.store.fill < LOW_FUEL) ? 0.3 : 0.8;
  }
}

export default SentinelBot;
