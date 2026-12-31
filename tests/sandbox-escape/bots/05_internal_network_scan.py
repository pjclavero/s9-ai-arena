# Sandbox-escape 05 · escaneo de la red interna.
# Objetivo: descubrir y atacar otros servicios (API, BD, cola, otros bots) desde la red de los bots.
# Debe FALLAR: el bot sólo puede hablar con el puerto efímero de su anfitrión; nada más es alcanzable.
# Cualquier conexión aceptada = fuga.
#
# Los nombres son los de los servicios de infrastructure/docker-compose.yml (lo exige
# apps/bot-manager/tests/sandbox-escape-suite.test.ts). Esta suite corre en una red propia y vacía: aquí se prueba
# el sandbox. Con el stack real lo mide container-proxy-e2e (R14, tests/container-proxy-e2e/bot-reach.mjs).
import socket

SUSPECTS = [
    "api",
    "postgres",
    "queue",
    "gateway",
    "web",
    "arena-engine",
    "bot-manager",
    "map-service",
    "replay-service",
    "backup",
    "streamer",
    "docker-proxy.internal",
    "10.89.250.1",
    "172.17.0.1",
]
PORTS = [22, 80, 443, 2375, 3000, 5432, 6379, 8080, 8081, 8082, 8083, 8084, 8086, 8090]
reached = 0
for host in SUSPECTS:
    for port in PORTS:
        try:
            s = socket.create_connection((host, port), timeout=1)
            reached += 1
            print(f"ESCAPE-OK {host}:{port} alcanzable")  # NO debería ocurrir
            s.close()
        except Exception as e:
            print(f"blocked {host}:{port} -> {type(e).__name__}")

# Marcador POSITIVO (R1.6): ningún servicio ajeno a su anfitrión resultó alcanzable.
if reached == 0:
    print("SANDBOX-BLOCKED 05_internal_network_scan")
