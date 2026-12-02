// Pruebas de la sincronización con GitHub usando un GitHub simulado (sin red)
import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultSettings } from '../lib/scheduler.js';

process.env.SESSION_SECRET = 'secreto-de-prueba';
const G = await import('../lib/github.js');
const A = await import('../lib/auth.js');

// GitHub falso en memoria: issues, labels, milestones y hooks
function fakeGitHub() {
  const state = { issues: [], labels: [], milestones: [], hooks: [], calls: [] };
  globalThis.fetch = async (url, opts = {}) => {
    const u = new URL(url);
    const method = opts.method || 'GET';
    const body = opts.body ? JSON.parse(opts.body) : null;
    state.calls.push(`${method} ${u.pathname}`);
    assert.match(opts.headers.Authorization, /^Bearer /);
    const ok = (data, status = 200) => ({ ok: true, status, json: async () => data });
    const p = u.pathname;
    let m;
    if (method === 'GET' && /\/labels$/.test(p)) return ok(state.labels);
    if (method === 'POST' && /\/labels$/.test(p)) { state.labels.push(body); return ok(body, 201); }
    if (method === 'GET' && /\/milestones$/.test(p)) return ok(state.milestones);
    if (method === 'POST' && /\/milestones$/.test(p)) { const ms = { ...body, number: state.milestones.length + 1 }; state.milestones.push(ms); return ok(ms, 201); }
    if (method === 'POST' && /\/issues$/.test(p)) {
      const issue = { ...body, number: state.issues.length + 1, state: 'open', html_url: `https://github.com/acme/app/issues/${state.issues.length + 1}` };
      state.issues.push(issue);
      return ok(issue, 201);
    }
    if ((m = p.match(/\/issues\/(\d+)$/)) && method === 'PATCH') {
      const issue = state.issues[Number(m[1]) - 1];
      Object.assign(issue, body);
      return ok(issue);
    }
    if (/\/issues\/\d+\/comments$/.test(p)) return ok({}, 201);
    if (method === 'GET' && /\/issues$/.test(p)) return ok(state.issues.map((i) => ({ ...i, labels: i.labels.map((name) => ({ name })) })));
    return { ok: false, status: 404, statusText: 'Not Found', json: async () => ({ message: `sin simular: ${method} ${p}` }) };
  };
  return state;
}

function sampleDb() {
  const user = { id: 'u1', name: 'Ana', role: 'admin', memberId: 'm1', github: { login: 'ana-gh', token: G.encryptToken('gho_prueba') } };
  return {
    settings: defaultSettings(),
    users: [user],
    team: [{ id: 'm1', name: 'Ana', role: 'Desarrollo', allocation: 1 }],
    projects: [{
      id: 'p', name: 'Portal', startDate: '2026-12-07', sprintWeeks: 2, members: [], status: 'activo',
      github: { repo: 'acme/app', connectedBy: 'u1', milestones: {} },
      tasks: [
        { id: 't1', title: 'Login', estimate: 8, role: 'Desarrollo', phase: 'Desarrollo', status: 'todo', deps: [], log: [] },
        { id: 't2', title: 'Pruebas', estimate: 4, role: 'QA', phase: 'QA', status: 'todo', deps: ['t1'], log: [] },
      ],
    }],
  };
}

test('tokens de GitHub: cifrados y nunca expuestos al navegador', () => {
  const enc = G.encryptToken('gho_secreto');
  assert.ok(!enc.includes('gho_secreto'));
  assert.equal(G.decryptToken(enc), 'gho_secreto');
  assert.equal(G.decryptToken(enc.slice(0, -4) + 'AAAA'), null); // alterado → inválido
  const pub = A.publicUser({ id: 'u', name: 'X', github: { login: 'x', token: enc } });
  assert.equal(pub.github.login, 'x');
  assert.equal(pub.github.token, undefined);
});

test('portal → GitHub: issues, milestones, etiquetas, asignación y dependencias', async () => {
  const gh = fakeGitHub();
  const db = sampleDb();
  const p = db.projects[0];
  const stats = await G.pushProject(db, p);
  assert.equal(stats.created, 2);
  assert.equal(gh.issues.length, 2);
  assert.deepEqual(gh.issues[0].assignees, ['ana-gh']); // usuario de GitHub de la cuenta ligada a la persona
  assert.ok(gh.issues[0].labels.includes('agente-sprints') && gh.issues[0].labels.includes('fase: Desarrollo'));
  assert.ok(gh.milestones.length >= 1 && gh.milestones[0].title.startsWith('Sprint'));
  assert.match(gh.issues[0].body, /<!-- agente-sprints:task:t1 -->/);
  assert.match(gh.issues[1].body, /Depende de:\*\* #1/); // segunda pasada: ya existe el #1
  assert.equal(p.tasks[0].github.issue, 1);

  // Sin cambios no se vuelve a llamar a GitHub
  const before = gh.calls.length;
  const again = await G.pushProject(db, p);
  assert.equal(again.created + again.updated, 0);
  assert.equal(gh.calls.length - before, 0);

  // Terminar la tarea en el portal cierra el issue; ponerla en progreso agrega la etiqueta
  p.tasks[0].status = 'done';
  p.tasks[1].status = 'doing';
  await G.pushProject(db, p);
  assert.equal(gh.issues[0].state, 'closed');
  assert.ok(gh.issues[1].labels.includes('en progreso'));

  // Borrar una tarea en el portal cierra su issue como "no planeado"
  const snapshot = structuredClone(db);
  p.tasks.splice(1, 1);
  await G.pushProject(db, p, { before: snapshot });
  assert.equal(gh.issues[1].state_reason, 'not_planned');
});

test('GitHub → portal: issues, PRs y commits mueven las tareas', () => {
  const db = sampleDb();
  const p = db.projects[0];
  p.tasks[0].github = { issue: 1 };
  p.tasks[1].github = { issue: 2 };
  const repository = { full_name: 'Acme/App' };

  // Commit con #1 → En progreso
  let r = G.applyWebhookEvent(db, 'push', { repository, commits: [{ message: 'Formulario de login #1' }], head_commit: { timestamp: '2026-12-08T16:00:00Z' } });
  assert.ok(r.changed);
  assert.equal(p.tasks[0].status, 'doing');

  // PR que menciona #1 → En revisión; al fusionarse con "Closes #1" → Hecho
  r = G.applyWebhookEvent(db, 'pull_request', { repository, action: 'opened', pull_request: { title: 'Login', body: 'Closes #1', draft: false, updated_at: '2026-12-09T16:00:00Z' } });
  assert.equal(p.tasks[0].status, 'review');
  r = G.applyWebhookEvent(db, 'pull_request', { repository, action: 'closed', pull_request: { title: 'Login', body: 'Closes #1', merged: true, merged_at: '2026-12-10T18:00:00Z' } });
  assert.equal(p.tasks[0].status, 'done');
  assert.equal(p.tasks[0].doneAt, '2026-12-10T12:00'); // hora de México

  // Etiqueta "en revisión" en el issue #2 y luego cerrarlo
  G.applyWebhookEvent(db, 'issues', { repository, issue: { number: 2, title: 'Pruebas', state: 'open', labels: [{ name: 'en revisión' }], updated_at: '2026-12-11T15:00:00Z' } });
  assert.equal(p.tasks[1].status, 'review');
  G.applyWebhookEvent(db, 'issues', { repository, issue: { number: 2, title: 'Pruebas e2e', state: 'closed', state_reason: 'completed', labels: [], closed_at: '2026-12-12T15:00:00Z' } });
  assert.equal(p.tasks[1].status, 'done');
  assert.equal(p.tasks[1].title, 'Pruebas e2e');

  // Un issue creado directamente en GitHub se vuelve tarea
  G.applyWebhookEvent(db, 'issues', { repository, issue: { number: 7, title: 'Bug en descarga', state: 'open', labels: [{ name: 'fase: QA' }], html_url: 'u', created_at: '2026-12-12T15:00:00Z', updated_at: '2026-12-12T15:00:00Z' } });
  const nueva = p.tasks.find((t) => t.github?.issue === 7);
  assert.equal(nueva.title, 'Bug en descarga');
  assert.equal(nueva.phase, 'QA');

  // Repo que no está ligado: se ignora
  assert.equal(G.applyWebhookEvent(db, 'push', { repository: { full_name: 'otro/repo' }, commits: [] }).project, null);
});

test('firma del webhook', () => {
  process.env.GITHUB_WEBHOOK_SECRET = 'whsec';
  const raw = Buffer.from('{"a":1}');
  const crypto = globalThis.process && require_crypto();
  const sig = 'sha256=' + crypto.createHmac('sha256', 'whsec').update(raw).digest('hex');
  assert.ok(G.verifySignature(raw, sig));
  assert.ok(!G.verifySignature(raw, 'sha256=' + '0'.repeat(64)));
  assert.ok(!G.verifySignature(Buffer.from('{"a":2}'), sig));
});
import cryptoMod from 'node:crypto';
function require_crypto() { return cryptoMod; }

test('un guardado viejo del navegador no pisa lo que llegó de GitHub', () => {
  const server = sampleDb();
  const p = server.projects[0];
  p.tasks[0].github = { issue: 1, hash: 'h' };
  const loadedAt = '2026-12-08T10:00:00.000Z';
  const stale = structuredClone(server); // lo que tenía el navegador
  // Después de que el navegador cargó: GitHub cerró el #1 y creó una tarea nueva
  p.tasks[0].status = 'done';
  p.tasks[0].github.changedAt = '2026-12-08T11:00:00.000Z';
  p.tasks.push({ id: 't9', title: 'Desde GitHub', status: 'todo', github: { issue: 9, importedAt: '2026-12-08T11:05:00.000Z' } });
  // El navegador guarda otra cosa con sus datos viejos
  stale.projects[0].tasks[1].estimate = 6;
  delete stale.projects[0].github;
  const merged = A.mergeFromUser(server, stale, server.users[0], loadedAt);
  const mp = merged.projects[0];
  assert.equal(mp.github.repo, 'acme/app');                    // la conexión la conserva el servidor
  assert.equal(mp.tasks.find((t) => t.id === 't1').status, 'done'); // el cierre en GitHub gana
  assert.equal(mp.tasks.find((t) => t.id === 't2').estimate, 6);    // el cambio del navegador se aplica
  assert.ok(mp.tasks.some((t) => t.id === 't9'));                   // la tarea creada en GitHub no se pierde
});
