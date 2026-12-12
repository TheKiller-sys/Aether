// Sonda manual del cliente del generador de imagenes.
// Uso: node scripts/dev/probe-image-generator.mjs [--generate] [--job=<id>]
// No forma parte de la suite; sirve para validar el camino HTTP real contra :3001.
import { createImageGeneratorClient } from '../../src/coding/ImageGeneratorClient.js';

const BASE = process.env.AGENT_IMAGE_GENERATOR_URL || 'http://127.0.0.1:3001';
const client = createImageGeneratorClient({ baseUrl: BASE, pollIntervalMs: 2000, timeoutMs: 900000 });

const log = (label, value) => console.log(`[probe] ${label}:`, JSON.stringify(value, null, 2));
const jobArg = (process.argv.find((a) => a.startsWith('--job=')) || '').slice('--job='.length);

const status = await client.generatorStatus();
if (!status.ok) {
  console.error('[probe] generador no disponible:', status.kind, status.error);
  process.exit(1);
}
console.log(`[probe] status ok up=${status.json.up} busy=${status.json.busy} jobs=${(status.json.jobs || []).length}`);

if (!process.argv.includes('--generate') && !jobArg) {
  console.log('[probe] OK status. Pasa --generate para crear un job, o --job=<id> para seguir uno existente.');
  process.exit(0);
}

let jobId = jobArg;
if (!jobId) {
  const created = await client.createGeneration({
    prompt: 'a red apple on a wooden table, product photo',
    steps: 4,
    size: '512x512',
  });
  if (!created.ok) {
    console.error('[probe] create fallido:', created.kind, created.error);
    process.exit(1);
  }
  jobId = created.json?.id || created.json?.jobId;
  console.log(`[probe] job creado: ${jobId} (HTTP ${created.status})`);
}

const final = await client.waitForGeneration(jobId, {
  intervalMs: 5000,
  timeoutMs: 900000,
  onProgress: (p) => console.log(`[probe] ${new Date().toISOString()} ${p.status} steps=${p.steps ?? '?'} elapsed=${p.elapsedMs ?? '?'}`),
});
if (!final.ok) {
  console.error('[probe] job fallido:', final.kind, final.error);
  process.exit(1);
}
log('final', final.job);

const dl = await client.downloadGeneration(jobId);
if (!dl.ok) {
  console.error('[probe] descarga fallida:', dl.kind, dl.error);
  process.exit(1);
}
console.log('[probe] PNG bytes:', dl.buffer.length, 'magic:', dl.buffer.subarray(0, 8).toString('hex'));
