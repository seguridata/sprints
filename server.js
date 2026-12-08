// Servidor: sirve la interfaz, guarda los datos y conecta el chat con Claude o ChatGPT.
// En local se ejecuta con `npm start`; en Vercel, las funciones de /api reutilizan `handler`.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { loadRoot, saveRoot, loadDb, saveDb, loadArea, saveArea, deleteArea, newAreaData, seedDb, defaultAreaNames, storageKind } from './lib/store.js';
import { chat, PROVIDERS, serverKeys, serverNow } from './lib/agent.js';
import { diffActivity, appendActivity } from './lib/activity.js';
import {
  hashPassword, verifyPassword, passwordProblem, createSessionToken, sessionCookie, userFromRequest,
  isAdmin, isSuperAdmin, publicUser, viewFor, mergeFromUser,
} from './lib/auth.js';
import { uid } from './lib/scheduler.js';
import { googleEnabled, allowedDomain, startUrl, finishLogin, adminEmails, STATE_COOKIE } from './lib/google.js';
import {
  githubOAuthReady, githubConfigured, webhookReady, oauthStartUrl, oauthExchange, encryptToken, userToken,
  listRepos, listOwners, createRepo, ensureWebhook, verifySignature, gh, pushProject, pushLinked, pullProject,
  applyWebhookEvent,
} from './lib/github.js';
import { isGenesisArea, genesisConfigured, genesisAreaName, genesisAppUrl, pullDue, syncArea } from './lib/genesis.js';
import { canSeeProject } from './lib/auth.js';
import { parseCookies } from './lib/auth.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3210;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.png': 'image/png', '.json': 'application/json' };
const STATIC_ROOTS = { '/lib/': path.join(here, 'lib'), '/': path.join(here, 'public') };

const send = (res, code, body, type = 'application/json; charset=utf-8') => {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
};

// En Vercel el cuerpo máximo de una solicitud es 4.5 MB (los adjuntos en base64 cuentan)
const BODY_LIMIT = process.env.VERCEL ? 4.5 * 1024 * 1024 : 40 * 1024 * 1024;

function readBody(req, limit = BODY_LIMIT) {
  // Vercel puede entregar el cuerpo ya interpretado
  if (process.env.VERCEL && req.body !== undefined) {
    return Promise.resolve(typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {});
  }
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error(`El mensaje es demasiado grande (máx. ${Math.round(limit / 1048576)} MB con adjuntos)`), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res) {
  const url = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  for (const [prefix, dir] of Object.entries(STATIC_ROOTS)) {
    if (!url.startsWith(prefix)) continue;
    const rel = url.slice(prefix.length) || 'index.html';
    const file = path.resolve(dir, rel);
    if (!file.startsWith(dir + path.sep) && file !== dir) return send(res, 403, 'Prohibido', 'text/plain');
    if (prefix === '/lib/' && path.basename(file) !== 'scheduler.js') continue; // solo se publica el motor de cálculo
    if (fs.existsSync(file) && fs.statSync(file).isFile()) {
      return send(res, 200, fs.readFileSync(file), MIME[path.extname(file)] || 'application/octet-stream');
    }
  }
  send(res, 404, 'No encontrado', 'text/plain');
}

const providersInfo = () => {
  const keys = serverKeys();
  return Object.fromEntries(Object.entries(PROVIDERS).map(([id, p]) => [id, { label: p.label, defaultModel: p.defaultModel, serverKey: keys[id] }]));
};

// ---------- cuentas y permisos ----------
const clean = (v, max = 120) => String(v ?? '').trim().slice(0, max);
const normEmail = (v) => clean(v, 200).toLowerCase();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- áreas ----------
// Cada área es un espacio aislado (proyectos, equipo, plantillas, calendario y agente propios).
const areaById = (root, id) => (root.areas || []).find((a) => a.id === id) || null;
async function createArea(root, name, { from = null, seed = false } = {}) {
  const area = { id: uid('area_'), name, createdAt: serverNow() };
  await saveArea(area.id, seed ? seedDb() : newAreaData(from));
  root.areas.push(area);
  return area;
}
// Registra un evento general (sin proyecto) en la actividad de un área
async function logArea(root, areaId, text, author) {
  if (!areaById(root, areaId)) return;
  const data = await loadArea(areaId);
  data.activity = appendActivity(data.activity, [{ id: uid('a'), at: serverNow(), author, projectId: null, projectName: null, text }]);
  await saveArea(areaId, data);
}
// Áreas que ve la persona: todas para el administrador general, la suya para los demás
function areasFor(root, me) {
  const count = (id) => root.users.filter((u) => u.areaId === id && !u.disabled).length;
  return root.areas.filter((a) => isSuperAdmin(me) || a.id === me.areaId).map((a) => ({ ...a, users: count(a.id) }));
}

// Código para crear el primer administrador: SETUP_CODE, o APP_PASSWORD si ya estaba configurada.
// En Vercel es obligatorio, para que el primer visitante de la URL no pueda volverse administrador.
function setupCodeOk(code) {
  const expected = process.env.SETUP_CODE || process.env.APP_PASSWORD;
  if (!expected) return !process.env.VERCEL;
  const a = crypto.createHash('sha256').update(String(code || '')).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

// Cuerpo crudo (necesario para validar la firma de los webhooks de GitHub)
function readRaw(req, limit = 5 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('Demasiado grande')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const publicBase = (req) => {
  if (process.env.APP_URL) return process.env.APP_URL.replace(/\/$/, '');
  const proto = req.headers['x-forwarded-proto'] || (process.env.VERCEL ? 'https' : 'http');
  return `${proto}://${req.headers['x-forwarded-host'] || req.headers.host}`;
};
const GH_STATE = 'sprints_gh_state';
const ghStateCookie = (value, req) => {
  const secure = req.headers['x-forwarded-proto'] === 'https' || process.env.VERCEL ? '; Secure' : '';
  return `${GH_STATE}=${value || ''}; Path=/api/github-auth; HttpOnly; SameSite=Lax; Max-Age=${value ? 600 : 0}${secure}`;
};

// Conectar la cuenta de GitHub de la persona (OAuth): inicio y regreso
async function handleGithubAuth(req, res, url) {
  const root = await loadRoot();
  const me = userFromRequest(req, root);
  const back = (q) => redirectWithCookies(res, `/?${q}`, [ghStateCookie(null, req)]);
  if (!me) return back('github_error=' + encodeURIComponent('Inicia sesión en el portal primero.'));
  if (!githubOAuthReady()) return back('github_error=' + encodeURIComponent('El servidor no tiene configurada la app de GitHub (GITHUB_CLIENT_ID y GITHUB_CLIENT_SECRET).'));
  const redirectUri = `${publicBase(req)}/api/github-auth`;
  const q = url.searchParams;
  if (q.get('action') === 'start') {
    const state = crypto.randomBytes(24).toString('base64url');
    return redirectWithCookies(res, oauthStartUrl(redirectUri, state), [ghStateCookie(state, req)]);
  }
  if (q.get('error')) return back('github_error=' + encodeURIComponent(q.get('error') === 'access_denied' ? 'Cancelaste la conexión con GitHub.' : q.get('error_description') || q.get('error')));
  if (!q.get('state') || q.get('state') !== parseCookies(req.headers.cookie)[GH_STATE]) return back('github_error=' + encodeURIComponent('La conexión expiró. Intenta de nuevo.'));
  try {
    const g = await oauthExchange(q.get('code'), redirectUri);
    me.github = { login: g.login, name: g.name, avatar: g.avatar, scopes: g.scopes, token: encryptToken(g.token), connectedAt: serverNow() };
    // La persona del Equipo ligada a esta cuenta (en su área) recibe su usuario de GitHub (para asignarle issues)
    if (areaById(root, me.areaId)) {
      const db = await loadDb(me.areaId, root);
      const member = db.team.find((m) => m.id === me.memberId);
      if (member) member.github = g.login;
      db.activity = appendActivity(db.activity, [{ id: uid('a'), at: serverNow(), author: me.name, projectId: null, projectName: null, text: `conectó su cuenta de GitHub (${g.login})` }]);
      await saveDb(db, { root: true });
    } else await saveRoot(root);
    return back('github=conectado');
  } catch (err) {
    return back('github_error=' + encodeURIComponent(err.message));
  }
}

// Webhook de GitHub: issues, pull requests y pushes de los repos ligados
async function handleGithubWebhook(req, res) {
  const raw = await readRaw(req);
  if (!verifySignature(raw, req.headers['x-hub-signature-256'])) return send(res, 401, { error: 'Firma inválida' });
  const event = req.headers['x-github-event'];
  if (event === 'ping') return send(res, 200, { ok: true, pong: true });
  const payload = JSON.parse(raw.toString('utf8') || '{}');
  // El repo está ligado a un proyecto de alguna área: se busca área por área
  const root = await loadRoot();
  for (const area of root.areas) {
    const db = await loadDb(area.id, root);
    const before = structuredClone(db);
    const { project, changed } = applyWebhookEvent(db, event, payload);
    if (!project) continue;
    if (!changed) return send(res, 200, { ok: true, changed: false });
    db.activity = appendActivity(db.activity, diffActivity(before, db, `GitHub · ${payload.sender?.login || 'alguien'}`, serverNow()));
    await saveDb(db);
    return send(res, 200, { ok: true, changed: true });
  }
  return send(res, 200, { ok: true, changed: false });
}

// /api/github: repos de la persona, ligar/desligar proyectos y sincronizar
async function handleGithub(req, res, me, db) {
  const body = req.method === 'POST' ? await readBody(req) : {};
  const action = body.action || 'status';
  const token = userToken(me) || process.env.GITHUB_TOKEN || null;
  const project = body.projectId ? db.projects.find((p) => p.id === body.projectId && canSeeProject(me, p)) : null;
  const before = structuredClone(db);
  const finish = async (extra = {}) => {
    db.activity = appendActivity(db.activity, diffActivity(before, db, me.name, serverNow()));
    await saveDb(db, { root: action === 'disconnect-account' });
    return send(res, 200, { ok: true, github: project?.github || null, ...extra });
  };
  switch (action) {
    case 'status':
      return send(res, 200, { oauth: githubOAuthReady(), orgToken: Boolean(process.env.GITHUB_TOKEN), webhook: webhookReady(), connected: Boolean(userToken(me)), login: me.github?.login || null });
    case 'repos': {
      if (!token) return send(res, 400, { error: 'Conecta tu cuenta de GitHub en "Mi cuenta" primero.' });
      const [repos, owners] = await Promise.all([listRepos(token), listOwners(token).catch(() => [])]);
      return send(res, 200, { repos, owners });
    }
    case 'disconnect-account': {
      delete me.github;
      return finish();
    }
    case 'connect': {
      if (!isAdmin(me)) return send(res, 403, { error: 'Solo un administrador puede ligar proyectos a GitHub.' });
      if (!project) return send(res, 404, { error: 'Proyecto no encontrado.' });
      if (!userToken(me) && !process.env.GITHUB_TOKEN) return send(res, 400, { error: 'Conecta tu cuenta de GitHub en "Mi cuenta" primero.' });
      let repo = String(body.repo || '').trim();
      let repoUrl = null;
      if (body.create) {
        const name = String(body.create.name || '').trim().replace(/[^\w.-]+/g, '-').slice(0, 90);
        if (!name) return send(res, 400, { error: 'Escribe el nombre del repositorio.' });
        const r = await createRepo(token, body.create.owner, name, project.description || project.name);
        repo = r.fullName;
        repoUrl = r.url;
      }
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return send(res, 400, { error: 'Elige un repositorio.' });
      const info = await gh(`/repos/${repo}`, { token });
      if (info.permissions && !info.permissions.push) return send(res, 403, { error: 'Tu cuenta de GitHub no tiene permiso de escritura en ese repositorio.' });
      if (!info.has_issues) await gh(`/repos/${repo}`, { method: 'PATCH', token, body: { has_issues: true } }).catch(() => {});
      project.github = { repo: info.full_name, url: repoUrl || info.html_url, connectedBy: me.id, connectedByLogin: me.github?.login || null, connectedAt: serverNow(), milestones: {} };
      const hook = await ensureWebhook(info.full_name, token).catch((err) => ({ skipped: `No se pudo crear el webhook: ${err.message}` }));
      project.github.webhook = hook.id ? 'activo' : hook.skipped;
      const pulled = await pullProject(db, project);   // importa issues que ya existían en el repo
      const pushed = await pushProject(db, project, { limit: 200 }); // crea issues y milestones de las tareas
      return finish({ pulled, pushed });
    }
    case 'sync': {
      if (!project?.github?.repo) return send(res, 404, { error: 'El proyecto no está ligado a GitHub.' });
      try {
        const pulled = await pullProject(db, project);
        const pushed = await pushProject(db, project, { limit: 100 });
        return finish({ pulled, pushed });
      } catch (err) {
        project.github.lastError = `${serverNow()} · ${err.message}`;
        await saveDb(db);
        return send(res, 502, { error: err.message });
      }
    }
    case 'disconnect': {
      if (!isAdmin(me)) return send(res, 403, { error: 'Solo un administrador puede desligar proyectos.' });
      if (!project?.github) return send(res, 404, { error: 'El proyecto no está ligado a GitHub.' });
      delete project.github;
      for (const t of project.tasks) delete t.github;
      return finish();
    }
    default:
      return send(res, 400, { error: 'Acción desconocida' });
  }
}

// /api/genesis: estado y "Sincronizar ahora" con el portal de innovación (solo en esa área)
async function handleGenesis(req, res, me, db, area) {
  if (!isGenesisArea(area)) return send(res, 404, { error: `La conexión con Genesis solo aplica al área ${genesisAreaName()}.` });
  const body = req.method === 'POST' ? await readBody(req) : {};
  if ((body.action || 'status') === 'status') return send(res, 200, { genesis: db.genesis || null, url: genesisAppUrl() });
  if (body.action !== 'sync') return send(res, 400, { error: 'Acción desconocida' });
  const before = structuredClone(db);
  const out = await syncArea(db, { before, limit: 200 });
  db.activity = appendActivity(db.activity, diffActivity(before, db, `Genesis · ${me.name}`, serverNow()));
  await saveDb(db);
  if (out.error) return send(res, 502, { error: out.error, genesis: db.genesis });
  return send(res, 200, { ok: true, ...out, genesis: db.genesis });
}

function redirectWithCookies(res, location, cookies) {
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store', 'Set-Cookie': cookies });
  res.end();
}
const stateCookie = (value, req) => {
  const secure = req.headers['x-forwarded-proto'] === 'https' || process.env.VERCEL ? '; Secure' : '';
  return `${STATE_COOKIE}=${value || ''}; Path=/api/auth; HttpOnly; SameSite=Lax; Max-Age=${value ? 600 : 0}${secure}`;
};

// Regreso de Google: valida el estado, el dominio y crea o actualiza la cuenta.
// Si la cuenta no existía se crea como miembro; los correos de ADMIN_EMAILS (o la primera
// persona, si aún no hay administradores) quedan como administradores.
async function googleCallback(req, res, q, root) {
  const fail = (msg) => redirectWithCookies(res, `/?login_error=${encodeURIComponent(msg)}`, [stateCookie(null, req)]);
  if (q.get('error')) return fail(q.get('error') === 'access_denied' ? 'Cancelaste el inicio de sesión.' : `Google respondió: ${q.get('error')}`);
  const expected = parseCookies(req.headers.cookie)[STATE_COOKIE];
  if (!expected || expected !== q.get('state')) return fail('La sesión de inicio expiró. Intenta de nuevo.');
  let g;
  try { g = await finishLogin(req, q.get('code')); } catch (err) { return fail(err.message); }
  let u = root.users.find((x) => x.email === g.email);
  const noAdmins = !root.users.some((x) => x.role === 'superadmin' && !x.disabled);
  const shouldBeAdmin = adminEmails().includes(g.email) || noAdmins;
  // Si la cuenta no existía entra sin área (un administrador la asigna); los administradores
  // generales sí reciben un área, y si aún no hay ninguna se crea "General".
  if (!u) {
    u = { id: uid('u'), email: g.email, name: g.name, role: shouldBeAdmin ? 'superadmin' : 'miembro', areaId: '', memberId: '', sessionVersion: 0, createdAt: serverNow(), provider: 'google' };
    root.users.push(u);
  } else {
    if (u.disabled) return fail('Tu cuenta está desactivada. Habla con un administrador.');
    if (adminEmails().includes(g.email)) u.role = 'superadmin';
    if (!u.name || u.name === u.email) u.name = g.name;
  }
  if (u.role === 'superadmin' && !areaById(root, u.areaId)) {
    if (!root.areas.length) {
      const first = await createArea(root, defaultAreaNames()[0], { seed: true });
      const base = await loadArea(first.id);
      for (const name of defaultAreaNames().slice(1)) await createArea(root, name, { from: base });
    }
    u.areaId = root.areas[0].id;
  }
  if (!u.lastLogin) await logArea(root, u.areaId, `entró por primera vez (${u.role === 'superadmin' ? 'administrador general' : u.role === 'admin' ? 'administrador' : 'miembro'})`, u.name);
  u.picture = g.picture;
  u.lastLogin = serverNow();
  await saveRoot(root);
  return redirectWithCookies(res, '/', [sessionCookie(createSessionToken(u), req), stateCookie(null, req)]);
}

function sendWithCookie(res, code, body, cookie) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Set-Cookie': cookie });
  res.end(JSON.stringify(body));
}

// Rutas /api/auth: consultar sesión, primer administrador, entrar, salir y cambiar contraseña
async function handleAuth(req, res, url) {
  const root = await loadRoot();
  const users = root.users;
  const google = googleEnabled();
  if (req.method === 'GET') {
    const q = url.searchParams;
    if (google && q.get('action') === 'google') {
      const { url: to, state } = startUrl(req);
      return redirectWithCookies(res, to, [stateCookie(state, req)]);
    }
    if (google && (q.get('code') || q.get('error'))) return googleCallback(req, res, q, root);
    const u = userFromRequest(req, root);
    return send(res, 200, {
      user: publicUser(u), mode: google ? 'google' : 'password', domain: allowedDomain(), storage: storageKind(),
      needsSetup: !google && users.length === 0, setupNeedsCode: Boolean(process.env.SETUP_CODE || process.env.APP_PASSWORD || process.env.VERCEL),
    });
  }
  const body = await readBody(req);
  // Con Google activado, solo se entra con la cuenta de la empresa (sin contraseñas locales)
  if (google && ['setup', 'login', 'password'].includes(body.action)) {
    return send(res, 400, { error: `El acceso es con tu cuenta de Google @${allowedDomain()}.` });
  }
  switch (body.action) {
    case 'setup': {
      if (users.length) return send(res, 409, { error: 'Ya existe un administrador. Inicia sesión.' });
      if (!setupCodeOk(body.code)) { await wait(600); return send(res, 403, { error: 'Código de instalación incorrecto.' }); }
      const email = normEmail(body.email);
      const name = clean(body.name, 60);
      if (!email.includes('@') || !name) return send(res, 400, { error: 'Escribe nombre y correo.' });
      const problem = passwordProblem(body.password);
      if (problem) return send(res, 400, { error: problem });
      // Instalación nueva: la primera cuenta es administrador general y se crea la primera área
      // Se crean las áreas de la empresa; la primera (o la que se escriba) es la del administrador
      if (!root.areas.length) {
        const first = await createArea(root, clean(body.area, 60) || defaultAreaNames()[0], { seed: true });
        const base = await loadArea(first.id);
        for (const name of defaultAreaNames()) if (name.toLowerCase() !== first.name.toLowerCase()) await createArea(root, name, { from: base });
      }
      const area = root.areas[0];
      const user = { id: uid('u'), email, name, role: 'superadmin', areaId: area.id, memberId: '', passwordHash: hashPassword(body.password), sessionVersion: 0, createdAt: serverNow() };
      root.users = [user];
      await logArea(root, area.id, 'creó la cuenta de administrador general', name);
      await saveRoot(root);
      return sendWithCookie(res, 200, { user: publicUser(user) }, sessionCookie(createSessionToken(user), req));
    }
    case 'login': {
      const u = users.find((x) => x.email === normEmail(body.email) && !x.disabled);
      if (!u || !verifyPassword(body.password, u.passwordHash)) { await wait(600); return send(res, 401, { error: 'Correo o contraseña incorrectos.' }); }
      return sendWithCookie(res, 200, { user: publicUser(u) }, sessionCookie(createSessionToken(u), req));
    }
    case 'logout':
      return sendWithCookie(res, 200, { ok: true }, sessionCookie(null, req));
    case 'password': {
      const u = userFromRequest(req, root);
      if (!u) return send(res, 401, { error: 'Inicia sesión.', needsLogin: true });
      if (!verifyPassword(body.current, u.passwordHash)) { await wait(600); return send(res, 403, { error: 'La contraseña actual no es correcta.' }); }
      const problem = passwordProblem(body.next);
      if (problem) return send(res, 400, { error: problem });
      u.passwordHash = hashPassword(body.next);
      u.sessionVersion = (u.sessionVersion || 0) + 1; // cierra las demás sesiones
      await saveRoot(root);
      return sendWithCookie(res, 200, { ok: true }, sessionCookie(createSessionToken(u), req));
    }
    default:
      return send(res, 400, { error: 'Acción desconocida' });
  }
}

// Rutas /api/users: administradores.
// El administrador general ve a todos, asigna áreas y puede nombrar otros administradores generales.
// El administrador de un área ve a la gente de su área y a las cuentas que aún no tienen área
// (para incorporarlas a la suya); no puede tocar a los administradores generales.
async function handleUsers(req, res, me, root) {
  if (!isAdmin(me)) return send(res, 403, { error: 'Solo un administrador puede gestionar usuarios.' });
  const sup = isSuperAdmin(me);
  const users = root.users;
  const visible = (u) => sup || u.areaId === me.areaId || !u.areaId;
  const listing = () => ({ users: users.filter(visible).map(publicUser), areas: areasFor(root, me) });
  const save = async (text, areaId = me.areaId) => {
    await logArea(root, areaId, text, me.name);
    await saveRoot(root);
    return send(res, 200, listing());
  };
  if (req.method === 'GET') return send(res, 200, listing());
  const body = await readBody(req);
  const memberOk = async (areaId, id) => (id && areaById(root, areaId) && (await loadArea(areaId)).team.some((m) => m.id === id) ? id : '');
  const roleOk = (r) => (r === 'superadmin' ? (sup ? 'superadmin' : null) : r === 'admin' ? 'admin' : 'miembro');
  const supers = users.filter((x) => x.role === 'superadmin' && !x.disabled);
  if (req.method === 'POST') {
    const email = normEmail(body.email);
    const name = clean(body.name, 60);
    if (!email.includes('@') || !name) return send(res, 400, { error: 'Escribe nombre y correo.' });
    if (users.some((x) => x.email === email)) return send(res, 409, { error: 'Ya existe un usuario con ese correo.' });
    const role = roleOk(body.role);
    if (!role) return send(res, 403, { error: 'Solo el administrador general puede crear administradores generales.' });
    const areaId = sup ? (areaById(root, body.areaId) ? body.areaId : '') : me.areaId;
    if (!areaId && role !== 'superadmin') return send(res, 400, { error: 'Elige el área de la persona.' });
    const google = googleEnabled();
    if (google && !email.endsWith(`@${allowedDomain()}`)) return send(res, 400, { error: `Solo se pueden dar de alta correos @${allowedDomain()}.` });
    if (!google) {
      const problem = passwordProblem(body.password);
      if (problem) return send(res, 400, { error: problem });
    }
    // En modo Google se da de alta "por adelantado": entra con su cuenta y hereda rol, área y persona
    users.push({ id: uid('u'), email, name, role, areaId: areaId || me.areaId, areaChosenAt: serverNow(), memberId: await memberOk(areaId, body.memberId), ...(google ? { provider: 'google' } : { passwordHash: hashPassword(body.password) }), sessionVersion: 0, createdAt: serverNow() });
    return save(`creó la cuenta de ${name}`, areaId || me.areaId);
  }
  const u = users.find((x) => x.id === body.id);
  if (!u || !visible(u)) return send(res, 404, { error: 'Usuario no encontrado.' });
  if (!sup && u.role === 'superadmin') return send(res, 403, { error: 'Solo el administrador general puede cambiar a otro administrador general.' });
  const lastSuper = u.role === 'superadmin' && supers.length === 1 && !u.disabled;
  if (req.method === 'PUT') {
    if (body.role) {
      const role = roleOk(body.role);
      if (!role) return send(res, 403, { error: 'Solo el administrador general puede nombrar administradores generales.' });
      if (role !== 'superadmin' && lastSuper) return send(res, 400, { error: 'Debe quedar al menos un administrador general.' });
      u.role = role;
    }
    if (body.name) u.name = clean(body.name, 60);
    if (body.areaId !== undefined) {
      // El administrador de un área solo puede traer cuentas sin área a la suya o sacarlas de ella
      const target = sup ? (areaById(root, body.areaId) ? body.areaId : '') : (body.areaId === me.areaId ? me.areaId : '');
      if (u.areaId !== target) {
        if (u.id === me.id && !sup) return send(res, 400, { error: 'No puedes sacarte de tu propia área.' });
        if (u.role === 'superadmin' && !target) return send(res, 400, { error: 'Un administrador general siempre tiene un área abierta.' });
        u.areaId = target;
        u.memberId = '';
        u.areaChosenAt ||= serverNow(); // ya lo decidió un administrador: no vuelve a elegir sola
        u.sessionVersion = (u.sessionVersion || 0) + 1; // cierra su sesión para que entre ya en su nueva área
      }
    }
    if (body.memberId !== undefined) u.memberId = await memberOk(u.areaId, body.memberId);
    if (body.disabled !== undefined) {
      if (u.id === me.id) return send(res, 400, { error: 'No puedes desactivar tu propia cuenta.' });
      if (body.disabled && lastSuper) return send(res, 400, { error: 'Debe quedar al menos un administrador general.' });
      u.disabled = Boolean(body.disabled);
      u.sessionVersion = (u.sessionVersion || 0) + 1; // cierra su sesión
    }
    if (body.password) {
      const problem = passwordProblem(body.password);
      if (problem) return send(res, 400, { error: problem });
      u.passwordHash = hashPassword(body.password);
      u.sessionVersion = (u.sessionVersion || 0) + 1;
    }
    const areaName = areaById(root, u.areaId)?.name;
    return save(body.password ? `restableció la contraseña de ${u.name}`
      : body.disabled !== undefined ? `${u.disabled ? 'desactivó' : 'reactivó'} la cuenta de ${u.name}`
      : body.areaId !== undefined ? (areaName ? `asignó a ${u.name} al área ${areaName}` : `sacó a ${u.name} del área`)
      : `actualizó la cuenta de ${u.name}`);
  }
  if (req.method === 'DELETE') {
    if (u.id === me.id) return send(res, 400, { error: 'No puedes borrar tu propia cuenta.' });
    if (lastSuper) return send(res, 400, { error: 'Debe quedar al menos un administrador general.' });
    root.users = users.filter((x) => x !== u);
    return save(`eliminó la cuenta de ${u.name}`);
  }
  return send(res, 405, { error: 'Método no permitido' });
}

// La primera vez que alguien entra sin área (p. ej. con su cuenta de Google) elige la suya:
// entra directo a ese portal y queda agregado al Equipo del área (o ligado a la persona con su
// mismo nombre que ya estuviera en el Equipo). Solo se elige una vez: si un administrador la saca
// de su área, ya no puede volver a elegir por su cuenta.
const canChooseArea = (me, root) => !areaById(root, me.areaId) && !me.areaChosenAt;
async function chooseArea(res, me, root, body) {
  if (areaById(root, me.areaId)) return send(res, 400, { error: 'Ya tienes un área asignada.' });
  if (me.areaChosenAt) return send(res, 403, { error: 'Un administrador te sacó de tu área. Pídele que te asigne la correcta.' });
  const area = areaById(root, body.id);
  if (!area) return send(res, 404, { error: 'Elige tu área.' });
  const data = await loadArea(area.id);
  const taken = new Set(root.users.filter((u) => u.areaId === area.id && u.memberId).map((u) => u.memberId));
  const same = (x) => x.name.trim().toLowerCase() === me.name.trim().toLowerCase();
  let member = data.team.find((x) => same(x) && !taken.has(x.id));
  if (!member) {
    member = { id: uid('m'), name: me.name, role: clean(body.role, 40), allocation: 1 };
    data.team.push(member);
  } else if (body.role && !member.role) member.role = clean(body.role, 40);
  data.activity = appendActivity(data.activity, [{ id: uid('a'), at: serverNow(), author: me.name, projectId: null, projectName: null, text: `entró al área ${area.name} y se agregó al equipo` }]);
  await saveArea(area.id, data);
  me.areaId = area.id;
  me.memberId = member.id;
  me.areaChosenAt = serverNow();
  await saveRoot(root);
  return send(res, 200, { ok: true, area });
}

// Rutas /api/areas: el administrador general crea, renombra y borra áreas, se cambia de área
// y puede mover un proyecto del área abierta a otra. Los demás solo consultan la suya.
async function handleAreas(req, res, me, root) {
  if (req.method === 'GET') return send(res, 200, { areas: areasFor(root, me) });
  const body = await readBody(req);
  if (body.action === 'choose') return chooseArea(res, me, root, body);
  if (!isSuperAdmin(me)) return send(res, 403, { error: 'Solo el administrador general puede administrar áreas.' });
  const done = async (text, areaId = me.areaId, extra = {}) => {
    if (text) await logArea(root, areaId, text, me.name);
    await saveRoot(root);
    return send(res, 200, { ok: true, areas: areasFor(root, me), ...extra });
  };
  const area = areaById(root, body.id);
  switch (body.action) {
    case 'create': {
      const name = clean(body.name, 60);
      if (!name) return send(res, 400, { error: 'Escribe el nombre del área.' });
      if (root.areas.some((a) => a.name.toLowerCase() === name.toLowerCase())) return send(res, 409, { error: 'Ya existe un área con ese nombre.' });
      // Arranca con el calendario y las plantillas del área abierta; equipo y proyectos vacíos
      const from = areaById(root, me.areaId) ? await loadArea(me.areaId) : null;
      const created = await createArea(root, name, { from });
      return done(`creó el área ${name}`, created.id, { area: created });
    }
    case 'rename': {
      const name = clean(body.name, 60);
      if (!area || !name) return send(res, 400, { error: 'Elige el área y escribe el nombre.' });
      if (root.areas.some((a) => a !== area && a.name.toLowerCase() === name.toLowerCase())) return send(res, 409, { error: 'Ya existe un área con ese nombre.' });
      const old = area.name;
      area.name = name;
      return done(`renombró el área ${old} a ${name}`, area.id);
    }
    case 'switch': {
      if (!area) return send(res, 404, { error: 'Área no encontrada.' });
      // La persona del Equipo ligada se recuerda por área
      me.areaMembers = { ...(me.areaMembers || {}), [me.areaId]: me.memberId || '' };
      me.areaId = area.id;
      me.memberId = me.areaMembers[area.id] || '';
      return done(null);
    }
    case 'delete': {
      if (!area) return send(res, 404, { error: 'Área no encontrada.' });
      if (root.areas.length === 1) return send(res, 400, { error: 'Debe quedar al menos un área.' });
      const people = root.users.filter((u) => u.areaId === area.id);
      if (people.length) return send(res, 400, { error: `El área todavía tiene ${people.length} usuario(s) (${people.map((u) => u.name).join(', ')}). Asígnalos a otra área primero.` });
      const data = await loadArea(area.id);
      if (data.projects.length) return send(res, 400, { error: `El área todavía tiene ${data.projects.length} proyecto(s). Muévelos o elimínalos primero.` });
      root.areas = root.areas.filter((a) => a !== area);
      for (const u of root.users) if (u.areaMembers) delete u.areaMembers[area.id];
      await saveRoot(root);
      await deleteArea(area.id);
      return done(`eliminó el área ${area.name}`);
    }
    case 'move-project': {
      // Mueve un proyecto del área abierta a otra, con sus tareas, su actividad y las personas
      // del Equipo que tiene asignadas (se copian al equipo del área destino si no están)
      const to = areaById(root, body.toAreaId);
      if (!to || to.id === me.areaId) return send(res, 400, { error: 'Elige un área destino distinta.' });
      const src = await loadArea(me.areaId);
      const p = src.projects.find((x) => x.id === body.projectId);
      if (!p) return send(res, 404, { error: 'Proyecto no encontrado en el área abierta.' });
      const dst = await loadArea(to.id);
      const used = new Set([...(p.members || []), ...p.tasks.map((t) => t.assignee).filter(Boolean)]);
      for (const m of src.team) if (used.has(m.id) && !dst.team.some((x) => x.id === m.id)) dst.team.push(structuredClone(m));
      dst.projects.push(p);
      dst.activity = [...(dst.activity || []), ...(src.activity || []).filter((e) => e.projectId === p.id)];
      dst.activity = appendActivity(dst.activity, [{ id: uid('a'), at: serverNow(), author: me.name, projectId: p.id, projectName: p.name, text: `trajo el proyecto desde el área ${areaById(root, me.areaId)?.name}` }]);
      await saveArea(to.id, dst); // primero el destino: si algo falla, el proyecto no se pierde
      src.projects = src.projects.filter((x) => x !== p);
      src.activity = appendActivity((src.activity || []).filter((e) => e.projectId !== p.id), [{ id: uid('a'), at: serverNow(), author: me.name, projectId: null, projectName: null, text: `movió el proyecto ${p.name} al área ${to.name}` }]);
      await saveArea(me.areaId, src);
      return send(res, 200, { ok: true, areas: areasFor(root, me) });
    }
    default:
      return send(res, 400, { error: 'Acción desconocida' });
  }
}

export async function handler(req, res) {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/api/auth') return await handleAuth(req, res, url);
    if (url.pathname === '/api/github-webhook' && req.method === 'POST') return await handleGithubWebhook(req, res);
    if (url.pathname === '/api/github-auth') return await handleGithubAuth(req, res, url);
    if (url.pathname.startsWith('/api/')) {
      const root = await loadRoot();
      const me = userFromRequest(req, root);
      if (!me) return send(res, 401, { error: 'Inicia sesión.', needsLogin: true, needsSetup: !root.users.length });

      if (url.pathname === '/api/users') return await handleUsers(req, res, me, root);
      if (url.pathname === '/api/areas') return await handleAreas(req, res, me, root);

      // Todo lo demás trabaja solo con los datos del área de la persona
      const area = areaById(root, me.areaId);
      if (!area) {
        const noArea = { error: 'Tu cuenta todavía no tiene un área asignada. Pide a un administrador que te asigne una.', noArea: true };
        if (url.pathname === '/api/state' && req.method === 'GET') {
          // Si aún no elige su área, se le muestran todas para que escoja la suya
          const choices = canChooseArea(me, root) ? root.areas.map((a) => ({ id: a.id, name: a.name })) : [];
          return send(res, 200, { ...noArea, me: publicUser(me), areas: areasFor(root, me), choices, storage: storageKind(), auth: { mode: googleEnabled() ? 'google' : 'password', domain: allowedDomain() } });
        }
        return send(res, 403, noArea);
      }
      // Si la página se cargó con otra área (p. ej. el administrador general se cambió de área en
      // otra pestaña), no se aplican sus cambios: se pide recargar.
      const sentArea = req.headers['x-area-id'];
      if (sentArea && sentArea !== area.id && req.method !== 'GET') return send(res, 409, { error: `Cambiaste al área ${area.name} en otra pestaña. Recarga la página.`, areaChanged: true });
      const db = await loadDb(area.id, root);

      if (url.pathname === '/api/github') return await handleGithub(req, res, me, db);
      if (url.pathname === '/api/genesis') return await handleGenesis(req, res, me, db, area);
      const genesisOn = isGenesisArea(area);

      if (url.pathname === '/api/state' && req.method === 'GET') {
        // Portal de innovación: al abrir se traen los cambios de Genesis (como máximo cada 30 s)
        if (genesisOn && pullDue(db)) {
          const before = structuredClone(db);
          await syncArea(db, { before });
          db.activity = appendActivity(db.activity, diffActivity(before, db, 'Genesis', serverNow()));
          await saveDb(db);
        }
        return send(res, 200, {
          db: viewFor(db, me), me: { ...publicUser(me), githubConnected: Boolean(userToken(me)) },
          area, areas: areasFor(root, me),
          auth: { mode: googleEnabled() ? 'google' : 'password', domain: allowedDomain() },
          github: { oauth: githubOAuthReady(), orgToken: Boolean(process.env.GITHUB_TOKEN), webhook: webhookReady() },
          genesis: genesisOn ? { url: genesisAppUrl(), state: db.genesis || null } : null,
          now: serverNow(), serverTime: new Date().toISOString(), providers: providersInfo(), storage: storageKind(),
        });
      }
      if (url.pathname === '/api/state' && req.method === 'PUT') {
        const body = await readBody(req);
        if (!body.db || !Array.isArray(body.db.projects)) return send(res, 400, { error: 'Formato inválido' });
        // Se aplica solo lo que el rol permite; la actividad la escribe el servidor con el nombre de la sesión
        const after = mergeFromUser(db, body.db, me, typeof body.loadedAt === 'string' ? body.loadedAt : null);
        after.areaId = db.areaId; // siempre se guarda en el área de la sesión
        after.activity = appendActivity(db.activity, diffActivity(db, after, me.name, serverNow()));
        // Proyectos ligados a GitHub: se reflejan las tareas nuevas o cambiadas como issues
        if (githubConfigured()) await pushLinked(db, after);
        // Portal de innovación: se traen los cambios de Genesis (si toca) y se envía lo nuevo o cambiado
        let genesisPulled = false;
        if (genesisOn) {
          const due = pullDue(after);
          const mid = due ? structuredClone(after) : null;
          const out = await syncArea(after, { before: db, pull: due });
          if (due) after.activity = appendActivity(after.activity, diffActivity(mid, after, 'Genesis', serverNow()));
          genesisPulled = Boolean(out.pulled && (out.pulled.changed || out.pulled.imported || out.pulled.projects));
        }
        await saveDb(after);
        const githubState = Object.fromEntries((viewFor(after, me).projects || []).filter((p) => p.github)
          .map((p) => [p.id, { project: p.github, tasks: Object.fromEntries(p.tasks.filter((t) => t.github).map((t) => [t.id, t.github])) }]));
        const genesisState = genesisOn ? Object.fromEntries((viewFor(after, me).projects || []).filter((p) => p.genesis)
          .map((p) => [p.id, { project: p.genesis, tasks: Object.fromEntries(p.tasks.filter((t) => t.genesis).map((t) => [t.id, t.genesis])) }])) : null;
        return send(res, 200, {
          ok: true, activity: viewFor(after, me).activity, github: githubState,
          genesis: genesisState, genesisArea: genesisOn ? after.genesis || null : null, reload: genesisPulled,
          serverTime: new Date().toISOString(),
        });
      }
      if (url.pathname === '/api/chat' && req.method === 'POST') {
        const body = await readBody(req);
        if (!body.text && !body.attachments?.length) return send(res, 400, { error: 'Mensaje vacío' });
        try {
          const out = await chat({
            provider: body.provider, model: body.model, apiKey: body.apiKey || undefined,
            history: Array.isArray(body.history) ? body.history : [], text: body.text || 'Analiza los archivos adjuntos.',
            attachments: Array.isArray(body.attachments) ? body.attachments : [], projectId: body.projectId,
            user: me, areaId: area.id,
          });
          return send(res, 200, out);
        } catch (err) {
          if (err.code !== 'NO_KEY') console.error('[chat]', err.status || '', err.message);
          return send(res, err.code === 'NO_KEY' ? 400 : 502, { error: describeApiError(err, body.provider) });
        }
      }
      return send(res, 404, { error: 'Ruta no encontrada' });
    }
    if (req.method === 'GET') return serveStatic(req, res);
    send(res, 405, { error: 'Método no permitido' });
  } catch (err) {
    console.error(err);
    send(res, err.status || 500, { error: String(err.message || err) });
  }
}

// Los dos SDK exponen las mismas clases de error; se traducen a mensajes claros en español.
function describeApiError(err, provider) {
  const name = provider === 'openai' ? 'OpenAI' : 'Anthropic';
  for (const SDK of [Anthropic, OpenAI]) {
    if (err instanceof SDK.AuthenticationError) return `La API key de ${name} es inválida o fue revocada. Revísala en "Ajustes del agente" o en el .env del servidor.`;
    if (err instanceof SDK.PermissionDeniedError) return `La API key de ${name} no tiene permiso para este modelo. Prueba con otro modelo en "Ajustes del agente".`;
    if (err instanceof SDK.NotFoundError) return `El modelo no existe o tu cuenta de ${name} no tiene acceso a él. Cambia el modelo en "Ajustes del agente".`;
    if (err instanceof SDK.RateLimitError) {
      if (/quota|credit|billing/i.test(err.message)) return `La cuenta de ${name} no tiene saldo o alcanzó su límite de gasto. Agrega créditos en su consola de facturación.`;
      return `Límite de uso de ${name} alcanzado. Intenta de nuevo en un momento.`;
    }
    if (err instanceof SDK.BadRequestError) {
      if (/credit balance|billing/i.test(err.message)) return `La cuenta de ${name} no tiene saldo. Agrega créditos en su consola de facturación.`;
      if (/anthropic-workspace-id/i.test(err.message)) return 'Esta llave de Claude es de usuario (sk-ant-usr-) y no pertenece a un workspace. Pon el ID del workspace en ANTHROPIC_WORKSPACE_ID dentro del .env y reinicia, o crea una llave dentro de un workspace (empieza con sk-ant-api).';
      return `Solicitud rechazada por ${name}: ${err.message}`;
    }
    if (err instanceof SDK.APIConnectionError) return `No hay conexión con ${name}. Revisa tu red o proxy.`;
    if (err instanceof SDK.APIError) return `Error de ${name} (${err.status}): ${err.message}`;
  }
  return String(err?.message || err);
}

// Solo se levanta el servidor HTTP cuando se ejecuta directamente (no al importarlo desde /api)
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  http.createServer(handler).listen(PORT, () => {
    console.log(`Agente de Sprints listo en http://localhost:${PORT}`);
    const keys = serverKeys();
    console.log(`API keys del servidor: Claude ${keys.anthropic ? 'sí' : 'no'} · ChatGPT ${keys.openai ? 'sí' : 'no'} (cada usuario también puede usar su propia llave desde el navegador)`);
    console.log(`Datos: ${storageKind()} · acceso con cuentas de usuario`);
  });
}
