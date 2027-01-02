#!/usr/bin/env python3
"""Turnos de prueba en una máquina compartida: varias a la vez, sin pisarse y sin ahogar a las vecinas.

    lab.py [--clase ligera|media|pesada|exclusiva] [--disco] [--equipo X] [--max SEG] ORDEN…
    lab.py --estado      qué corre, qué espera y a qué nivel está el aforo
    lab.py --resumen     tiempos y consumo de lo ya ejecutado, por clase

Sin servicio permanente: cada invocación vigila su propio trabajo y, entre todas, la cola. El estado son
ficheros; quien está vivo tiene cogido el cerrojo (flock) del suyo, y el núcleo lo suelta si muere. Por eso
un turno abandonado se reconoce sin adivinar por PID ni por nombre, y lo recoge cualquiera.

Cada trabajo corre en su propio «scope» de systemd: el límite de memoria y CPU, y la limpieza, alcanzan
exactamente a sus procesos, también a los que se fueron con setsid. Su TMPDIR es suyo y se borra al salir.

Salida: el código de la orden; 124 si agota su tiempo; 75 si no hubo turno o se cortó por presión.
Guía: docs/development/lab.md
"""
import fcntl
import json
import os
import shutil
import signal
import subprocess
import sys
import time

E = os.environ
UID = os.getuid()
DIR = E.get("LAB_DIR") or os.path.join(E.get("XDG_RUNTIME_DIR") or "/tmp", f"s9-lab-{UID}")
REGISTRO = E.get("LAB_REGISTRO") or os.path.expanduser("~/.local/state/s9-lab/registro.jsonl")
GUARDIA = E.get("LAB_GUARD", "")  # orden que imprime PRODGUARD_OK si las máquinas vecinas admiten carga
CIERRE = E.get("LAB_CIERRE", "")  # HHMM-HHMM sin trabajos (copias de seguridad)
VIEJO = E.get("LAB_CERROJO_VIEJO", "")  # cerrojo del turno único: se respeta mientras alguien lo use
SYSTEMD = not E.get("LAB_SIN_SYSTEMD")  # sólo para las pruebas de la cola
CADA = float(E.get("LAB_GUARD_CADA", "20"))  # segundos entre lecturas de la guardia
VIGENTE = CADA + 15  # una lectura más vieja no vale para empezar nada

# puntos: lo que ocupa del aforo · mem: lo que se reserva (MB) · workers: hilos internos de las herramientas
CLASES = {
    "ligera": dict(puntos=1, mem=500, workers=1, cpu=150, tope=2000),
    "media": dict(puntos=2, mem=1000, workers=1, cpu=300, tope=2500),
    "pesada": dict(puntos=3, mem=1600, workers=2, cpu=300, tope=2500),
    "exclusiva": dict(puntos=0, mem=1600, workers=2, cpu=300, tope=2500),
}
AFORO = {0: 0, 1: 3, 2: 5, 3: 6}  # puntos admitidos en cada nivel (medido: una pesada y una media van bien a la vez)
NIVEL_MAX = int(E.get("LAB_NIVEL_MAX", "2"))
MAX_TRABAJOS = 3  # todos cuentan, también las ligeras
SUELO_MB = 2500  # memoria libre sin la que no empieza nada, sea de la clase que sea
MARGEN_MB = 1200  # lo que tiene que quedar libre además de lo que reserva el trabajo
# Segundos que el primero de la cola, si no cabe, deja pasar a otros. Una medición en exclusiva para a todos
# mientras se vacía la máquina: cede más.
CEDE = [float(x) for x in E.get("LAB_CEDE", "90,600").split(",")]
SUBE_TRAS = 3  # lecturas buenas seguidas para recuperar un nivel


def leer(p):
    try:
        with open(p) as f:
            return f.read()
    except OSError:
        return ""


def leer_json(p, defecto):
    try:
        return json.loads(leer(p))
    except ValueError:
        return defecto


def escribir(p, dato):
    tmp = f"{p}.{os.getpid()}"
    with open(tmp, "w") as f:
        json.dump(dato, f, ensure_ascii=False)
    os.replace(tmp, p)


def coger(f, modo=fcntl.LOCK_EX | fcntl.LOCK_NB):
    try:
        fcntl.flock(f, modo)
        return True
    except OSError:
        return False


class Mutex:
    def __enter__(self):
        self.f = open(f"{DIR}/mutex", "a")
        fcntl.flock(self.f, fcntl.LOCK_EX)

    def __exit__(self, *_):
        self.f.close()


def psi(recurso, clase="full", campo="avg10"):
    for linea in leer(f"/proc/pressure/{recurso}").splitlines():
        if linea.startswith(clase):
            return float(dict(x.split("=") for x in linea.split()[1:])[campo])
    return 0.0


def memoria():
    for linea in leer("/proc/meminfo").splitlines():
        if linea.startswith("MemAvailable"):
            return int(linea.split()[1]) // 1024
    return 0


# ── trabajos ────────────────────────────────────────────────────────────────
def unidad(ident):
    return f"s9lab-{ident}.scope"


def cgrupo(t):
    return f"/sys/fs/cgroup/user.slice/user-{UID}.slice/user@{UID}.service/app.slice/{unidad(t['id'])}"


def arranque(pid):
    """Cuándo nació el proceso (ticks): con el PID, lo identifica aunque el número se reutilice."""
    campos = leer(f"/proc/{pid}/stat").rpartition(")")[2].split()
    return campos[19] if len(campos) > 19 else ""


def parar(t):
    """Para SÓLO los procesos del trabajo: por su scope o, sin systemd, por su grupo. Dice si ya no queda ninguno."""
    if SYSTEMD:
        subprocess.run(["systemctl", "--user", "stop", unidad(t["id"])], capture_output=True)
        if leer(f"{cgrupo(t)}/cgroup.procs").strip():  # systemctl no llega (p. ej. sin XDG_RUNTIME_DIR): por el núcleo
            try:
                with open(f"{cgrupo(t)}/cgroup.kill", "w") as f:
                    f.write("1")
            except OSError:
                pass
            time.sleep(0.5)
        subprocess.run(["systemctl", "--user", "reset-failed", unidad(t["id"])], capture_output=True)
        return not leer(f"{cgrupo(t)}/cgroup.procs").strip()
    if t.get("pgid"):
        nacio = arranque(t["pgid"])
        if nacio and nacio != t.get("arranque"):
            return True  # el número es ahora de otro: el nuestro ya no existe
        for s in (signal.SIGTERM, signal.SIGKILL):
            try:
                os.killpg(t["pgid"], s)
            except OSError:
                return True
            time.sleep(0.2)
    return True


def borrar_tmp(t):
    """Borra el TMPDIR del trabajo, si de verdad es el suyo. Devuelve los KB que ocupaba."""
    d = t.get("tmp", "")
    if os.path.basename(d) != f"lab-{t['id']}" or os.path.islink(d) or not os.path.isdir(d):
        return 0
    kb = sum(os.lstat(os.path.join(a, x)).st_blocks // 2 for a, _, fs in os.walk(d) for x in fs)
    shutil.rmtree(d, ignore_errors=True)
    return kb


def anotar(fila):
    os.makedirs(os.path.dirname(REGISTRO), exist_ok=True)
    if os.path.exists(REGISTRO) and os.path.getsize(REGISTRO) > 5_000_000:
        os.replace(REGISTRO, REGISTRO + ".1")
    with open(REGISTRO, "a") as f:
        f.write(json.dumps(fila, ensure_ascii=False) + "\n")


def trabajos():
    """Todos los turnos vivos. Recoge los abandonados. Se llama con el mutex cogido."""
    vivos = []
    for n in sorted(os.listdir(DIR)):
        if not n.startswith("t-"):
            continue
        p = f"{DIR}/{n}"
        try:
            f = open(p, "a+")
        except OSError:
            continue
        with f:
            if coger(f):  # nadie lo sujeta: su vigilante murió
                try:
                    if os.stat(p).st_ino != os.fstat(f.fileno()).st_ino:
                        continue
                except OSError:
                    continue  # terminó bien mientras lo mirábamos
                f.seek(0)
                try:
                    t = json.loads(f.read())
                except ValueError:
                    t = None
                if t:
                    if t["estado"] == "corre":
                        if not parar(t):
                            print(f"lab: no puedo parar el turno abandonado {t['id']}: sigue ocupando sitio", file=sys.stderr)
                            vivos.append(t)
                            continue
                        anotar({**t, "fin": time.time(), "rc": None, "motivo": "abandonado", "tmp_kb": borrar_tmp(t)})
                    print(f"lab: recogido el turno abandonado de {t['equipo']} ({t['id']})", file=sys.stderr)
                try:
                    os.unlink(p)
                except FileNotFoundError:
                    pass
                continue
            f.seek(0)
            try:
                vivos.append(json.loads(f.read()))
            except ValueError:
                pass
    return vivos


def orden_de_cola(todos):
    """Primero quien menos turnos ocupa ahora y menos ha usado en la última media hora; después, por llegada."""
    usado = leer_json(f"{DIR}/uso.json", {})
    hace = time.time() - 1800
    activos = [t for t in todos if t["estado"] == "corre"]

    def clave(t):
        ocupa = sum(1 for a in activos if a["equipo"] == t["equipo"])
        seg = sum(s for cuando, s in usado.get(t["equipo"], []) if cuando > hace)
        # Quien lleva mucho esperando pasa delante: nadie se queda sin turno.
        return (0 if time.time() - t["llega"] > 600 else 1, ocupa, int(seg // 300), t["llega"])

    return sorted((t for t in todos if t["estado"] == "espera"), key=clave)


def cabe(t, activos, n):
    """None si puede empezar; si no, el motivo."""
    nivel = n["nivel"]
    if time.time() - n["cuando"] > VIGENTE:
        return "esperando a la guardia"
    if nivel < 1:
        return "hay presión en la infraestructura"
    if any(a["clase"] == "exclusiva" for a in activos):
        return "hay una medición en exclusiva"
    if t["clase"] == "exclusiva" and activos:
        return "espera a quedarse sola"
    if len(activos) >= min(MAX_TRABAJOS, nivel):
        return f"ya hay {min(MAX_TRABAJOS, nivel)} trabajos"
    if sum(CLASES[a["clase"]]["puntos"] for a in activos) + CLASES[t["clase"]]["puntos"] > AFORO[nivel]:
        return f"aforo completo (nivel {nivel})"
    if t["disco"] and any(a["disco"] for a in activos):
        return "ya hay un trabajo de mucho disco"
    # Lo que los activos todavía no han gastado de su reserva también cuenta.
    pendiente = sum(max(0, CLASES[a["clase"]]["mem"] - a.get("mem_ahora", 0)) for a in activos)
    libre = memoria() - pendiente
    if libre < max(SUELO_MB, CLASES[t["clase"]]["mem"] + MARGEN_MB):
        return f"poca memoria libre ({libre} MB sin comprometer)"
    return None


def esperan_con_el_antiguo():
    """¿Hay alguien bloqueado en el cerrojo del turno único? Va delante: llegó antes y no puede ver esta cola."""
    try:
        nodo = f":{os.stat(VIEJO).st_ino}"
    except OSError:
        return False
    return any("->" in x and any(c.endswith(nodo) for c in x.split()) for x in leer("/proc/locks").splitlines())


# ── vigilancia ──────────────────────────────────────────────────────────────
def cerrado():
    if not CIERRE:
        return False
    a, b = CIERRE.split("-")
    h = time.strftime("%H%M")
    return a <= h < b if a <= b else h >= a or h < b


def vigilar():
    """Actualiza el nivel del aforo. Lo hace UN proceso cada vez; los demás leen el resultado."""
    p = f"{DIR}/nivel.json"
    ahora = leer_json(p, {"nivel": 1, "malas": 0, "buenas": 0, "cuando": 0, "cortar": [], "texto": ""})
    urgente = ""
    if memoria() < 800:
        urgente = f"quedan {memoria()} MB de memoria"
    elif psi("memory") > 20:
        urgente = f"paginación real: PSI de memoria {psi('memory')}"
    if not urgente and time.time() - ahora["cuando"] < CADA:
        return ahora
    with open(f"{DIR}/guardia", "a") as f:
        if not coger(f):
            return ahora
        ahora = leer_json(p, ahora)
        if not urgente and time.time() - ahora["cuando"] < CADA:
            return ahora
        if urgente and time.time() - ahora["cuando"] < 5:
            return ahora
        texto, bien = urgente or "sin guardia externa", not urgente
        if bien and GUARDIA:
            try:
                r = subprocess.run(["bash", "-c", GUARDIA], capture_output=True, text=True, timeout=110, stdin=subprocess.DEVNULL)
                texto = " ".join(r.stdout.split())
            except subprocess.TimeoutExpired:
                texto = "la guardia no responde"
            bien = "PRODGUARD_OK" in texto.split()
        n = {**ahora, "cuando": time.time(), "texto": texto[:400], "cortar": []}
        if bien:
            n["malas"], n["buenas"] = 0, ahora["buenas"] + 1
            if n["nivel"] < 1:
                n["nivel"], n["buenas"] = 1, 0
            elif n["buenas"] >= SUBE_TRAS and n["nivel"] < NIVEL_MAX:
                n["nivel"], n["buenas"] = n["nivel"] + 1, 0
        else:
            n["malas"], n["buenas"], n["nivel"] = ahora["malas"] + 1, 0, 0
            with Mutex():
                activos = sorted((t for t in trabajos() if t["estado"] == "corre"), key=lambda t: -t["empieza"])
            # Presión sostenida: se corta el último en entrar y se vuelve a mirar. Uno solo aguanta una lectura más.
            if activos and (urgente or n["malas"] >= (2 if len(activos) > 1 else 3)):
                n["cortar"] = [activos[0]["id"]]
        n["nivel"] = min(n["nivel"], NIVEL_MAX)
        if n["nivel"] != ahora["nivel"] or n["cortar"]:
            with open(f"{DIR}/niveles.log", "a") as log:
                print(time.strftime("%F %T"), f"{ahora['nivel']}->{n['nivel']}", f"corta={n['cortar']}", n["texto"], file=log)
        escribir(p, n)
        return n


# ── clase por defecto ───────────────────────────────────────────────────────
def deducir(orden):
    """Clase y peso de disco cuando no se declaran. Ante la duda, más pesada."""
    texto = " ".join(orden)
    disco = any(x in texto for x in ("npm ci", "npm install", "git worktree", "prettier --check .", "du -", "check:fast", "typecheck", "/tsc", "tsc "))
    if "bench" in texto or "--cpu-prof" in texto:
        return "exclusiva", disco
    if "vitest" in texto and not any(x in texto for x in ("&&", ";", "for ")):
        rutas = [a for a in orden if os.path.exists(a) and not a.endswith(("vitest", "vitest.mjs", "node"))]
        if not rutas or len(rutas) > 6 or any(os.path.isdir(a) for a in rutas):
            return "pesada", disco
        if any("startTestDb" in leer(a) for a in rutas):
            return "media", disco
        return ("ligera" if len(rutas) <= 3 else "media"), disco
    if any(x in texto for x in ("playwright", "chrom", "docker", "vite build", "npm ci", "npm install")):
        return "pesada", disco
    return "media", disco


def equipo_por_defecto():
    partes = os.getcwd().split("/worktrees/")
    return (partes[1].split("/")[0] if len(partes) > 1 else os.path.basename(os.getcwd())) or "?"


# ── órdenes ─────────────────────────────────────────────────────────────────
def estado():
    with Mutex():
        todos = trabajos()
    n = vigilar()
    print(f"nivel {n['nivel']} de {NIVEL_MAX} · {n['texto']}")
    activos = [t for t in todos if t["estado"] == "corre"]
    for t in activos:
        print(f"  corre  {t['equipo']:<24} {t['clase']:<9} {time.time() - t['empieza']:5.0f} s  {t['orden'][:90]}")
    antiguos, delante = bool(VIEJO) and esperan_con_el_antiguo(), ""
    for t in orden_de_cola(todos):
        motivo = cabe(t, activos, n)
        if motivo is None:
            motivo = "pasan antes los del turno antiguo" if antiguos else f"va detrás de {delante}" if delante else "le toca"
            delante = delante or t["equipo"]
        print(f"  espera {t['equipo']:<24} {t['clase']:<9} {time.time() - t['llega']:5.0f} s  {motivo}")
    return 0


def resumen():
    filas = [json.loads(x) for x in leer(REGISTRO).splitlines()]
    med = lambda v: sorted(v)[len(v) // 2] if v else 0
    print(f"{'clase':<10}{'n':>5}{'espera med':>12}{'espera máx':>12}{'dura med':>10}{'mem máx MB':>12}{'rojos':>7}{'cortados':>10}")
    for c in CLASES:
        f = [x for x in filas if x["clase"] == c]
        if f:
            esp = [x["empieza"] - x["llega"] for x in f]
            print(
                f"{c:<10}{len(f):>5}{med(esp):>12.0f}{max(esp):>12.0f}{med([x['fin'] - x['empieza'] for x in f]):>10.0f}"
                f"{max(x.get('mem_mb', 0) for x in f):>12}{sum(x['rc'] not in (0, None, 75) for x in f):>7}"
                f"{sum(x['motivo'] not in ('', 'tiempo') for x in f):>10}"
            )
    return 0


def main(argv):
    os.makedirs(DIR, mode=0o700, exist_ok=True)
    if argv[:1] == ["--estado"]:
        return estado()
    if argv[:1] == ["--resumen"]:
        return resumen()
    clase, disco = E.get("LAB_CLASE"), None
    equipo, maximo = E.get("LAB_EQUIPO"), float(E.get("LAB_TMAX", "600"))
    while argv and argv[0].startswith("--"):
        o = argv.pop(0)
        if o == "--":
            break
        if o == "--disco":
            disco = True
        elif o in ("--clase", "--equipo", "--max") and argv:
            v = argv.pop(0)
            if o == "--clase":
                clase = v
            elif o == "--equipo":
                equipo = v
            else:
                maximo = float(v)
        else:
            print(f"lab: opción desconocida {o}", file=sys.stderr)
            return 2
    if not argv or (clase and clase not in CLASES):
        print(__doc__, file=sys.stderr)
        return 2
    d = deducir(argv)
    clase, disco = clase or d[0], d[1] if disco is None else disco
    equipo = equipo or equipo_por_defecto()
    if cerrado():
        print(f"LAB CERRADO {CIERRE}")
        return 75

    ident = f"{int(time.time()) % 10_000_000}-{os.getpid()}"
    ruta = f"{DIR}/t-{ident}"
    t = dict(id=ident, estado="espera", equipo=equipo, clase=clase, disco=disco, llega=time.time(), orden=" ".join(argv)[:300], cwd=os.getcwd())
    def guardar(**k):  # con el mutex cogido: nadie lee un turno a medio escribir
        t.update(k)
        mio.seek(0)
        mio.truncate()
        mio.write(json.dumps(t, ensure_ascii=False))
        mio.flush()

    # Crear, coger y borrar el turno, siempre con el mutex: quien mira la cola no lo ve nunca a medias.
    with Mutex():
        mio = open(ruta, "a+")
        fcntl.flock(mio, fcntl.LOCK_EX)
        guardar()
    señal = []
    for s in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(s, lambda n, _: señal.append(n))
    viejo = open(VIEJO, "a") if VIEJO else None
    try:
        return turno(t, argv, guardar, señal, maximo, viejo)
    except Exception as e:  # 75, no 1: un fallo de la cola no puede parecer una prueba en rojo
        print(f"LAB: fallo interno, la orden no ha terminado: {type(e).__name__}: {e}", flush=True)
        return 75
    finally:
        borrar_tmp(t)
        with Mutex():
            if os.path.exists(ruta):
                os.unlink(ruta)
            mio.close()


def turno(t, argv, guardar, señal, maximo, viejo):
    limite = time.time() + float(E.get("LAB_WAIT", "1500"))
    avisado = 0
    while True:
        if señal:
            return 128 + señal[0]
        n = vigilar()
        with Mutex():
            todos = trabajos()
            activos = [x for x in todos if x["estado"] == "corre"]
            cola = orden_de_cola(todos)
            if not any(x["id"] == t["id"] for x in cola):
                raise RuntimeError("mi turno ha desaparecido de la cola")
            motivo = None
            for x in cola:
                motivo = cabe(x, activos, n)
                if x["id"] == t["id"]:
                    break
                # Si al primero no le cabe, se deja pasar a otro menor sólo un rato: si no, lo grande no entraría nunca.
                if motivo is None or time.time() - x["llega"] > CEDE[x["clase"] == "exclusiva"]:
                    motivo = f"va detrás de {x['equipo']}"
                    break
            if motivo is None and viejo and esperan_con_el_antiguo():
                motivo = "pasan antes los que ya esperaban con el turno antiguo"
            if motivo is None and viejo and not coger(viejo, fcntl.LOCK_SH | fcntl.LOCK_NB):
                motivo = "hay un trabajo con el turno antiguo"
            if motivo is None:
                td = os.path.join(E.get("TMPDIR") or "/tmp", f"lab-{t['id']}")
                os.mkdir(td, 0o700)
                guardar(estado="corre", empieza=time.time(), tmp=td, a_la_vez=len(activos) + 1, nivel=n["nivel"])
                break
        if time.time() > limite:
            print(f"LAB OCUPADO: {motivo}")
            return 75
        if time.time() - avisado > 120:
            avisado = time.time()
            print(f"lab: en cola ({t['clase']}): {motivo}", file=sys.stderr, flush=True)
        time.sleep(1)

    c = CLASES[t["clase"]]
    cuentas = os.path.join(t["tmp"], ".cuentas")
    entorno = {**E, "TMPDIR": t["tmp"], "LAB_ID": t["id"], "GOMAXPROCS": str(c["cpu"] // 100)}
    entorno.setdefault("NODE_OPTIONS", f"--max-old-space-size={c['tope'] - 700}")
    entorno.setdefault("VITEST_MAX_WORKERS", str(c["workers"]))
    orden = argv
    if SYSTEMD:
        # El consumo se lee desde dentro: el cgroup desaparece con su último proceso.
        guion = '"$@"; rc=$?; g=/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup); cat $g/memory.peak $g/cpu.stat $g/memory.events >"$LAB_CUENTAS" 2>/dev/null; exit $rc'
        entorno["LAB_CUENTAS"] = cuentas
        limites = [f"MemoryMax={c['tope']}M", f"CPUQuota={c['cpu']}%", f"RuntimeMaxSec={maximo + 60:.0f}", "TimeoutStopSec=5"]
        orden = ["systemd-run", "--user", "--scope", "-q", f"--unit={unidad(t['id'])}"]
        orden += [x for p in limites for x in ("-p", p)] + ["nice", "-n", "15", "bash", "-c", guion, "lab", *argv]
    try:
        hijo = subprocess.Popen(orden, env=entorno, start_new_session=not SYSTEMD)
    except OSError as e:
        print(f"lab: no se puede ejecutar: {e}", file=sys.stderr)
        return 127
    try:
        return acompañar(t, hijo, guardar, señal, maximo, cuentas)
    except BaseException:
        t["pgid"], t["arranque"] = hijo.pid, arranque(hijo.pid)
        parar(t)
        raise


def acompañar(t, hijo, guardar, señal, maximo, cuentas):
    """Vigila la orden hasta que acaba, la para si hace falta y apunta lo que ha gastado."""
    c = CLASES[t["clase"]]
    with Mutex():
        guardar(pgid=hijo.pid, arranque=arranque(hijo.pid))
    base = cgrupo(t)
    motivo, rc, tic = "", None, 0
    while rc is None:
        try:
            rc = hijo.wait(1)
            break
        except subprocess.TimeoutExpired:
            pass
        tic += 1
        if tic % 5 == 0 and SYSTEMD:
            with Mutex():
                guardar(mem_ahora=int(leer(f"{base}/memory.current") or 0) // 2**20)
        if señal:
            motivo, rc = "cancelado", 128 + señal[0]
        elif time.time() - t["empieza"] > maximo:
            motivo, rc = "tiempo", 124
        elif t["id"] in vigilar()["cortar"]:
            motivo, rc = "presión", 75
            print(f"LAB: cortado por presión ({leer_json(f'{DIR}/nivel.json', {}).get('texto', '')})", flush=True)
    quedan = len(leer(f"{base}/cgroup.procs").split()) if SYSTEMD else 0
    if motivo or quedan or not SYSTEMD:
        parar(t)
    hijo.wait()
    try:
        dentro = leer(cuentas).split()
        dato = lambda k: int(dentro[dentro.index(k) + 1]) if k in dentro else 0
        fin = time.time()
        fila = dict(t, fin=fin, rc=rc, motivo=motivo, procesos_recogidos=0 if motivo else quedan)
        if dentro:
            fila.update(mem_mb=int(dentro[0]) // 2**20, cpu_s=round(dato("usage_usec") / 1e6, 1), frenado_s=round(dato("throttled_usec") / 1e6, 1), sin_memoria=dato("oom_kill"))
        fila["tmp_kb"] = borrar_tmp(t)
        with Mutex():
            uso = leer_json(f"{DIR}/uso.json", {})
            uso[t["equipo"]] = [x for x in uso.get(t["equipo"], []) if x[0] > fin - 1800] + [[fin, fin - t["empieza"]]]
            escribir(f"{DIR}/uso.json", uso)
            anotar({k: v for k, v in fila.items() if k not in ("tmp", "pgid", "mem_ahora", "estado")})
        if fila.get("sin_memoria"):
            print(f"lab: la orden llegó a su tope de memoria ({c['tope']} MB); declara --clase pesada o repártela", file=sys.stderr)
    except Exception as e:  # la orden ya terminó: su código no se pierde porque falle la contabilidad
        print(f"lab: no he podido apuntar el trabajo: {type(e).__name__}: {e}", file=sys.stderr)
    return rc


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
