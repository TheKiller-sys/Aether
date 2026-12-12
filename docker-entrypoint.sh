#!/usr/bin/env bash
# docker-entrypoint.sh — arregla permisos y baja privilegios.
#
# CAMBIOS vs versión anterior:
#   · [FIX] chown NO recursivo cuando el ownership ya es correcto.
#     Antes hacía `chown -R` en cada arranque sobre TODO $WORKSPACE
#     (node_modules, .aether/screenshots/*.png...) → decenas de
#     segundos y posible timeout del health check de Render.
#     Ahora: chown del top-level, y recursivo SOLO si detecta archivos
#     con owner incorrecto (primer arranque tras bind-mount).
#   · [FIX] Valida que DATABASE_PATH sea un archivo (no directorio) antes
#     de crear $DB_DIR. Si el mount point coincide con DATABASE_PATH,
#     mkdir falla con "File exists".
#   · [FIX] `set -euo pipefail` + `exec "$@"` con args vacíos revienta.
#     Añadida guarda: si no hay args, error explícito.
#   · [FIX] `gosu aether "$@"` sin que el binario exista → mensaje claro.
#   · [NEW] Detecta si corremos como `aether` o como otro UID no-root y
#     salta el probe de root (que fallaba por permisos en $WORKSPACE).
#   · [NEW] Logs con timestamps para debug en Render.
#   · Conservado: write probe, drop a aether via gosu, salida limpia.

set -euo pipefail

# ─── Utilidades ───
log()  { printf '[entrypoint %s] %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }
warn() { printf '[entrypoint %s] ⚠️  %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }
fail() { printf '[entrypoint %s] ❌ %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; exit 1; }

# ─── Configuración ───
WORKSPACE="${AGENT_WORKSPACE_ROOT:-/var/data/workspace}"
DB_PATH="${DATABASE_PATH:-/app/database/agent.db}"
DB_DIR="$(dirname "$DB_PATH")"
APP_USER="aether"

log "WORKSPACE=$WORKSPACE"
log "DATABASE_PATH=$DB_PATH"
log "Running as UID=$(id -u) GID=$(id -g) user=$(id -un)"

# ─── 0. Guarda: debe haber CMD ───
if [ "$#" -eq 0 ]; then
  fail "No hay comando para ejecutar. Usa: docker run <image> node src/server.js"
fi

# ─── 1. Crear directorios ───
# $WORKSPACE puede ser un bind mount que YA existe. mkdir -p es idempotente.
# $DB_DIR debe crearse solo si $DB_PATH no existe como archivo.
mkdir -p "$WORKSPACE" 2>/dev/null || warn "mkdir $WORKSPACE falló (¿read-only?)"

if [ -e "$DB_PATH" ] && [ ! -f "$DB_PATH" ]; then
  fail "$DB_PATH existe pero no es un archivo regular (¿mount mal configurado?)"
fi
if [ ! -e "$DB_PATH" ]; then
  mkdir -p "$DB_DIR" 2>/dev/null || warn "mkdir $DB_DIR falló (¿read-only?)"
fi

# ─── 2. Si corremos como root: chown + drop a aether ───
if [ "$(id -u)" = "0" ]; then
  log "Corriendo como root — ajustando ownership"

  # 2a. chown NO recursivo del top-level (rápido).
  #     El recursivo se ejecuta SOLO si detectamos archivos con owner mal.
  chown "$APP_USER:$APP_USER" "$WORKSPACE" "$DB_DIR" 2>/dev/null || true
  [ -d "$DB_DIR" ] && chown "$APP_USER:$APP_USER" "$DB_DIR" 2>/dev/null || true

  # 2b. Detección rápida de archivos con owner incorrecto.
  #     `find -maxdepth 1 ! -user aether` es O(1) en el top-level.
  #     Si encuentra algo, hacemos chown recursivo (una sola vez).
  NEED_RECURSIVE=0
  for dir in "$WORKSPACE" "$DB_DIR"; do
    [ -d "$dir" ] || continue
    if find "$dir" -maxdepth 1 ! -user "$APP_USER" -print -quit 2>/dev/null | grep -q .; then
      NEED_RECURSIVE=1
      break
    fi
  done

  if [ "$NEED_RECURSIVE" = "1" ]; then
    log "Detectados archivos con owner incorrecto — chown recursivo"
    chown -R "$APP_USER:$APP_USER" "$WORKSPACE" 2>/dev/null || \
      warn "chown -R $WORKSPACE falló (¿NFS? ¿read-only?)"
    if [ -d "$DB_DIR" ]; then
      chown -R "$APP_USER:$APP_USER" "$DB_DIR" 2>/dev/null || \
        warn "chown -R $DB_DIR falló"
    fi
  else
    log "Ownership correcto — skip chown recursivo (fast path)"
  fi

  # 2c. chmod 775 solo en top-level. Los archivos ya vienen con permisos
  #     correctos del COPY del Dockerfile. No hace falta recursivo.
  chmod 775 "$WORKSPACE" 2>/dev/null || true
  [ -d "$DB_DIR" ] && chmod 775 "$DB_DIR" 2>/dev/null || true

  # 2d. Write probe como root (falla si el mount es read-only de verdad).
  PROBE="$WORKSPACE/.write-probe-root-$$"
  if ! (echo ok > "$PROBE") 2>/dev/null; then
    fail "No puedo escribir en $WORKSPACE ni siquiera como root. Revisa el mount."
  fi
  rm -f "$PROBE"
  log "Write probe OK como root"

  # 2e. Verificar que gosu existe antes de intentar usarlo.
  if ! command -v gosu >/dev/null 2>&1; then
    fail "gosu no está instalado en la imagen (falta apt-get install gosu)"
  fi

  # 2f. Write probe como aether (prueba definitiva de que el drop funciona).
  PROBE_AETHER="$WORKSPACE/.write-probe-aether-$$"
  if ! gosu "$APP_USER" sh -c "echo ok > '$PROBE_AETHER'" 2>/dev/null; then
    warn "El usuario $APP_USER no puede escribir en $WORKSPACE (probablemente bind mount de Windows). Ejecutando como root."
    rm -f "$PROBE_AETHER" 2>/dev/null || true
    exec "$@"
  fi
  rm -f "$PROBE_AETHER" 2>/dev/null || true
  log "Write probe OK como $APP_USER"

  # 2g. Drop de privilegios y exec.
  log "Ejecutando como $APP_USER: $*"
  exec gosu "$APP_USER" "$@"
fi

# ─── 3. Ya somos no-root: verificar escritura ───
# (esto cubre `docker run --user 1001`, Kubernetes con runAsUser, etc.)
log "Corriendo como no-root ($(id -un))"

PROBE="$WORKSPACE/.write-probe-user-$$"
if ! (echo ok > "$PROBE") 2>/dev/null; then
  fail "El usuario $(id -un) (UID $(id -u)) no puede escribir en $WORKSPACE.
   Solución:
     - Si usas bind mount: sudo chown -R $(id -u):$(id -g) <host-path>
     - Si usas named volume: docker volume rm <name> && recreate
     - En Render: verifica que el disco esté montado en $WORKSPACE
     - En K8s: añade fsGroup al podSecurityContext"
fi
rm -f "$PROBE"
log "Write probe OK como $(id -un)"

exec "$@"
