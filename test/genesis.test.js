// Pruebas de la sincronización con Genesis (portal de innovación) usando un Genesis simulado (sin red).
// El simulado imita las reglas de la API REST de genesis-workspace-controller que usa la integración:
// nombres de proyecto en mayúsculas, columnas backlog/todo/in_progress/done, fases por proyecto y
// deadline que no acepta null al crear.
import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultSettings } from '../lib/scheduler.js';

process.env.GENESIS_URL = 'https://genesis.test';
process.env.GENESIS_API_KEY = 'gxk_prueba';
const X = await import('../lib/genesis.js');
const A = await import('../lib/auth.js');

const WS = 'ws-innovacion';
const STAGES = ['planning', 'development', 'testing', 'review', 'deployment'].map((id, order) => ({ id, name: { planning: 'Planeación', development: 'Desarrollo', testing: 'Testing', review: 'Revisión', deployment: 'Despliegue' }[id], order }));

function fakeGenesis() {
  const g = { projects: [], tasks: [], calls: 0 };
  let n = 0;
  const id = () => `g${++n}`;
  const now = () => new Date().toISOString();
  globalThis.fetch = async (url, opts = {}) => {
    g.calls++;
    assert.equal(opts.headers.Authorization, 'Bearer gxk_prueba');
    const u = new URL(url);
    const s = u.pathname.replace('/api/rest/', '').split('/');
    const M = opts.method || 'GET';
    const body = opts.body ? JSON.parse(opts.body) : {};
    const ok = (data, status = 200) => ({ ok: true, status, json: async () => ({ data }) });
    const fail = (status, message) => ({ ok: false, status, statusText: '', json: async () => ({ error: { message } }) });
    if (s[0] === 'workspaces' && s.length === 1) return ok({ workspaces: [{ id: WS, name: 'Portal de Innovación', role: 'owner' }, { id: 'otro', name: 'Ventas', role: 'owner' }] });
    if (s[1] !== WS) return fail(404, 'No encontrado');
    if (s.length === 3 && M === 'GET') return ok({ projects: g.projects });
    if (s.length === 3 && M === 'POST') {
      const p = { id: id(), name: body.name.toUpperCase(), tagline: body.tagline || '', stages: STAGES, createdAt: now() };
      g.projects.push(p);
      return ok({ project: p }, 201);
    }
    const p = g.projects.find((x) => x.id === s[3]);
    if (!p) return fail(404, 'Proyecto no encontrado');
    if (s.length === 4) return ok({ project: p });
    if (s.length === 5 && M === 'GET') return ok({ tasks: g.tasks.filter((t) => t.projectId === p.id && (u.searchParams.get('includeArchived') === 'true' || !t.archived)) });
    if (s.length === 5 && M === 'POST') {
      if (body.deadline === null) return fail(400, 'deadline: expected string, received null');
      const t = { id: id(), projectId: p.id, stage: 'planning', status: 'backlog', archived: false, createdAt: now(), updatedAt: now(), ...body };
      g.tasks.push(t);
      return ok({ task: t }, 201);
    }
    const t = g.tasks.find((x) => x.id === s[5]);
    if (!t) return fail(404, 'Tarea no encontrada');
    if (M === 'PATCH') { Object.assign(t, body, { updatedAt: now() }); if (body.deadline === null) delete t.deadline; return ok({ task: t }); }
    return fail(405, 'no simulado');
  };
  // Edición hecha por una persona directamente en Genesis
  g.edit = (title, patch) => Object.assign(g.tasks.find((t) => t.title === title), patch, { updatedAt: now() });
  g.byTitle = (title) => g.tasks.find((t) => t.title === title);
  return g;
}

function sampleDb() {
  return {
    areaId: 'area_innovacion', areas: [{ id: 'area_innovacion', name: 'Innovación' }],
    settings: defaultSettings(), users: [], activity: [],
    team: [{ id: 'm1', name: 'Ana', role: 'Desarrollo', allocation: 1 }],
    projects: [{
      id: 'p1', name: 'Chatbot de firmas', startDate: '2026-12-07', sprintWeeks: 2, priority: 1, members: [], status: 'activo', tasks: [
        { id: 't1', title: 'Requerimientos', phase: 'Análisis', estimate: 8, deps: [], status: 'done', log: [] },
        { id: 't2', title: 'API de firmas', phase: 'Desarrollo', estimate: 16, deps: ['t1'], status: 'doing', log: [], dueDate: '2026-12-20' },
        { id: 't3', title: 'Revisión de seguridad', phase: 'QA', estimate: 6, deps: ['t2'], status: 'review', log: [] },
        { id: 't4', title: 'Manual', phase: 'Cierre', estimate: 4, deps: [], status: 'todo', log: [] },
      ],
    }],
  };
}

test('solo el área de Innovación se sincroniza', () => {
  assert.ok(X.isGenesisArea({ name: 'Innovación' }));
  assert.ok(X.isGenesisArea({ name: 'innovacion' }));
  assert.ok(!X.isGenesisArea({ name: 'Finanzas' }));
});

test('traducciones de columnas y fases', () => {
  assert.equal(X.toGenesisStatus('review'), 'in_progress');
  assert.equal(X.fromGenesisStatus('in_progress', 'review'), 'review');
  assert.equal(X.fromGenesisStatus('in_progress', 'todo'), 'doing');
  assert.equal(X.fromGenesisStatus('backlog', 'doing'), 'todo');
  assert.equal(X.stageFor({ phase: 'Desarrollo' }, STAGES), 'development');
  assert.equal(X.stageFor({ phase: 'QA' }, STAGES), 'testing');
  assert.equal(X.stageFor({ phase: 'Implementación' }, STAGES), 'deployment');
  assert.equal(X.stageFor({ phase: 'Algo raro' }, STAGES), undefined);
});

test('portal → Genesis: crea el proyecto y sus tarjetas, y no repite envíos', async () => {
  const g = fakeGenesis();
  const db = sampleDb();
  const out = await X.syncArea(db);
  assert.ifError(out.error);
  assert.equal(g.projects.length, 1);
  assert.equal(g.projects[0].name, 'CHATBOT DE FIRMAS');
  assert.equal(g.tasks.length, 4);
  assert.equal(g.byTitle('Requerimientos').status, 'done');
  assert.equal(g.byTitle('API de firmas').status, 'in_progress');
  assert.equal(g.byTitle('API de firmas').stage, 'development');
  assert.equal(g.byTitle('API de firmas').deadline, '2026-12-20');
  assert.equal(g.byTitle('Revisión de seguridad').status, 'in_progress');
  assert.match(g.byTitle('Manual').description, /Agente de Sprints: Sprint \d+/);
  assert.equal(db.genesis.workspaceId, WS);
  const calls = g.calls;
  const again = await X.syncArea(db, { before: structuredClone(db), pull: false });
  assert.equal(again.pushed.created + again.pushed.updated, 0);
  assert.equal(g.calls, calls, 'sin cambios no se escribe nada');
});

test('Genesis → portal: columna, título, descripción, fecha, tarjetas y proyectos nuevos', async () => {
  const g = fakeGenesis();
  const db = sampleDb();
  await X.syncArea(db);
  g.edit('Manual', { status: 'in_progress', title: 'Manual de usuario', deadline: '2027-01-15', description: 'Para el cliente' + X.META_MARK + ' Sprint 1_' });
  g.edit('API de firmas', { status: 'done' });
  g.edit('Revisión de seguridad', { title: 'Revisión OWASP' });
  g.tasks.push({ id: 'gx1', projectId: g.projects[0].id, title: 'Idea desde Genesis', description: '', status: 'todo', stage: 'planning', archived: false, createdAt: new Date().toISOString() });
  g.projects.push({ id: 'gp2', name: 'FIRMA BIOMÉTRICA', tagline: 'POC', stages: STAGES, createdAt: new Date().toISOString() });

  const out = await X.syncArea(db, { before: structuredClone(db) });
  assert.ifError(out.error);
  const T = (id) => db.projects[0].tasks.find((t) => t.id === id);
  assert.equal(T('t4').status, 'doing');
  assert.equal(T('t4').title, 'Manual de usuario');
  assert.equal(T('t4').dueDate, '2027-01-15');
  assert.equal(T('t4').description, 'Para el cliente', 'sin el pie del portal');
  assert.equal(T('t2').status, 'done');
  assert.equal(T('t3').status, 'review', '"En revisión" se respeta aunque Genesis diga en progreso');
  assert.equal(T('t3').title, 'Revisión OWASP');
  const imported = db.projects[0].tasks.find((t) => t.title === 'Idea desde Genesis');
  assert.equal(imported.phase, 'Planeación');
  assert.equal(db.projects[1].name, 'FIRMA BIOMÉTRICA');
  assert.equal(g.tasks.length, 5, 'sin tarjetas duplicadas');
});

test('borrados: la tarea borrada en el portal se archiva en Genesis y no regresa; el proyecto borrado tampoco', async () => {
  const g = fakeGenesis();
  const db = sampleDb();
  await X.syncArea(db);
  g.projects.push({ id: 'gp2', name: 'OTRO', stages: STAGES });
  await X.syncArea(db, { before: structuredClone(db) });
  assert.equal(db.projects.length, 2);

  const prev = structuredClone(db);
  db.projects[0].tasks = db.projects[0].tasks.filter((t) => t.id !== 't1');
  db.projects = db.projects.filter((p) => p.name !== 'OTRO');
  await X.syncArea(db, { before: prev });
  await X.syncArea(db, { before: structuredClone(db) });
  assert.equal(g.byTitle('Requerimientos').archived, true);
  assert.ok(!db.projects[0].tasks.some((t) => t.title === 'Requerimientos'));
  assert.equal(db.projects.length, 1);
});

test('tarjeta archivada en Genesis: la tarea se queda en el portal y deja de sincronizarse', async () => {
  const g = fakeGenesis();
  const db = sampleDb();
  await X.syncArea(db);
  g.edit('Manual', { archived: true });
  await X.syncArea(db, { before: structuredClone(db) });
  const t = db.projects[0].tasks.find((x) => x.id === 't4');
  assert.ok(t && t.genesis.removed);
  t.title = 'Manual 2';
  await X.syncArea(db, { before: structuredClone(db) });
  assert.equal(g.tasks.filter((x) => x.title.startsWith('Manual')).length, 1);
});

test('un error de Genesis no rompe el guardado: queda en lastError', async () => {
  globalThis.fetch = async () => ({ ok: false, status: 401, statusText: 'Unauthorized', json: async () => ({ error: { message: 'API key inválida' } }) });
  const db = sampleDb();
  const out = await X.syncArea(db);
  assert.match(out.error, /401/);
  assert.match(db.genesis.lastError, /API key inválida/);
});

test('el navegador con datos viejos no borra lo que llegó de Genesis', async () => {
  const g = fakeGenesis();
  const db = sampleDb();
  await X.syncArea(db);
  g.tasks.push({ id: 'gx1', projectId: g.projects[0].id, title: 'Nueva en Genesis', status: 'todo', stage: 'planning', archived: false });
  g.projects.push({ id: 'gp2', name: 'NUEVO', stages: STAGES });
  const client = structuredClone(db); // lo que tenía el navegador antes de la lectura
  const loadedAt = new Date(Date.now() - 1000).toISOString();
  await X.syncArea(db, { before: structuredClone(db) });
  for (const p of client.projects) for (const t of p.tasks) delete t.genesis;
  delete client.genesis;
  const merged = A.mergeFromUser(db, client, { id: 'u', role: 'admin' }, loadedAt);
  assert.ok(merged.projects[0].tasks.some((t) => t.title === 'Nueva en Genesis'));
  assert.ok(merged.projects.some((p) => p.name === 'NUEVO'));
  assert.ok(merged.projects[0].tasks.every((t) => t.genesis?.id));
  assert.deepEqual(merged.genesis, db.genesis);
});

test('al ligar un proyecto que ya existía en Genesis no se duplican proyectos ni tarjetas', async () => {
  const g = fakeGenesis();
  g.projects.push({ id: 'gp', name: 'CHATBOT DE FIRMAS', stages: STAGES });
  g.tasks.push({ id: 'gt', projectId: 'gp', title: 'api de firmas', status: 'done', stage: 'development', archived: false });
  const db = sampleDb();
  const out = await X.syncArea(db);
  assert.ifError(out.error);
  assert.equal(g.projects.length, 1);
  assert.equal(db.projects.length, 1);
  assert.equal(db.projects[0].genesis.projectId, 'gp');
  assert.equal(g.tasks.length, 4, 'la tarjeta existente se liga a "API de firmas"');
  assert.equal(db.projects[0].tasks.length, 4);
  assert.equal(db.projects[0].tasks.find((t) => t.id === 't2').status, 'done');
});

test('key sin permiso para crear proyectos: el proyecto se queda en el portal sin marcar error', async () => {
  const g = fakeGenesis();
  const base = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    if ((opts.method || 'GET') === 'POST' && /\/projects$/.test(new URL(url).pathname)) return { ok: false, status: 403, json: async () => ({ error: { message: 'Solo el dueño o un colaborador del workspace puede crear proyectos' } }) };
    return base(url, opts);
  };
  const db = sampleDb();
  const out = await X.syncArea(db);
  assert.ifError(out.error);
  assert.equal(db.genesis.lastError, null);
  assert.ok(db.genesis.cannotCreateAt);
  assert.equal(db.projects[0].genesis, undefined);
  assert.equal(g.tasks.length, 0);
  // En cuanto existe en Genesis (p. ej. lo comparten), se liga por nombre
  g.projects.push({ id: 'gp', name: 'CHATBOT DE FIRMAS', stages: STAGES });
  await X.syncArea(db, { before: structuredClone(db) });
  assert.equal(db.projects[0].genesis.projectId, 'gp');
  assert.equal(g.tasks.length, 4);
});

test('sin workspace "innova", sincroniza todos los que ve la key y recuerda el de cada proyecto', async () => {
  const data = {
    'ws-principal': { projects: [{ id: 'gp1', name: 'PORTAL CLIENTES', stages: STAGES, currentStage: 'development', progressPercent: 37.6 }], tasks: [{ id: 'gt1', projectId: 'gp1', title: 'Login', status: 'in_progress', stage: 'development', archived: false }] },
    'ws-agentes': { projects: [{ id: 'gp2', name: 'AGENTE DE VENTAS', stages: STAGES }], tasks: [{ id: 'gt2', projectId: 'gp2', title: 'Prompt base', status: 'todo', stage: 'planning', archived: false }] },
  };
  const writes = [];
  globalThis.fetch = async (url, opts = {}) => {
    const s = new URL(url).pathname.replace('/api/rest/', '').split('/');
    const M = opts.method || 'GET';
    const ok = (d, status = 200) => ({ ok: true, status, json: async () => ({ data: d }) });
    if (s.length === 1) return ok({ workspaces: [{ id: 'ws-principal', name: 'Principal', role: 'owner' }, { id: 'ws-agentes', name: 'Agentes AI', role: 'collaborator' }] });
    const ws = data[s[1]];
    if (M !== 'GET') {
      writes.push(`${M} ${s.join('/')}`);
      const body = JSON.parse(opts.body || '{}');
      if (s.length === 3) { const p = { id: `new-${s[1]}`, name: body.name.toUpperCase(), stages: STAGES }; ws.projects.push(p); return ok({ project: p }, 201); }
      return ok({ task: { id: `t-${writes.length}`, projectId: s[3], status: 'todo', archived: false, ...body } }, 201);
    }
    if (s.length === 3) return ok({ projects: ws.projects });
    if (s.length === 4) return ok({ project: ws.projects.find((p) => p.id === s[3]) });
    if (s.length === 5) return ok({ tasks: ws.tasks.filter((x) => x.projectId === s[3]) });
    return { ok: false, status: 404, statusText: '', json: async () => ({ error: { message: 'no' } }) };
  };
  const db = sampleDb();
  db.projects = [];
  const out = await X.syncArea(db);
  assert.ifError(out.error);
  assert.deepEqual(db.genesis.workspaces.map((w) => w.name), ['Principal', 'Agentes AI']);
  const byName = Object.fromEntries(db.projects.map((p) => [p.name, p]));
  assert.equal(byName['PORTAL CLIENTES'].genesis.workspaceId, 'ws-principal');
  assert.equal(byName['AGENTE DE VENTAS'].genesis.workspaceId, 'ws-agentes');
  assert.equal(byName['AGENTE DE VENTAS'].tasks[0].title, 'Prompt base');
  // Avance y fase tal como los calcula Genesis
  assert.equal(byName['PORTAL CLIENTES'].genesis.progressPercent, 38);
  assert.equal(byName['PORTAL CLIENTES'].genesis.currentStageName, 'Desarrollo');
  assert.equal(byName['AGENTE DE VENTAS'].genesis.progressPercent, undefined);
  // Un cambio en el portal se escribe en el workspace de ese proyecto
  byName['AGENTE DE VENTAS'].tasks[0].title = 'Prompt base v2';
  await X.syncArea(db, { pull: false });
  assert.ok(writes.some((w) => w.startsWith('PATCH workspaces/ws-agentes/projects/gp2/tasks/gt2')), writes.join(' | '));
  // Un proyecto nuevo del portal se crea en el primer workspace
  db.projects.push({ id: 'pn', name: 'Nuevo', startDate: '2026-12-07', sprintWeeks: 2, priority: 3, members: [], status: 'activo', tasks: [] });
  await X.syncArea(db, { pull: false });
  assert.ok(writes.includes('POST workspaces/ws-principal/projects'), writes.join(' | '));
  assert.equal(db.projects.find((p) => p.id === 'pn').genesis.workspaceId, 'ws-principal');
});

test('GENESIS_WORKSPACE_IDS fija los workspaces y su orden', async () => {
  process.env.GENESIS_WORKSPACE_IDS = 'ws-b, ws-a';
  try {
    globalThis.fetch = async (url) => {
      const s = new URL(url).pathname.replace('/api/rest/', '').split('/');
      const ok = (d) => ({ ok: true, status: 200, json: async () => ({ data: d }) });
      if (s.length === 1) return ok({ workspaces: [{ id: 'ws-a', name: 'A', role: 'owner' }, { id: 'ws-b', name: 'B', role: 'owner' }, { id: 'ws-c', name: 'C', role: 'owner' }] });
      return ok({ projects: [] });
    };
    const db = sampleDb();
    db.projects = [];
    const out = await X.syncArea(db, { push: false });
    assert.ifError(out.error);
    assert.deepEqual(db.genesis.workspaces.map((w) => w.id), ['ws-b', 'ws-a']);
    assert.equal(db.genesis.workspaceId, 'ws-b');
  } finally {
    delete process.env.GENESIS_WORKSPACE_IDS;
  }
});
