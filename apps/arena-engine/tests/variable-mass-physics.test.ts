/**
 * Bloque 27 · cambiar la masa de un cuerpo de Rapier en marcha. Es la condición para tener depósitos que se vacían: si
 * esto no fuera exacto y repetible, ningún replay con combustible se podría verificar.
 *
 * Se compara la instantánea BINARIA del mundo entero (contactos y solver incluidos), no poses redondeadas.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { initPhysics, PhysicsWorld } from "../src/sim/physics.js";

beforeAll(async () => {
  await initPhysics();
});

const R = 1.6;
const CAPS = { maxSpeedMs: 9, accelerationMs2: 6, turnRateRads: 1.2 };
const bytes = (w: PhysicsWorld) => Buffer.from((w as any).world.takeSnapshot()).toString("base64");

/** Dos vehículos que chocan de frente y se empujan contra un muro: contactos mantenidos, no sólo un golpe. */
function world(massA: number, massB: number): PhysicsWorld {
  const w = new PhysicsWorld();
  w.addWall("w", { x: 30, y: 0 }, 1, 20);
  w.addVehicle("a", { x: 0, y: 0 }, 0, R, massA);
  w.addVehicle("b", { x: 12, y: 0.7 }, Math.PI, R, massB);
  return w;
}
function step(w: PhysicsWorld, t: number) {
  w.driveVehicle("a", 1, t % 90 < 30 ? 0.2 : -0.1, CAPS);
  w.driveVehicle("b", t < 120 ? 1 : 0.2, 0, CAPS);
  w.step();
}
/** Masa de un depósito que se vacía: cambia a escalones irregulares, como el consumo real. */
const massAt = (t: number) => 3370 - Math.floor((t * 7) / 3) * 0.8;

describe("masa variable en Rapier", () => {
  it("la inercia es la del disco con la masa nueva y el centro no se mueve", () => {
    const w = world(3370, 2000);
    const body = w.get("a")!.rb;
    for (const m of [3370, 3000.5, 1500, 4000]) {
      w.setVehicleMass("a", m);
      step(w, 0);
      expect(body.mass() / m).toBeCloseTo(1, 6);
      expect(body.principalInertia() / (0.5 * m * R * R)).toBeCloseTo(1, 5);
      expect([body.localCom().x, body.localCom().y]).toEqual([0, 0]);
    }
    w.free();
  });

  it("cambiarla antes de un paso equivale, bit a bit, a haber nacido con ella", () => {
    const born = world(2500, 2000);
    const changed = world(3370, 2000);
    // Cuerpos que ya han dado pasos: si no, Rapier aún usaría la masa de la creación.
    for (const w of [born, changed]) for (let i = 0; i < 5; i++) w.step();
    changed.setVehicleMass("a", 2500);
    for (let t = 0; t < 300; t++) {
      step(born, t);
      step(changed, t);
      for (const id of ["a", "b"]) expect(changed.pose(id)).toEqual(born.pose(id));
    }
    born.free();
    changed.free();
  });

  it("la misma secuencia de cambios, con choques de por medio, da el mismo mundo bit a bit", () => {
    const run = (vary: boolean) => {
      const w = world(massAt(0), 2000);
      const out: string[] = [];
      let touched = 0;
      for (let t = 0; t < 600; t++) {
        if (vary) w.setVehicleMass("a", massAt(t));
        step(w, t);
        touched += w.solverFingerprint().contactPairs > 0 ? 1 : 0;
        if (t % 50 === 49) out.push(bytes(w));
      }
      w.free();
      return { out, touched };
    };
    const first = run(true);
    expect(first.touched).toBeGreaterThan(100);
    expect(run(true).out).toEqual(first.out);
    // Control: la masa sí influye en lo que pasa.
    expect(run(false).out).not.toEqual(first.out);
  });

  it("cuenta en el choque siguiente: el más ligero sale más despedido", () => {
    const push = (mass: number) => {
      const w = new PhysicsWorld();
      w.addVehicle("a", { x: 0, y: 0 }, 0, R, 3000);
      w.addVehicle("b", { x: 2 * R + 0.1, y: 0 }, 0, R, 3000);
      for (let i = 0; i < 3; i++) w.step(); // el cuerpo ya no es nuevo: no vale la masa de su creación
      w.get("a")!.rb.setLinvel({ x: 9, y: 0 }, true);
      w.setVehicleMass("b", mass);
      for (let i = 0; i < 3; i++) w.step();
      const v = w.pose("b")!.velocity.x;
      w.free();
      return v;
    };
    expect(push(3000)).toBeGreaterThan(0);
    expect(push(1500)).toBeGreaterThan(push(3000) * 1.1);
  });

  it("rechaza un cuerpo desconocido, un muro o una masa imposible", () => {
    const w = world(3000, 2000);
    for (const [id, m] of [
      ["nadie", 1],
      ["w", 1],
      ["a", 0],
      ["a", -1],
      ["a", NaN],
      ["a", Infinity],
    ] as const) {
      // prettier-ignore
      expect(() => w.setVehicleMass(id, m)).toThrow();
    }
    w.free();
  });
});
