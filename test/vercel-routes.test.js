// En Vercel cada ruta /api/<nombre> necesita su archivo api/<nombre>.js; si falta, Vercel
// responde 404 aunque el servidor local sí la atienda. Esta prueba revisa que estén todas.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

test('cada ruta /api/ del servidor tiene su función en api/', () => {
  const src = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  const routes = new Set([...src.matchAll(/pathname === '\/api\/([a-z0-9-]+)'/g)].map((m) => m[1]));
  assert.ok(routes.size > 0);
  const missing = [...routes].filter((r) => !fs.existsSync(path.join(root, 'api', `${r}.js`)));
  assert.deepEqual(missing, [], `Faltan funciones de Vercel: ${missing.map((r) => `api/${r}.js`).join(', ')}`);
});
