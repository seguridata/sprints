// Sincronización en ambos sentidos entre los proyectos del portal y repositorios de GitHub.
//   Portal → GitHub: cada tarea es un Issue, cada sprint un Milestone; el estado se refleja con
//                    etiquetas ("en progreso", "en revisión") o cerrando el issue.
//   GitHub → Portal: issues cerrados/reabiertos, etiquetas, PRs abiertos o fusionados y commits que
//                    mencionan "#N" mueven las tareas. Llega por webhook o con "Sincronizar ahora".
// Acceso: cada persona conecta su cuenta de GitHub desde "Mi cuenta" (OAuth). El proyecto usa el
// token de quien lo ligó; si no hay, el token de la organización (GITHUB_TOKEN), si existe.
import crypto from 'node:crypto';
import {
  schedulePortfolio, sprintsFor, makeCalendar, taskBaseEstimate, taskEstimate, aiFactorFor,
  nowLocalString, setTaskStatus, uid,
} from './scheduler.js';

const API = 'https://api.github.com';
export const githubOAuthReady = () => Boolean(process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET);
export const githubConfigured = () => githubOAuthReady() || Boolean(process.env.GITHUB_TOKEN);
export const githubOrg = () => process.env.GITHUB_ORG || 'seguridata';
export const webhookUrl = () => (process.env.APP_URL ? `${process.env.APP_URL.replace(/\/$/, '')}/api/github-webhook` : null);
export const webhookReady = () => Boolean(webhookUrl() && process.env.GITHUB_WEBHOOK_SECRET);
const tz = () => process.env.APP_TIMEZONE || 'America/Mexico_City';
const localTime = (iso) => nowLocalString(iso ? new Date(iso) : new Date(), tz());

export const MARKER_LABEL = 'agente-sprints';
export const STATUS_LABELS = { doing: 'en progreso', review: 'en revisión' };
const LABEL_COLORS = { [MARKER_LABEL]: '84bd29', 'en progreso': 'eda100', 'en revisión': '6250d6' };
const marker = (taskId) => `<!-- agente-sprints:task:${taskId} -->`;
const MARKER_RE = /<!-- agente-sprints:task:([\w-]+) -->/;
const MAX_PER_RUN = 25; // límite de issues por guardado normal (el resto se envía en la siguiente sincronización)

// ---------- cliente REST ----------
// ---------- tokens de usuario (cifrados con una llave derivada de SESSION_SECRET) ----------
function tokenKey() {
  const secret = process.env.SESSION_SECRET || process.env.GITHUB_CLIENT_SECRET || 'local-dev';
  return crypto.createHash('sha256').update(`github-token:${secret}`).digest();
}
export function encryptToken(token) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', tokenKey(), iv);
  const enc = Buffer.concat([c.update(token, 'utf8'), c.final()]);
  return `v1:${iv.toString('base64')}:${c.getAuthTag().toString('base64')}:${enc.toString('base64')}`;
}
export function decryptToken(stored) {
  try {
    const [v, iv, tag, data] = String(stored || '').split(':');
    if (v !== 'v1') return null;
    const d = crypto.createDecipheriv('aes-256-gcm', tokenKey(), Buffer.from(iv, 'base64'));
    d.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8');
  } catch { return null; }
}
export const userToken = (user) => (user?.github?.token ? decryptToken(user.github.token) : null);
// Token con el que se sincroniza un proyecto: el de quien lo ligó, o el de la organización
export function tokenForProject(db, project) {
  const owner = (db.users || []).find((u) => u.id === project.github?.connectedBy);
  return userToken(owner) || process.env.GITHUB_TOKEN || null;
}

// ---------- OAuth (conectar la cuenta de GitHub de cada usuario) ----------
export function oauthStartUrl(redirectUri, state) {
  const params = new URLSearchParams({
    client_id: process.env.GITHUB_CLIENT_ID, redirect_uri: redirectUri, state,
    scope: 'repo admin:repo_hook read:org', allow_signup: 'false',
  });
  return `https://github.com/login/oauth/authorize?${params}`;
}
export async function oauthExchange(code, redirectUri) {
  const r = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'agente-sprints' },
    body: JSON.stringify({ client_id: process.env.GITHUB_CLIENT_ID, client_secret: process.env.GITHUB_CLIENT_SECRET, code, redirect_uri: redirectUri }),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.access_token) throw new Error(`GitHub rechazó la conexión (${j.error_description || j.error || r.status}).`);
  const me = await gh('/user', { token: j.access_token });
  return { token: j.access_token, login: me.login, name: me.name || me.login, avatar: me.avatar_url, scopes: j.scope || '' };
}

export async function gh(path, { method = 'GET', body, token } = {}) {
  const tk = token || process.env.GITHUB_TOKEN;
  if (!tk) throw Object.assign(new Error('No hay una cuenta de GitHub conectada para esta operación. Conéctala en "Mi cuenta".'), { status: 401 });
  const r = await fetch(path.startsWith('http') ? path : API + path, {
    method,
    headers: {
      Authorization: `Bearer ${tk}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'agente-sprints',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (r.status === 204) return null;
  const j = await r.json().catch(() => null);
  if (!r.ok) {
    const detail = j?.errors?.map((e) => e.message || e.code).filter(Boolean).join('; ');
    throw Object.assign(new Error(`GitHub ${r.status}: ${j?.message || r.statusText}${detail ? ` (${detail})` : ''}`), { status: r.status });
  }
  return j;
}
async function paginate(path, max = 20, token) {
  const out = [];
  for (let page = 1; page <= max; page++) {
    const items = await gh(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`, { token });
    out.push(...items);
    if (items.length < 100) break;
  }
  return out;
}

// ---------- repositorios y webhook ----------
// Repos a los que la persona puede escribir: los suyos y los de sus organizaciones
export async function listRepos(token) {
  const repos = await paginate('/user/repos?sort=updated&affiliation=owner,collaborator,organization_member', 5, token);
  return repos.filter((r) => !r.archived && r.permissions?.push !== false)
    .map((r) => ({ fullName: r.full_name, private: r.private, url: r.html_url, admin: Boolean(r.permissions?.admin) }));
}
export async function listOwners(token) {
  const me = await gh('/user', { token });
  const orgs = await gh('/user/orgs', { token }).catch(() => []);
  return [me.login, ...orgs.map((o) => o.login)];
}
// Crea un repo privado en la cuenta personal o en una organización
export async function createRepo(token, owner, name, description) {
  const me = await gh('/user', { token });
  const path = !owner || owner === me.login ? '/user/repos' : `/orgs/${owner}/repos`;
  const r = await gh(path, {
    method: 'POST', token,
    body: { name, description: description?.slice(0, 300) || '', private: true, auto_init: true, has_issues: true },
  });
  return { fullName: r.full_name, url: r.html_url };
}

export async function ensureWebhook(repo, token) {
  if (!webhookReady()) return { skipped: 'Falta APP_URL o GITHUB_WEBHOOK_SECRET en el servidor; usa "Sincronizar ahora".' };
  const url = webhookUrl();
  const hooks = await gh(`/repos/${repo}/hooks`, { token });
  const found = hooks.find((h) => h.config?.url === url);
  if (found) return { id: found.id };
  const h = await gh(`/repos/${repo}/hooks`, {
    method: 'POST', token,
    body: { name: 'web', active: true, events: ['issues', 'pull_request', 'push'], config: { url, content_type: 'json', secret: process.env.GITHUB_WEBHOOK_SECRET, insecure_ssl: '0' } },
  });
  return { id: h.id };
}

export function verifySignature(raw, signature) {
  const secret = process.env.GITHUB_WEBHOOK_SECRET;
  if (!secret || !signature) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex');
  return expected.length === signature.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
}

// ---------- Portal → GitHub ----------
const slug = (s) => String(s || '').toLowerCase().trim();
const hashOf = (o) => crypto.createHash('sha1').update(JSON.stringify(o)).digest('hex');

function issueBody(project, t, settings) {
  const base = taskBaseEstimate(t);
  const ai = taskEstimate(t, settings);
  const pct = Math.round(aiFactorFor(t, settings) * 100);
  const deps = (t.deps || []).map((d) => project.tasks.find((x) => x.id === d)?.github?.issue).filter(Boolean).map((n) => `#${n}`);
  const app = process.env.APP_URL ? `[Agente de Sprints](${process.env.APP_URL.replace(/\/$/, '')})` : 'Agente de Sprints';
  return [
    t.description?.trim() || '',
    '',
    `**Estimación:** ${base} h tradicionales → **${ai} h con IA** (${pct} %)`,
    [t.phase && `**Fase:** ${t.phase}`, t.role && `**Rol:** ${t.role}`].filter(Boolean).join(' · '),
    deps.length ? `**Depende de:** ${deps.join(', ')}` : '',
    t.dueDate ? `**Fecha límite:** ${t.dueDate}` : '',
    '',
    `_Gestionado desde ${app}. Los cambios de estado aquí (cerrar, reabrir, etiquetas "en progreso"/"en revisión") se reflejan en el portal._`,
    marker(t.id),
  ].filter((l, i, a) => l !== '' || (a[i - 1] !== '' && i > 0)).join('\n').trim();
}

function desiredIssue(project, t, ctx) {
  const labels = [MARKER_LABEL];
  if (t.phase) labels.push(`fase: ${t.phase}`);
  if (t.role) labels.push(`rol: ${t.role}`);
  if (STATUS_LABELS[t.status]) labels.push(STATUS_LABELS[t.status]);
  const st = ctx.sched.tasks[t.id];
  const memberId = t.assignee || st?.assignee;
  const member = ctx.team.find((m) => m.id === memberId);
  // Usuario de GitHub: el de la cuenta ligada a esa persona del Equipo, o el escrito en Equipo
  const login = ctx.users.find((u) => u.memberId === memberId && u.github?.login)?.github.login || member?.github;
  return {
    title: t.title,
    body: issueBody(project, t, ctx.settings),
    labels: labels.sort(),
    state: t.status === 'done' ? 'closed' : 'open',
    milestone: st?.sprint != null ? ctx.milestones[st.sprint] ?? null : null,
    assignees: login ? [login] : [],
  };
}

async function ensureLabels(repo, names, cache) {
  const token = cache.token;
  if (!cache.labels) cache.labels = new Set((await paginate(`/repos/${repo}/labels`, 3, token)).map((l) => slug(l.name)));
  for (const name of names) {
    if (cache.labels.has(slug(name))) continue;
    try {
      await gh(`/repos/${repo}/labels`, { method: 'POST', token, body: { name, color: LABEL_COLORS[name] || 'cfd3d7' } });
    } catch (err) {
      if (err.status !== 422) throw err; // 422 = ya existía con otro uso de mayúsculas
    }
    cache.labels.add(slug(name));
  }
}

// Un Milestone por sprint ("Sprint N") con la fecha de fin del sprint
async function ensureMilestones(repo, project, sprints, needed, cache) {
  project.github.milestones ||= {};
  const map = project.github.milestones;
  if (!needed.some((i) => map[i] == null)) return map;
  if (!cache.milestones) cache.milestones = await paginate(`/repos/${repo}/milestones?state=all`, 3, cache.token);
  for (const i of needed) {
    if (map[i] != null) continue;
    const s = sprints[i];
    const title = s?.name || `Sprint ${i + 1}`;
    let m = cache.milestones.find((x) => x.title === title);
    if (!m) {
      m = await gh(`/repos/${repo}/milestones`, {
        method: 'POST', token: cache.token,
        body: { title, description: s ? `${s.start} → ${s.end} · capacidad ${s.capacity} h` : '', due_on: s ? `${s.end}T23:59:59Z` : undefined },
      });
      cache.milestones.push(m);
    }
    map[i] = m.number;
  }
  return map;
}

async function writeIssue(repo, t, want, token) {
  const payload = { title: want.title, body: want.body, labels: want.labels, milestone: want.milestone, assignees: want.assignees };
  const send = async (p) => {
    if (t.github?.issue) return gh(`/repos/${repo}/issues/${t.github.issue}`, { method: 'PATCH', token, body: { ...p, state: want.state } });
    const created = await gh(`/repos/${repo}/issues`, { method: 'POST', token, body: p });
    if (want.state === 'closed') await gh(`/repos/${repo}/issues/${created.number}`, { method: 'PATCH', token, body: { state: 'closed', state_reason: 'completed' } });
    return created;
  };
  try {
    return await send(payload);
  } catch (err) {
    // Usuario de GitHub inválido o sin acceso al repo: se reintenta sin asignar
    if (err.status === 422 && payload.assignees.length) return send({ ...payload, assignees: [] });
    throw err;
  }
}

// Envía a GitHub las tareas nuevas o cambiadas de un proyecto ligado (y cierra las eliminadas).
export async function pushProject(db, project, { before = null, limit = MAX_PER_RUN } = {}) {
  const repo = project.github?.repo;
  const token = tokenForProject(db, project);
  if (!repo || !token) return { skipped: true };
  const settings = db.settings;
  const sched = schedulePortfolio(db, localTime());
  const sp = sched.projects[project.id];
  const cal = makeCalendar(settings);
  const sprints = sp?.sprints || sprintsFor(project, cal, Date.now());
  const cache = { token };
  const stats = { created: 0, updated: 0, closed: 0, pending: 0 };

  // Tareas eliminadas en el portal → se cierra su issue como "no planeado"
  const now = new Set(project.tasks.map((t) => t.id));
  for (const old of before?.projects?.find((p) => p.id === project.id)?.tasks || []) {
    if (now.has(old.id) || !old.github?.issue) continue;
    await gh(`/repos/${repo}/issues/${old.github.issue}/comments`, { method: 'POST', token, body: { body: 'Tarea eliminada en Agente de Sprints.' } }).catch(() => {});
    await gh(`/repos/${repo}/issues/${old.github.issue}`, { method: 'PATCH', token, body: { state: 'closed', state_reason: 'not_planned' } }).catch(() => {});
    stats.closed++;
  }

  // Dos pasadas: en la segunda ya existen los números de issue de las dependencias recién creadas
  for (let pass = 0; pass < 2; pass++) {
    const needed = [...new Set(project.tasks.map((t) => sched.tasks[t.id]?.sprint).filter((x) => x != null))];
    const milestones = await ensureMilestones(repo, project, sprints, needed, cache);
    const ctx = { sched, settings, team: db.team || [], users: (db.users || []).filter((u) => !db.areaId || u.areaId === db.areaId), milestones };
    const todo = project.tasks.map((t) => ({ t, want: desiredIssue(project, t, ctx) })).filter(({ t, want }) => t.github?.hash !== hashOf(want));
    if (!todo.length) break;
    await ensureLabels(repo, [...new Set(todo.flatMap(({ want }) => want.labels))], cache);
    let created = 0;
    for (const [i, { t, want }] of todo.entries()) {
      if (i >= limit) { stats.pending = todo.length - limit; break; }
      const isNew = !t.github?.issue;
      const issue = await writeIssue(repo, t, want, token);
      t.github = { issue: issue.number, url: issue.html_url, hash: hashOf(want) };
      if (isNew) { stats.created++; created++; } else stats.updated++;
    }
    if (!created || stats.pending) break;
  }
  project.github.lastPush = localTime();
  project.github.pending = stats.pending;
  project.github.lastError = null;
  return stats;
}

// Tras cualquier guardado: envía a GitHub los proyectos ligados que cambiaron. Nunca rompe el guardado.
export async function pushLinked(before, after) {
  const results = [];
  for (const p of after.projects || []) {
    if (!p.github?.repo) continue;
    const old = before.projects?.find((x) => x.id === p.id);
    if (old && JSON.stringify(old.tasks) === JSON.stringify(p.tasks) && old.name === p.name && old.startDate === p.startDate && old.sprintWeeks === p.sprintWeeks) continue;
    try {
      results.push({ id: p.id, ...(await pushProject(after, p, { before })) });
    } catch (err) {
      p.github.lastError = `${localTime()} · ${err.message}`;
      results.push({ id: p.id, error: err.message });
    }
  }
  return results;
}

// ---------- GitHub → Portal ----------
const refsIn = (text) => [...String(text || '').matchAll(/(?:^|[^\w&])#(\d+)\b/g)].map((m) => Number(m[1]));
const closingRefsIn = (text) => [...String(text || '').matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|cierra|cerrar|resuelve)\s*:?\s+#(\d+)\b/gi)].map((m) => Number(m[1]));
export { refsIn, closingRefsIn };

const findTaskByIssue = (project, number) => project.tasks.find((t) => t.github?.issue === number);

// Aplica el estado de un issue de GitHub a su tarea (o crea la tarea si el issue nació en GitHub)
export function applyIssue(db, project, issue) {
  if (issue.pull_request) return false;
  const markerId = MARKER_RE.exec(issue.body || '')?.[1];
  let t = findTaskByIssue(project, issue.number) || (markerId && project.tasks.find((x) => x.id === markerId));
  let changed = false;
  if (!t) {
    if (markerId) return false; // issue de una tarea que ya no existe en el portal
    if (issue.state === 'closed' && issue.state_reason === 'not_planned') return false;
    const label = (prefix) => issue.labels?.map((l) => (typeof l === 'string' ? l : l.name)).find((n) => slug(n).startsWith(prefix))?.split(':').slice(1).join(':').trim() || '';
    t = { id: uid('t'), title: issue.title, description: '', phase: label('fase:'), role: label('rol:'), estimate: 0, deps: [], status: 'todo', log: [], createdAt: localTime(issue.created_at) };
    t.github = { issue: issue.number, url: issue.html_url, hash: null, importedAt: new Date().toISOString() };
    project.tasks.push(t);
    changed = true;
  }
  t.github = { ...(t.github || {}), issue: issue.number, url: issue.html_url };
  if (issue.title && issue.title !== t.title) { t.title = issue.title; changed = true; }
  const names = (issue.labels || []).map((l) => slug(typeof l === 'string' ? l : l.name));
  let status = t.status;
  if (issue.state === 'closed') {
    if (issue.state_reason !== 'not_planned') status = 'done';
  } else if (names.includes(STATUS_LABELS.review)) status = 'review';
  else if (names.includes(STATUS_LABELS.doing)) status = 'doing';
  else if (t.status === 'done' || t.status === 'review' || t.status === 'doing') status = t.status === 'done' ? 'todo' : t.status;
  if (status !== t.status) {
    setTaskStatus(t, status, localTime(issue.state === 'closed' ? issue.closed_at : issue.updated_at), db.settings);
    changed = true;
  }
  if (changed) t.github.changedAt = new Date().toISOString();
  return changed;
}

// Cambios de estado provocados por PRs y commits que mencionan tareas (#N)
function moveRefs(db, project, numbers, status, when) {
  let changed = false;
  const order = { todo: 0, doing: 1, review: 2, done: 3 };
  for (const n of new Set(numbers)) {
    const t = findTaskByIssue(project, n);
    if (!t || order[t.status] >= order[status]) continue;
    setTaskStatus(t, status, when, db.settings);
    t.github.changedAt = new Date().toISOString();
    changed = true;
  }
  return changed;
}

// Procesa un evento del webhook. Devuelve true si cambió algo.
export function applyWebhookEvent(db, event, payload) {
  const repo = payload.repository?.full_name?.toLowerCase();
  const project = (db.projects || []).find((p) => p.github?.repo?.toLowerCase() === repo);
  if (!project) return { project: null, changed: false };
  let changed = false;
  if (event === 'issues' && payload.issue) {
    changed = applyIssue(db, project, payload.issue);
  } else if (event === 'pull_request' && payload.pull_request) {
    const pr = payload.pull_request;
    const text = `${pr.title}\n${pr.body || ''}\n${pr.head?.ref || ''}`;
    if (['opened', 'reopened', 'ready_for_review', 'synchronize', 'edited'].includes(payload.action) && !pr.draft) {
      changed = moveRefs(db, project, refsIn(text), 'review', localTime(pr.updated_at));
    } else if (payload.action === 'closed' && pr.merged) {
      changed = moveRefs(db, project, closingRefsIn(text), 'done', localTime(pr.merged_at));
    }
  } else if (event === 'push') {
    const refs = (payload.commits || []).flatMap((c) => refsIn(c.message));
    changed = moveRefs(db, project, refs, 'doing', localTime(payload.head_commit?.timestamp));
  }
  if (changed) project.github.lastPull = localTime();
  return { project, changed };
}

// "Sincronizar ahora": trae de GitHub los issues modificados desde la última vez
export async function pullProject(db, project) {
  const repo = project.github?.repo;
  const token = tokenForProject(db, project);
  if (!repo || !token) return { changed: 0 };
  const since = project.github.lastPullIso ? `&since=${encodeURIComponent(project.github.lastPullIso)}` : '';
  const startedAt = new Date().toISOString();
  const issues = await paginate(`/repos/${repo}/issues?state=all&sort=updated&direction=asc${since}`, 10, token);
  let changed = 0;
  for (const issue of issues) if (applyIssue(db, project, issue)) changed++;
  project.github.lastPullIso = startedAt;
  project.github.lastPull = localTime();
  return { changed, seen: issues.length };
}

