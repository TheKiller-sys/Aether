# Proceso de release

1. Cambiar `APP_VERSION` en `src/config/version.js`.
2. Cambiar `"version"` en `package.json` al mismo valor.
3. Cambiar la etiqueta de la imagen en `docker-compose.yml`.
4. Ejecutar: `npm run verify && npm run test:integration`.
