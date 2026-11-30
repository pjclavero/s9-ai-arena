/**
 * R361 (ADM-8) · Cuerpo de `GET /healthz` del replay-service. Lo leen el healthcheck del Compose y la API (panel
 * «Estado y avisos»). NO lleva el directorio de datos (`dir`): era una ruta interna del volumen que no necesita nadie
 * que consulte la salud. Sólo estado, servicio y si el janitor está programado.
 */
export function healthzBody(janitorScheduled: boolean) {
  return {
    status: "ok" as const,
    service: "replay-service" as const,
    janitor: janitorScheduled ? "scheduled" : "unavailable",
  };
}
