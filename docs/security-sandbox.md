# Limites del sandbox de Aether

## Que SI protege (implementado)

- Control de rutas: `resolvePath` restringe escrituras y lecturas al workspace.
- Entorno controlado: `buildSandboxEnv()` excluye secretos (LLM keys, tokens).
- Timeout por proceso y redireccion de stdio.
- Auditoria de comandos (`AGENT_AUDIT_SHELL=true` por defecto).
- Validacion de content-type y limite de bytes en descargas.
- Bloqueo de URLs internas (SSRF guard).

## Que NO protege (limitacion estructural)

- Aislamiento de memoria, CPU y numero de procesos: `child_process` no lo provee.
- Acceso de red de los procesos de proyecto.
- Proteccion contra procesos secundarios que escapen del arbol de procesos.
- Aislamiento de usuarios y permisos del sistema operativo.

## Modelo de amenaza

- Proyectos de confianza (el usuario trabaja con su propio codigo): el sandbox
  actual es suficiente como control de danos y trazabilidad.
- Proyectos no confiables (codigo de terceros, prompts maliciosos): se requiere
  una capa externa de aislamiento (Docker, Podman, nsjail o Firecracker).

## Recomendacion

Para ejecutar proyectos no confiables, montar Aether dentro de un contenedor
con limites de recursos (`mem_limit`, `cpus`, `network_mode` en Docker Compose).

## Visor local de imagenes

El cliente `OpenCvClient` solo acepta URLs base en `127.0.0.1`, `localhost` o `::1`.
Debe mantener `AGENT_IMAGE_API_ALLOW_NON_LOCALHOST=false`: la API local no tiene
autenticacion y no debe exponerse a otras interfaces. El flag solo existe para
entornos aislados y explicitamente administrados.
