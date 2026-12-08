// Sincronización en ambos sentidos entre el área de Innovación del portal y un workspace de Genesis
// (genesis-workspace-controller), usando su API REST con una API key (gxk_…).
//   Portal → Genesis: cada proyecto del área es un proyecto de Genesis y cada tarea una tarjeta de su
//                     Kanban (título, descripción, columna, fase y fecha límite).
//   Genesis → Portal: lo que se cambie en Genesis (columna, título, descripción, fecha límite) se
//                     aplica a la tarea; las tarjetas y proyectos creados en Genesis se vuelven tareas y
//                     proyectos nuevos del área. Se trae al abrir el portal (cada 30 s como máximo), antes
//                     de cada guardado y con "Sincronizar ahora".
// Solo participa el área cuyo nombre es GENESIS_AREA (por defecto "Innovación"); las demás áreas no
// se tocan. Para saber qué cambió en Genesis, cada tarea guarda lo último que se le envió o se leyó
// (`remote`): si Genesis ya no coincide con eso, el cambio vino de Genesis.
import crypto from 'node:crypto';
import { schedulePortfolio, nowLocalString, setTaskStatus, uid } from './scheduler.js';

const tz = () => process.env.APP_TIMEZONE || 'America/Mexico_City';
const localTime = (iso) => nowLocalString(iso ? new Date(iso) : new Date(), tz());
const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
const hashOf = (o) => crypto.createHash('sha1').update(JSON.stringify(o)).digest('hex');
const MAX_PER_RUN = 40;          // escrituras por guardado normal (el resto sale en la siguiente sincronización)
const PULL_EVERY_MS = 30 * 1000; // al abrir el portal se trae de Genesis como máximo cada 30 s
export const META_MARK = '\n\n---\n_Agente de Sprints:';

export const genesisConfigured = () => Boolean(process.env.GENESIS_URL && process.env.GENESIS_API_KEY);
export const genesisAreaName = () => process.env.GENESIS_AREA || 'Innovación';
export const isGenesisArea = (area) => Boolean(genesisConfigured() && area && norm(area.name) === norm(genesisAreaName()));
export const genesisAppUrl = () => (process.env.GENESIS_URL || '').replace(/\/$/, '');

// ---------- cliente REST ----------
export async function gx(path, { method = 'GET', body } = {}) {
  const r = await fetch(`${genesisAppUrl()}/api/rest${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${process.env.GENESIS_API_KEY}`,
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw Object.assign(new Error(`Genesis ${r.status}: ${j?.error?.message || r.statusText}`), { status: r.status });
  return j?.data;
}

// Workspaces del portal de innovación (puede ser más de uno):
//   1. GENESIS_WORKSPACE_IDS o GENESIS_WORKSPACE_ID (IDs separados por comas), en ese orden;
//   2. si no, los workspaces cuyo nombre contiene "innova";
//   3. si no hay ninguno así, todos los que ve la API key (propios, de colaboradora o compartidos).
// El primero de la lista es donde se crean los proyectos nuevos del portal.
const envWorkspaceIds = () => String(process.env.GENESIS_WORKSPACE_IDS || process.env.GENESIS_WORKSPACE_ID || '')
  .split(',').map((x) => x.trim()).filter(Boolean);
const wsLabel = (w) => w.name || (w.ownerName ? `de ${w.ownerName}` : w.id);

async function resolveWorkspaces(state, { cached = false } = {}) {
  const fixed = envWorkspaceIds();
  // Al enviar se usa la lista de la última lectura (se renueva en cada lectura, cada 30 s como máximo)
  if (cached && state.workspaces?.length && state.workspacesFrom === fixed.join(',')) return state.workspaces.map((w) => w.id);
  let list;
  if (fixed.length) {
    const seen = ((await gx('/workspaces').catch(() => null)) || {}).workspaces || [];
    list = fixed.map((id) => seen.find((w) => w.id === id) || { id });
  } else {
    const { workspaces = [] } = (await gx('/workspaces')) || {};
    const innova = workspaces.filter((w) => norm(w.name).includes('innova'));
    list = innova.length ? innova : workspaces;
    if (!list.length) throw new Error('La API key de Genesis no ve ningún workspace: revisa que sea de una persona dueña o colaboradora del workspace.');
  }
  state.workspaces = list.map((w) => ({ id: w.id, name: wsLabel(w), role: w.role || null }));
  state.workspacesFrom = fixed.join(',');
  state.workspaceId = list[0].id; // donde se crean los proyectos nuevos
  state.role = list[0].role || null;
  return list.map((w) => w.id);
}
// Workspace de un proyecto ya ligado (los ligados antes de soportar varios no lo guardaban)
const wsOf = (state, pg) => pg.workspaceId || state.workspaceId;

// Proyectos de todos los workspaces, cada uno marcado con el suyo
async function remoteProjectsOf(ids) {
  const all = [];
  for (const id of ids) {
    const { projects = [] } = (await gx(`/workspaces/${id}/projects?includeHidden=true`)) || {};
    for (const rp of projects) all.push({ ...rp, workspaceId: rp.workspaceId || id });
  }
  return all;
}

// ---------- traducciones entre los dos modelos ----------
// Columnas: Genesis no tiene "En revisión"; se envía como "En progreso" y, al volver, se respeta.
export const toGenesisStatus = (s) => ({ todo: 'todo', doing: 'in_progress', review: 'in_progress', done: 'done' })[s] || 'todo';
export function fromGenesisStatus(gs, current) {
  if (gs === 'done') return 'done';
  if (gs === 'in_progress') return current === 'review' ? 'review' : 'doing';
  return 'todo'; // backlog y todo
}
// Fase del portal → fase (stage) de Genesis
const STAGE_WORDS = [
  ['development', ['desarrollo', 'develop', 'programa', 'codigo']],
  ['testing', ['qa', 'prueba', 'test', 'calidad']],
  ['review', ['revision', 'review', 'validacion']],
  ['deployment', ['despliegue', 'implementacion', 'deploy', 'cierre', 'entrega', 'lanzamiento']],
  ['planning', ['inicio', 'analisis', 'diseno', 'gestion', 'planea', 'levantamiento', 'requer']],
];
export function stageFor(t, stages) {
  const ids = (stages || []).map((s) => s.id);
  const text = norm(`${t.phase || ''} ${t.role || ''}`);
  const byName = (stages || []).find((s) => norm(s.name) && norm(s.name) === norm(t.phase));
  if (byName) return byName.id;
  for (const [id, words] of STAGE_WORDS) if (ids.includes(id) && words.some((w) => text.includes(w))) return id;
  return undefined; // Genesis usa la fase actual del proyecto
}
const stageName = (stages, id) => (stages || []).find((s) => s.id === id)?.name || '';

// La descripción en Genesis lleva al final un pie con datos del portal (sprint, estimación); al
// volver se quita para no mezclarlo con la descripción real.
export const stripMeta = (text) => String(text || '').split(META_MARK)[0].trimEnd();
function genesisDescription(t, st) {
  const meta = [
    st?.sprintName && `${st.sprintName}`,
    st?.estimate != null && `${st.estimate} h estimadas`,
  ].filter(Boolean).join(' · ');
  return (t.description?.trim() || '') + (meta ? `${META_MARK} ${meta}_` : '');
}
const remoteOf = (gt) => ({
  title: gt.title, description: stripMeta(gt.description), status: gt.status,
  deadline: gt.deadline || null, archived: Boolean(gt.archived),
});

function desiredTask(project, t, ctx) {
  const st = ctx.sched.tasks[t.id];
  const sp = ctx.sched.projects[project.id];
  const sprintName = st?.sprint != null ? (sp?.sprints?.[st.sprint]?.name || `Sprint ${st.sprint + 1}`) : null;
  const want = {
    title: String(t.title || 'Sin título').slice(0, 240),
    description: genesisDescription(t, { sprintName, estimate: st?.estimate ?? null }),
    status: toGenesisStatus(t.status),
    deadline: t.dueDate || null,
  };
  const stage = stageFor(t, ctx.stages);
  if (stage) want.stage = stage;
  return want;
}

// ---------- estado de la conexión (por área) ----------
function stateOf(db) {
  db.genesis ||= { workspaceId: null, ignored: [], lastPull: null, lastPullIso: null, lastError: null };
  db.genesis.ignored ||= [];
  db.genesis.ignoredTasks ||= [];
  return db.genesis;
}

// ---------- Portal → Genesis ----------
// Proyectos borrados en el portal: se quedan en Genesis, pero no se vuelven a importar
function forgetDeleted(db, before) {
  const state = stateOf(db);
  const nowIds = new Set((db.projects || []).map((p) => p.id));
  for (const old of before?.projects || []) {
    if (nowIds.has(old.id) || !old.genesis?.projectId) continue;
    if (!state.ignored.includes(old.genesis.projectId)) state.ignored.push(old.genesis.projectId);
  }
  // Tareas borradas en el portal: su tarjeta se archiva en Genesis y no se vuelve a importar
  const nowTasks = new Set((db.projects || []).flatMap((p) => p.tasks || []).map((t) => t.id));
  for (const old of (before?.projects || []).flatMap((p) => p.tasks || [])) {
    if (nowTasks.has(old.id) || !old.genesis?.id) continue;
    if (!state.ignoredTasks.includes(old.genesis.id)) state.ignoredTasks.push(old.genesis.id);
  }
}

async function ensureProject(db, state, p, remoteProjects) {
  if (p.genesis?.projectId) return p.genesis;
  // Si ya existe en Genesis un proyecto con el mismo nombre (Genesis los guarda en mayúsculas), se liga
  let found = remoteProjects?.find((rp) => norm(rp.name) === norm(p.name) && !(db.projects || []).some((x) => x.genesis?.projectId === rp.id));
  // Si Genesis ya negó crear proyectos con esta key, se reintenta como máximo cada hora
  if (!found && state.cannotCreateAt && Date.now() - Date.parse(state.cannotCreateAt) < 3600 * 1000) return null;
  if (!found) {
    try {
      const out = await gx(`/workspaces/${state.workspaceId}/projects`, {
        method: 'POST',
        body: { name: String(p.name || 'Proyecto').slice(0, 80).padEnd(2, '.'), tagline: String(p.client || '').slice(0, 80), objectives: p.description ? [String(p.description).slice(0, 300)] : [] },
      });
      found = { ...out.project, workspaceId: state.workspaceId };
      state.cannotCreateAt = null;
    } catch (err) {
      // La key solo tiene proyectos compartidos (sin permiso de crear): el proyecto se queda solo en
      // el portal, sin marcar error, hasta que exista en Genesis uno con el mismo nombre.
      if (err.status !== 403) throw err;
      state.cannotCreateAt = new Date().toISOString();
      return null;
    }
  }
  p.genesis = { projectId: found.id, workspaceId: found.workspaceId || state.workspaceId, url: `${genesisAppUrl()}/`, linkedAt: localTime(), stages: found.stages || null };
  return p.genesis;
}

async function writeTask(wsId, pg, t, want) {
  const base = `/workspaces/${wsId}/projects/${pg.projectId}/tasks`;
  if (t.genesis?.id) {
    try {
      const { task } = await gx(`${base}/${t.genesis.id}`, { method: 'PATCH', body: want });
      return task;
    } catch (err) {
      if (err.status !== 404) throw err;
      // La tarjeta se borró en Genesis: la tarea se queda en el portal y deja de sincronizarse
      return null;
    }
  }
  const { deadline, ...rest } = want; // al crear, Genesis no acepta deadline null
  const { task } = await gx(base, { method: 'POST', body: deadline ? want : rest });
  return task;
}

// Envía a Genesis los proyectos y tareas nuevos o cambiados del área (y archiva las tareas borradas).
export async function pushArea(db, { before = null, limit = MAX_PER_RUN } = {}) {
  const state = stateOf(db);
  const wsIds = await resolveWorkspaces(state, { cached: true });
  const stats = { projects: 0, created: 0, updated: 0, archived: 0, pending: 0 };
  let writes = 0;
  const sched = schedulePortfolio(db, localTime());
  let remoteProjects = null;

  forgetDeleted(db, before);

  for (const p of db.projects || []) {
    if (writes >= limit) { stats.pending++; continue; }
    if (!p.genesis?.projectId) {
      remoteProjects ||= await remoteProjectsOf(wsIds);
      const linked = await ensureProject(db, state, p, remoteProjects);
      writes++;
      if (!linked) { stats.notAllowed = (stats.notAllowed || 0) + 1; continue; }
      stats.projects++;
    }
    const pg = p.genesis;
    const ws = wsOf(state, pg);
    if (!pg.stages) pg.stages = ((await gx(`/workspaces/${ws}/projects/${pg.projectId}`)) || {}).project?.stages || [];

    // Tareas borradas en el portal → se archivan en Genesis
    const ids = new Set(p.tasks.map((t) => t.id));
    for (const old of before?.projects?.find((x) => x.id === p.id)?.tasks || []) {
      if (ids.has(old.id) || !old.genesis?.id || old.genesis.removed) continue;
      await gx(`/workspaces/${ws}/projects/${pg.projectId}/tasks/${old.genesis.id}`, { method: 'PATCH', body: { archived: true } }).catch(() => {});
      stats.archived++;
      writes++;
    }

    const ctx = { sched, stages: pg.stages };
    for (const t of p.tasks) {
      if (t.genesis?.removed) continue;
      const want = desiredTask(p, t, ctx);
      const h = hashOf(want);
      if (t.genesis?.hash === h) continue;
      if (writes >= limit) { stats.pending++; continue; }
      const isNew = !t.genesis?.id;
      const gt = await writeTask(ws, pg, t, want);
      writes++;
      if (!gt) { t.genesis = { ...t.genesis, removed: true }; continue; }
      t.genesis = { ...t.genesis, id: gt.id, hash: h, remote: remoteOf(gt) }; // conserva importedAt y changedAt
      if (isNew) stats.created++; else stats.updated++;
    }
    pg.lastPush = localTime();
  }
  state.lastError = null;
  state.pending = stats.pending;
  state.notAllowed = stats.notAllowed || 0;
  return stats;
}

// ---------- Genesis → Portal ----------
// Aplica a la tarea lo que cambió en Genesis desde la última vez. Devuelve true si cambió algo.
export function applyGenesisTask(db, p, t, gt) {
  const prev = t.genesis?.remote || {};
  const now = remoteOf(gt);
  let changed = false;
  if (now.archived && !prev.archived) {
    // Archivada (o "borrada") en Genesis: la tarea se conserva en el portal y deja de sincronizarse
    t.genesis = { ...t.genesis, removed: true, remote: now };
    return true;
  }
  if (now.title !== prev.title && now.title && now.title !== t.title) { t.title = now.title; changed = true; }
  if (now.description !== prev.description && now.description !== (t.description || '').trimEnd()) { t.description = now.description; changed = true; }
  if (now.deadline !== prev.deadline && (now.deadline || null) !== (t.dueDate || null)) { t.dueDate = now.deadline || null; changed = true; }
  if (now.status !== prev.status) {
    const next = fromGenesisStatus(now.status, t.status);
    if (next !== t.status) {
      setTaskStatus(t, next, localTime(gt.updatedAt), db.settings);
      changed = true;
    }
  }
  t.genesis = { ...t.genesis, id: gt.id, remote: now };
  if (changed) {
    t.genesis.changedAt = new Date().toISOString();
    t.genesis.hash = null; // se recalcula en el siguiente envío
  }
  return changed;
}

function importTask(p, gt) {
  const stages = p.genesis?.stages;
  const t = {
    id: uid('t'), title: gt.title, description: stripMeta(gt.description), phase: stageName(stages, gt.stage),
    role: '', estimate: 0, deps: [], status: 'todo', log: [], createdAt: localTime(gt.createdAt),
    ...(gt.deadline ? { dueDate: gt.deadline } : {}),
  };
  t.status = fromGenesisStatus(gt.status, 'todo');
  if (t.status === 'done') t.doneAt = localTime(gt.completedAt || gt.updatedAt);
  if (t.status !== 'todo') t.startedAt = localTime(gt.startDate || gt.createdAt);
  t.genesis = { id: gt.id, hash: null, remote: remoteOf(gt), importedAt: new Date().toISOString() };
  p.tasks.push(t);
}

// Avance y fase actual del proyecto tal como los calcula Genesis (ponderado por fases)
export function genesisProgressOf(rp) {
  const out = {};
  if (typeof rp.progressPercent === 'number' && Number.isFinite(rp.progressPercent)) out.progressPercent = Math.max(0, Math.min(100, Math.round(rp.progressPercent)));
  if (rp.currentStage) {
    out.currentStage = rp.currentStage;
    out.currentStageName = (rp.stages || []).find((st) => st.id === rp.currentStage)?.name || rp.currentStage;
  }
  if (rp.statusLabel) out.statusLabel = rp.statusLabel;
  return out;
}

// Trae de Genesis los cambios de las tarjetas y los proyectos/tarjetas nuevos del workspace.
export async function pullArea(db) {
  const state = stateOf(db);
  const wsIds = await resolveWorkspaces(state);
  const startedAt = new Date().toISOString();
  const stats = { changed: 0, imported: 0, projects: 0 };
  const remote = await remoteProjectsOf(wsIds);
  const linked = new Map((db.projects || []).filter((p) => p.genesis?.projectId).map((p) => [p.genesis.projectId, p]));

  // Proyectos creados en Genesis → proyectos nuevos del área
  for (const rp of remote) {
    if (linked.has(rp.id) || state.ignored.includes(rp.id)) continue;
    // Si en el portal ya hay un proyecto sin ligar con el mismo nombre, se ligan en vez de duplicarlo
    const same = (db.projects || []).find((p) => !p.genesis?.projectId && norm(p.name) === norm(rp.name));
    if (same) {
      same.genesis = { projectId: rp.id, workspaceId: rp.workspaceId, url: `${genesisAppUrl()}/`, linkedAt: localTime(), stages: rp.stages || null };
      linked.set(rp.id, same);
      continue;
    }
    const today = localTime().slice(0, 10);
    const p = {
      id: uid('p'), name: rp.name, client: rp.tagline || '', description: (rp.objectives || []).join('\n'),
      startDate: today,
      sprintWeeks: db.settings?.sprintWeeks || 2, priority: (db.projects || []).length + 1,
      members: [], color: rp.color || '#6d78e8', status: 'activo', baseline: null, tasks: [],
      genesis: { projectId: rp.id, workspaceId: rp.workspaceId, url: `${genesisAppUrl()}/`, linkedAt: localTime(), stages: rp.stages || null, importedAt: new Date().toISOString() },
    };
    db.projects.push(p);
    linked.set(rp.id, p);
    stats.projects++;
  }
  // Proyectos ligados que se borraron en Genesis: se desligan (el portal los conserva y los vuelve a crear)
  const remoteIds = new Set(remote.map((rp) => rp.id));
  for (const [rid, p] of linked) {
    if (remoteIds.has(rid)) continue;
    delete p.genesis;
    for (const t of p.tasks) delete t.genesis;
    linked.delete(rid);
  }

  for (const [rid, p] of linked) {
    const rp = remote.find((x) => x.id === rid);
    if (rp?.stages) p.genesis.stages = rp.stages;
    if (rp?.workspaceId) p.genesis.workspaceId = rp.workspaceId;
    if (rp) Object.assign(p.genesis, genesisProgressOf(rp));
    const { tasks = [] } = (await gx(`/workspaces/${wsOf(state, p.genesis)}/projects/${rid}/tasks?includeArchived=true&limit=500`)) || {};
    const byId = new Map(p.tasks.filter((t) => t.genesis?.id).map((t) => [t.genesis.id, t]));
    for (const gt of tasks) {
      const t = byId.get(gt.id);
      if (t) {
        if (!t.genesis.removed && applyGenesisTask(db, p, t, gt)) stats.changed++;
      } else if (!gt.archived && !state.ignoredTasks.includes(gt.id)) {
        // Tarea del portal sin ligar con el mismo título (p. ej. al ligar un proyecto que ya existía
        // en los dos lados): se ligan y gana lo que diga Genesis en la siguiente vuelta
        const same = p.tasks.find((t) => !t.genesis?.id && norm(t.title) === norm(gt.title));
        if (same) { same.genesis = { id: gt.id, hash: null, remote: {} }; applyGenesisTask(db, p, same, gt); byId.set(gt.id, same); stats.changed++; }
        else { importTask(p, gt); stats.imported++; }
      }
    }
    // Tarjetas que ya no existen en Genesis: la tarea se queda en el portal y deja de sincronizarse
    const seen = new Set(tasks.map((gt) => gt.id));
    for (const t of p.tasks) if (t.genesis?.id && !t.genesis.removed && !seen.has(t.genesis.id)) { t.genesis.removed = true; stats.changed++; }
  }
  state.lastPullIso = startedAt;
  state.lastPull = localTime();
  state.lastError = null;
  return stats;
}

export const pullDue = (db) => !db.genesis?.lastPullIso || Date.now() - Date.parse(db.genesis.lastPullIso) > PULL_EVERY_MS;

// Ida y vuelta completa. Nunca lanza: deja el error en db.genesis.lastError.
export async function syncArea(db, { before = null, pull = true, push = true, limit } = {}) {
  const out = {};
  try {
    forgetDeleted(db, before);
    if (pull) out.pulled = await pullArea(db);
    if (push) out.pushed = await pushArea(db, { before, limit });
  } catch (err) {
    stateOf(db).lastError = `${localTime()} · ${err.message}`;
    out.error = err.message;
  }
  return out;
}
