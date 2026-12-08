// Persistencia de la base de datos (un solo documento JSON):
// - Redis (Upstash, p. ej. desde el Marketplace de Vercel) si hay credenciales en el entorno.
// - Archivo data/db.json en local.
// - En Vercel sin Redis: /tmp (temporal, se pierde al reiniciar la función).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultSettings, defaultAiSettings, uid } from './scheduler.js';

const here = path.dirname(fileURLToPath(import.meta.url));
// Credenciales REST de Upstash. Vercel las nombra según el prefijo elegido al conectar la base
// (KV_REST_API_URL, STORAGE_KV_REST_API_URL, UPSTASH_REDIS_REST_URL…): se aceptan todas.
function redisEnv() {
  const env = process.env;
  for (const [u, t] of [['KV_REST_API_URL', 'KV_REST_API_TOKEN'], ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN']]) {
    if (env[u] && env[t]) return { url: env[u], token: env[t] };
  }
  for (const k of Object.keys(env)) {
    if (!/REST_API_URL$|REDIS_REST_URL$/.test(k)) continue;
    const t = k.replace(/URL$/, 'TOKEN');
    if (env[t] && /^https:\/\//.test(env[k])) return { url: env[k], token: env[t] };
  }
  return null;
}
const redisUrl = () => redisEnv()?.url;
const redisToken = () => redisEnv()?.token;
const REDIS_KEY = () => process.env.DB_KEY || 'agente-sprints:db';
const dataDir = () => (process.env.VERCEL ? '/tmp/agente-sprints' : path.join(here, '..', 'data'));
const dbFile = () => path.join(dataDir(), 'db.json');

export function storageKind() {
  if (redisUrl() && redisToken()) return 'redis';
  return process.env.VERCEL ? 'temporal' : 'archivo';
}

async function redis(command) {
  const r = await fetch(redisUrl(), {
    method: 'POST',
    headers: { Authorization: `Bearer ${redisToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(command),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(`Redis: ${j.error || r.status}`);
  return j.result;
}

// ---------- almacenamiento por áreas ----------
// Raíz (llave DB_KEY o data/db.json): { version: 2, users, areas }.
// Cada área guarda su propio documento aparte (llave DB_KEY:area:<id> o data/areas/<id>.json) con
// settings, team, templates, projects, activity y profilePrefs. Así un área nunca lee ni escribe
// los datos de otra.
const ROOT_VERSION = 2;
// genesis: conexión con Genesis del portal de innovación (solo existe en esa área)
const AREA_FIELDS = ['settings', 'team', 'templates', 'projects', 'activity', 'profilePrefs', 'genesis'];
const safeId = (id) => String(id || '').replace(/[^\w-]/g, '');
const areaKey = (id) => `${REDIS_KEY()}:area:${safeId(id)}`;
const areaFile = (id) => path.join(dataDir(), 'areas', `${safeId(id)}.json`);

async function readKey(key, file) {
  if (storageKind() === 'redis') {
    const raw = await redis(['GET', key]);
    return raw ? JSON.parse(raw) : null;
  }
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}
async function writeKey(key, file, value) {
  const json = JSON.stringify(value, null, 2);
  if (storageKind() === 'redis') { await redis(['SET', key, json]); return; }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, json, 'utf8');
  fs.renameSync(tmp, file);
}
async function deleteKey(key, file) {
  if (storageKind() === 'redis') { await redis(['DEL', key]); return; }
  if (fs.existsSync(file)) fs.unlinkSync(file);
}

// Área a la que se mueven los datos que existían antes de separar por áreas
export const LEGACY_AREA_ID = 'area_principal';
const legacyAreaName = () => process.env.DEFAULT_AREA_NAME || 'Finanzas';
// Áreas de la empresa que se crean al migrar o al instalar (AREAS en el entorno, separadas por comas,
// las reemplaza). La primera recibe los datos existentes.
const DEFAULT_AREAS = ['Finanzas', 'Desarrollo', 'Ciberseguridad', 'QA', 'Innovación', 'Operaciones', '4B', 'RH'];
export function defaultAreaNames() {
  const env = String(process.env.AREAS || '').split(',').map((x) => x.trim()).filter(Boolean);
  return env.length ? env : DEFAULT_AREAS;
}
// Id fijo por nombre: si dos instancias migran a la vez, escriben exactamente lo mismo
export const areaIdFor = (name) => 'area_' + name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

function normalizeArea(doc) {
  const a = doc || {};
  a.settings ||= defaultSettings();
  a.settings.ai ||= defaultAiSettings();
  a.team ||= [];
  a.projects ||= [];
  a.templates ||= [];
  a.activity ||= [];
  a.profilePrefs ||= {};
  return a;
}
const pickArea = (db) => Object.fromEntries(AREA_FIELDS.filter((k) => db[k] !== undefined).map((k) => [k, db[k]]));

// Migración única: la base de un solo documento (versión 1) se convierte en la primera área.
// Se guarda un respaldo intacto en DB_KEY:respaldo-v1 (o data/db.v1-respaldo.json).
// Los administradores existentes pasan a ser administradores generales (ya veían todo).
// También se crean las demás áreas de la empresa, vacías, con el calendario y las plantillas actuales.
async function migrateLegacy(legacy) {
  await writeKey(`${REDIS_KEY()}:respaldo-v1`, path.join(dataDir(), 'db.v1-respaldo.json'), legacy);
  const createdAt = new Date().toISOString();
  const area = { id: LEGACY_AREA_ID, name: legacyAreaName(), createdAt };
  const legacyData = normalizeArea(pickArea(legacy));
  await writeKey(areaKey(area.id), areaFile(area.id), legacyData);
  const areas = [area];
  for (const name of defaultAreaNames()) {
    if (name.toLowerCase() === area.name.toLowerCase()) continue;
    const other = { id: areaIdFor(name), name, createdAt };
    await writeKey(areaKey(other.id), areaFile(other.id), newAreaData(legacyData));
    areas.push(other);
  }
  const users = (legacy.users || []).map((u) => ({ ...u, role: u.role === 'admin' ? 'superadmin' : u.role || 'miembro', areaId: area.id }));
  const root = { version: ROOT_VERSION, users, areas };
  await writeKey(REDIS_KEY(), dbFile(), root);
  return root;
}

export async function loadRoot() {
  let root = await readKey(REDIS_KEY(), dbFile());
  if (!root) root = { version: ROOT_VERSION, users: [], areas: [] };
  else if (root.version !== ROOT_VERSION) root = await migrateLegacy(root);
  root.users ||= [];
  root.areas ||= [];
  return root;
}
export async function saveRoot(root) {
  await writeKey(REDIS_KEY(), dbFile(), { version: ROOT_VERSION, users: root.users || [], areas: root.areas || [] });
}

export async function loadArea(areaId) {
  return normalizeArea(await readKey(areaKey(areaId), areaFile(areaId)));
}
export async function saveArea(areaId, data) {
  if (!safeId(areaId)) throw new Error('Área inválida');
  await writeKey(areaKey(areaId), areaFile(areaId), pickArea(data));
}
export async function deleteArea(areaId) {
  await deleteKey(areaKey(areaId), areaFile(areaId));
}

// Datos de trabajo de un área, con la lista de usuarios y áreas de la raíz (compartida).
// `db.areaId` indica a qué área se guardan los cambios.
export async function loadDb(areaId, root = null) {
  root ||= await loadRoot();
  if (!areaId || !root.areas.some((a) => a.id === areaId)) throw Object.assign(new Error('Tu cuenta no tiene un área asignada. Pide a un administrador que te asigne una.'), { status: 403, code: 'NO_AREA' });
  const area = await loadArea(areaId);
  return { ...area, users: root.users, areas: root.areas, areaId };
}

// Guarda el área del documento; con { root: true } también guarda usuarios y áreas.
export async function saveDb(db, { root = false } = {}) {
  if (!db.areaId) throw new Error('No se indicó el área a guardar');
  await saveArea(db.areaId, db);
  if (root) await saveRoot(db);
}

// Área nueva: copia calendario y plantillas de otra (si se indica); sin equipo ni proyectos.
export function newAreaData(from = null) {
  return normalizeArea({
    settings: from?.settings ? structuredClone(from.settings) : defaultSettings(),
    templates: from?.templates ? structuredClone(from.templates) : defaultTemplates(),
    team: [], projects: [], activity: [], profilePrefs: {},
  });
}
export { seedDb };

// Plantilla: lista de tareas; `deps` son índices dentro de la misma plantilla
const tpl = (name, description, rows) => ({
  id: uid('tpl'),
  name,
  description,
  tasks: rows.map(([title, phase, estimate, role, deps = []]) => ({ title, phase, estimate, role, deps })),
});

export function defaultTemplates() {
  return [
    tpl('Desarrollo de software web', 'Ciclo completo: análisis, diseño, desarrollo, QA y despliegue', [
      ['Levantamiento de requerimientos', 'Análisis', 12, 'Análisis'],
      ['Diseño de arquitectura', 'Análisis', 8, 'Desarrollo', [0]],
      ['Diseño UI/UX (prototipos)', 'Diseño', 16, 'Diseño', [0]],
      ['Configuración de repositorio y ambientes', 'Desarrollo', 4, 'Desarrollo', [1]],
      ['Modelo de datos', 'Desarrollo', 8, 'Desarrollo', [1]],
      ['Backend / API', 'Desarrollo', 40, 'Desarrollo', [3, 4]],
      ['Frontend', 'Desarrollo', 40, 'Desarrollo', [2, 3]],
      ['Integración front-back', 'Desarrollo', 12, 'Desarrollo', [5, 6]],
      ['Pruebas QA', 'QA', 16, 'QA', [7]],
      ['Corrección de defectos', 'Desarrollo', 12, 'Desarrollo', [8]],
      ['Despliegue a producción', 'Despliegue', 6, 'Desarrollo', [9]],
      ['Capacitación y entrega', 'Cierre', 4, 'Gestión', [10]],
    ]),
    tpl('Integración vía API', 'Conectar un sistema externo mediante API', [
      ['Análisis de documentación del API', 'Análisis', 6, 'Desarrollo'],
      ['Credenciales y ambiente sandbox', 'Análisis', 3, 'Desarrollo', [0]],
      ['Desarrollo del conector', 'Desarrollo', 24, 'Desarrollo', [1]],
      ['Manejo de errores y reintentos', 'Desarrollo', 8, 'Desarrollo', [2]],
      ['Pruebas integrales', 'QA', 10, 'QA', [3]],
      ['Paso a producción', 'Despliegue', 4, 'Desarrollo', [4]],
      ['Documentación técnica', 'Cierre', 4, 'Desarrollo', [5]],
    ]),
    tpl('Implementación en cliente', 'Instalación, configuración y arranque en sitio del cliente', [
      ['Kickoff con el cliente', 'Inicio', 2, 'Gestión'],
      ['Levantamiento de infraestructura', 'Análisis', 8, 'Análisis', [0]],
      ['Instalación y configuración', 'Implementación', 12, 'Desarrollo', [1]],
      ['Parametrización', 'Implementación', 16, 'Desarrollo', [2]],
      ['Pruebas de aceptación (UAT)', 'QA', 12, 'QA', [3]],
      ['Capacitación a usuarios', 'Cierre', 6, 'Gestión', [4]],
      ['Liberación y soporte post-arranque', 'Cierre', 8, 'Desarrollo', [5]],
    ]),
  ];
}

// Convierte una plantilla en tareas reales con ids y dependencias resueltas
export function tasksFromTemplate(template) {
  const ids = template.tasks.map(() => uid('t'));
  return template.tasks.map((t, i) => ({
    id: ids[i],
    title: t.title,
    phase: t.phase || '',
    estimate: Number(t.estimate) || 0,
    role: t.role || '',
    deps: (t.deps || []).map((d) => ids[d]).filter(Boolean),
    status: 'todo',
    log: [],
  }));
}

function seedDb() {
  const team = [
    { id: 'm1', name: 'Dev 1', role: 'Desarrollo', allocation: 1 },
    { id: 'm2', name: 'Dev 2', role: 'Desarrollo', allocation: 1 },
    { id: 'm3', name: 'QA 1', role: 'QA', allocation: 0.5 },
  ];
  const templates = defaultTemplates();
  const tasks = tasksFromTemplate(templates[0]);
  // Avance de ejemplo para que las gráficas muestren datos reales
  const progress = [
    { i: 0, startedAt: '2026-10-26T09:00', doneAt: '2026-10-27T13:00', actualHours: 8, assignee: 'm1' },
    { i: 1, startedAt: '2026-10-27T15:00', doneAt: '2026-10-29T11:00', actualHours: 5, assignee: 'm1' },
    { i: 2, startedAt: '2026-10-28T09:00', doneAt: '2026-11-03T12:00', actualHours: 9, assignee: 'm2' },
    { i: 3, startedAt: '2026-10-29T11:00', doneAt: '2026-10-29T17:00', actualHours: 2.5, assignee: 'm1' },
  ];
  for (const p of progress) {
    Object.assign(tasks[p.i], { status: 'done', startedAt: p.startedAt, doneAt: p.doneAt, actualHours: p.actualHours, assignee: p.assignee, log: [{ at: p.doneAt, remaining: 0 }] });
  }
  Object.assign(tasks[4], { status: 'doing', startedAt: '2026-11-02T09:00', assignee: 'm1', remaining: 3, log: [{ at: '2026-11-03T18:00', remaining: 5 }, { at: '2026-11-05T18:00', remaining: 3 }] });
  for (const t of tasks) t.createdAt = '2026-10-26T09:00';

  return {
    settings: defaultSettings(),
    team,
    templates,
    projects: [
      {
        id: 'p_demo',
        name: 'Ejemplo — Portal de clientes',
        client: 'Cliente demo',
        description: 'Proyecto de ejemplo creado desde la plantilla "Desarrollo de software web". Puedes borrarlo.',
        startDate: '2026-10-26',
        sprintWeeks: 2,
        priority: 1,
        members: [],
        color: '#2a78d6',
        status: 'activo',
        baseline: null,
        tasks,
      },
    ],
  };
}
