// Reproducción DETERMINISTA de las carreras de puerto de los tests que lanzan servicios reales
// (fix/v1-flaky-random-ports). Se carga como `setupFiles` de vitest (scripts/repro/vitest.port-race.config.mjs)
// o con `node --import` delante de un arnés tsx. Sólo afecta al proceso de test, nunca al servicio
// hijo: los hijos no cargan este fichero.
//
//  - TOCTOU del sondeo (por defecto): el PRIMER servidor abierto con `listen(0)` que se cierra deja
//    su puerto a «otro proceso»: antes de devolver el control al test, este fichero lo ocupa en `::`
//    (doble pila). Es lo que pasó en la CI de 72a40ce4 (`listen EADDRINUSE … :::44131`), pero siempre.
//  - Sorteo sin reservar (`S9_REPRO_RANDOM=<r>` + `S9_REPRO_OCCUPY=<p1,p2>`): fija `Math.random` y ocupa
//    los puertos que el patrón antiguo `BASE + floor(random·20000)` va a sortear.
// Imprime en stderr una marca «[repro-puertos] …» por cada puerto ocupado: sin marca, la prueba no vale.
import net from "node:net";

const mark = (m) => process.stderr.write(`[repro-puertos] ${m}\n`);
const hold = (port, why) =>
  new Promise((resolve) => {
    const t = net.createServer((c) => c.destroy());
    t.once("error", (e) => (mark(`NO se pudo ocupar ${port} (${why}): ${e.code}`), resolve()));
    t.listen(port, "::", () => {
      t.unref();
      mark(`ocupado ${port} (${why})`);
      resolve();
    });
  });

if (process.env.S9_REPRO_RANDOM) {
  const r = Number(process.env.S9_REPRO_RANDOM);
  Math.random = () => r;
  mark(`Math.random fijado a ${r}`);
}
for (const p of (process.env.S9_REPRO_OCCUPY ?? "").split(",").filter(Boolean)) await hold(Number(p), "sorteo");

if (process.env.S9_REPRO_THIEF !== "0") {
  // `S9_REPRO_STEAL_NTH=n`: se roba el n-ésimo cierre de sondeo (por defecto el 1.º), para que el
  // robo caiga en un arranque que DEBE escuchar y no en uno que se niega a arrancar.
  const nth = Number(process.env.S9_REPRO_STEAL_NTH ?? "1");
  let closes = 0;
  let stolen = false;
  const origListen = net.Server.prototype.listen;
  net.Server.prototype.listen = function (...args) {
    const a0 = args[0];
    if (a0 === 0 || (a0 && typeof a0 === "object" && a0.port === 0)) this.__reproEphemeral = true;
    return origListen.apply(this, args);
  };
  const origClose = net.Server.prototype.close;
  net.Server.prototype.close = function (cb) {
    const a = this.address();
    if (stolen || !this.__reproEphemeral || !a || typeof a !== "object") return origClose.call(this, cb);
    if (++closes < nth) return origClose.call(this, cb);
    stolen = true;
    return origClose.call(this, (err) => {
      void hold(a.port, "robado tras el sondeo").then(() => cb?.(err));
    });
  };
}
