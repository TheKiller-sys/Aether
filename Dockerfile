# ─────────────────────────────────────────────────────────────
# AetherCode — imagen de producción
# ─────────────────────────────────────────────────────────────
FROM node:20-bookworm-slim

# ── 0. Dependencias del sistema ──
#   - git, ripgrep: tools de proyecto
#   - gosu: drop de privilegios en entrypoint
#   - python3/pip: por si el usuario genera proyectos Python
#   - libnss3, libatk, libgbm, libasound2, libxkbcommon: REQUERIDAS por
#     Chromium (Playwright screenshots). SIN ESTAS, Playwright falla al
#     lanzar el navegador y los screenshots no funcionan.
RUN apt-get update && apt-get install -y --no-install-recommends \
      git ripgrep ca-certificates gosu curl \
      python3 python3-pip \
      libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 \
      libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 \
      libxrandr2 libgbm1 libasound2 libpango-1.0-0 libcairo2 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# ── 1. Dependencias Node ──
COPY package*.json ./
RUN npm install --omit=dev --no-audit --no-fund \
 && npm install --global --no-audit --no-fund eslint@8.57.0 typescript@5.6.3 \
 && command -v node \
 && command -v npm \
 && command -v eslint \
 && command -v tsc \
 && npm cache clean --force

# ── 2. Chromium de Playwright ──
#   Se instala como root en /root/.cache/ms-playwright.
#   Luego se copia a un path accesible por el usuario aether
#   (Playwright usa PLAYWRIGHT_BROWSERS_PATH).
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN npx playwright install chromium \
 && npx playwright install-deps chromium \
 && mkdir -p /ms-playwright \
 && chmod -R 755 /ms-playwright

# ── 3. Código ──
COPY . .

# ── 4. Usuario no-root ──
ARG APP_UID=1001
ARG APP_GID=1001
ENV APP_UID=${APP_UID}
ENV APP_GID=${APP_GID}

RUN groupadd -g ${APP_GID} aether \
 && useradd  -u ${APP_UID} -g ${APP_GID} -m -s /bin/bash aether \
 && mkdir -p /app/workspace /app/database /var/data/workspace \
 && chown -R aether:aether /app /var/data \
 && chmod -R 775 /app/workspace /app/database /var/data

# ── 5. Entrypoint ──
COPY docker-entrypoint.sh /app/docker-entrypoint.sh
RUN chmod +x /app/docker-entrypoint.sh

# ── 6. Variables de entorno ──
ENV NODE_ENV=production \
    AGENT_WORKSPACE_ROOT=/app/workspace \
    DATABASE_PATH=/app/database/agent.db \
    PORT=4000 \
    HOST=0.0.0.0 \
    AGENT_PROBE_WRITE_ON_BOOT=true \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    AGENT_RUNTIME_SCREENSHOTS=true

# ── 7. Healthcheck ──
HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

EXPOSE 4000

# ⚠️ NO pongas USER aether aquí. El entrypoint corre como root,
#    hace los chown necesarios y luego gosu aether para el CMD.
ENTRYPOINT ["/app/docker-entrypoint.sh"]
CMD ["node", "src/server.js"]
