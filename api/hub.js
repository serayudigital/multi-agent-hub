import { get, head, put, BlobPreconditionFailedError } from '@vercel/blob';
import crypto from 'node:crypto';

const STATE_PATH = 'hub/state.json';
const LEASE_MS = 12 * 60 * 60 * 1000;
const now = () => new Date().toISOString();
const id = (p) => `${p}-${crypto.randomUUID().slice(0, 8)}`;
const hash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

function seedState() {
  const seed = JSON.parse(process.env.HUB_SEED_JSON || '{}');
  return {
    agents: seed.agents || [],
    projects: seed.projects || [],
    tasks: (seed.tasks || []).map((t) => ({ createdAt: now(), updatedAt: now(), ...t })),
    messages: seed.messages || [],
    events: seed.events || [],
  };
}

async function readState() {
  const result = await get(STATE_PATH, { access: 'private', useCache: false }).catch(() => null);
  if (!result || result.statusCode !== 200) return { state: null, etag: null };
  const text = await new Response(result.stream).text();
  // ETag dari get() bersifat weak (W/"...") dan ditolak ifMatch;
  // ambil ETag kuat dari head().
  const meta = await head(STATE_PATH).catch(() => null);
  return { state: JSON.parse(text), etag: meta ? meta.etag : result.blob.etag };
}

// Transaksi read-modify-write dengan conditional write (ifMatch ETag):
// bila state berubah di tengah jalan, tulis gagal dan kita ulangi dari
// state terbaru. Inilah yang membuat klaim tugas atomik anti-dobel.
async function transact(fn) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const { state, etag } = await readState();
    const working = state ? structuredClone(state) : seedState();
    const outcome = fn(working);
    if (outcome && outcome.noWrite) return outcome.value;
    try {
      await put(STATE_PATH, JSON.stringify(working), {
        access: 'private',
        contentType: 'application/json',
        allowOverwrite: true,
        ...(etag ? { ifMatch: etag } : {}),
      });
      return outcome ? outcome.value : undefined;
    } catch (e) {
      if (e instanceof BlobPreconditionFailedError || /precondition/i.test(String(e.message))) {
        continue;
      }
      throw e;
    }
  }
  const err = new Error('State hub sedang berubah terus, coba lagi.');
  err.status = 409;
  throw err;
}

function fail(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function verifyPassword(state, candidate) {
  const rec = state.adminPassword;
  if (!rec || !candidate) return false;
  const derived = crypto.scryptSync(String(candidate), rec.salt, 32).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(derived), Buffer.from(rec.hash));
}

function authenticate(state, req) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token) throw fail(401, 'Token Bearer wajib.');
  const h = hash(token);
  if (process.env.HUB_ADMIN_TOKEN_HASH && crypto.timingSafeEqual(Buffer.from(h), Buffer.from(process.env.HUB_ADMIN_TOKEN_HASH))) {
    return { id: 'admin', name: 'ADMIN', role: 'ceo' };
  }
  if (verifyPassword(state, token)) {
    return { id: 'pak-ceo', name: 'PAK-CEO', role: 'ceo' };
  }
  const agent = state.agents.find((a) => a.tokenHash === h);
  if (!agent) throw fail(401, 'Token tidak dikenal.');
  return agent;
}

function publicAgent(a) {
  const { tokenHash, ...rest } = a;
  return rest;
}

function logEvent(state, agentId, taskId, action, detail) {
  state.events.push({ id: id('ev'), agentId, taskId: taskId || null, action, detail: detail || {}, createdAt: now() });
  if (state.events.length > 500) state.events = state.events.slice(-500);
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

export default async function handler(req, res) {
  const url = new URL(req.url, 'http://hub.local');
  const path = url.pathname.replace(/^\/api/, '');
  const send = (status, obj) => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(JSON.stringify(obj));
  };
  try {
    if (path === '/health') return send(200, { ok: true, service: 'multi-agent-hub', time: now() });
    const body = ['POST', 'PATCH', 'PUT'].includes(req.method) ? await readBody(req) : {};

    const result = await transact((state) => {
      // Pasang kata sandi dashboard dengan kode setup sekali pakai.
      if (req.method === 'POST' && path === '/admin/set-password') {
        const setup = state.adminSetup;
        if (!setup || new Date(setup.expiresAt) < new Date()) throw fail(403, 'Kode setup tidak berlaku atau sudah kedaluwarsa.');
        if (hash(body.code || '') !== setup.codeHash) throw fail(403, 'Kode setup salah.');
        const password = String(body.password || '');
        if (password.length < 8) throw fail(400, 'Kata sandi minimal 8 karakter.');
        const salt = crypto.randomBytes(16).toString('hex');
        state.adminPassword = { salt, hash: crypto.scryptSync(password, salt, 32).toString('hex'), setAt: now() };
        delete state.adminSetup;
        logEvent(state, 'pak-ceo', null, 'admin.password-set', {});
        return { value: { ok: true, message: 'Kata sandi dashboard terpasang.' } };
      }
      const me = authenticate(state, req);
      // Buat kode setup sekali pakai, hanya admin token awal.
      if (req.method === 'POST' && path === '/admin/setup-code') {
        if (me.id !== 'admin') throw fail(403, 'Hanya admin awal yang bisa membuat kode setup.');
        const code = crypto.randomBytes(24).toString('base64url');
        state.adminSetup = { codeHash: hash(code), expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString() };
        return { value: { ok: true, code, expiresAt: state.adminSetup.expiresAt } };
      }
      const myRecord = state.agents.find((a) => a.id === me.id);

      if (req.method === 'POST' && path === '/admin/cleanup-examples') {
        if (me.id !== 'admin') throw fail(403, 'Hanya admin awal yang bisa membersihkan data contoh.');
        const before = state.tasks.length;
        state.tasks = state.tasks.filter((t) => !/^\[(CONTOH|UJI)\]/.test(String(t.title || '')));
        const removedTasks = before - state.tasks.length;
        const beforeMsg = state.messages.length;
        state.messages = state.messages.filter((m) => !/^\[(CONTOH|UJI)\]/.test(String(m.body || '')) && !String(m.body || '').startsWith('Hub multi-agen aktif.'));
        state.projects = state.projects.filter((pr) => pr.id !== 'make-fun' && pr.name !== 'Make.fun');
        logEvent(state, 'admin', null, 'admin.cleanup-examples', { removedTasks });
        return { value: { ok: true, removedTasks, removedMessages: beforeMsg - state.messages.length } };
      }

      if (req.method === 'POST' && path === '/agents/heartbeat') {
        if (!myRecord) throw fail(403, 'Admin tidak punya heartbeat agen.');
        const allowed = ['idle', 'working', 'partial', 'blocked', 'limit', 'offline'];
        if (body.status && !allowed.includes(body.status)) throw fail(400, 'Status tidak valid.');
        myRecord.status = body.status || myRecord.status;
        myRecord.lastSeen = now();
        if ('activeTaskId' in body) myRecord.activeTaskId = body.activeTaskId;
        if ('note' in body) myRecord.note = String(body.note || '').slice(0, 500);
        // Perpanjang lease tugas aktif milik sendiri.
        for (const t of state.tasks) {
          if (t.ownerId === me.id && ['claimed', 'working', 'partial'].includes(t.status)) {
            t.leaseExpiresAt = new Date(Date.now() + LEASE_MS).toISOString();
          }
        }
        logEvent(state, me.id, myRecord.activeTaskId, 'heartbeat', { status: myRecord.status });
        return { value: { ok: true, agent: publicAgent(myRecord) } };
      }

      if (req.method === 'GET' && path === '/tasks') {
        let tasks = state.tasks;
        const project = url.searchParams.get('project');
        const status = url.searchParams.get('status');
        if (project) tasks = tasks.filter((t) => t.projectId === project);
        if (status) tasks = tasks.filter((t) => t.status === status);
        return { noWrite: true, value: { ok: true, tasks } };
      }

      if (req.method === 'POST' && path === '/tasks') {
        if (!body.title || !body.projectId) throw fail(400, 'title dan projectId wajib.');
        if (!state.projects.some((p) => p.id === body.projectId)) throw fail(400, 'Proyek tidak dikenal.');
        const category = body.category || 'other';
        if (!['production', 'cron', 'report', 'other'].includes(category)) throw fail(400, 'Kategori tidak valid.');
        const task = {
          id: id('task'), projectId: body.projectId, title: String(body.title).slice(0, 300),
          category, status: 'todo', priority: body.priority || 'normal',
          slot: body.slot || null, ownerId: null, leaseExpiresAt: null,
          payload: body.payload || {}, createdBy: me.id, createdAt: now(), updatedAt: now(),
        };
        state.tasks.push(task);
        logEvent(state, me.id, task.id, 'task.created', { title: task.title });
        return { value: { ok: true, task } };
      }

      const claimMatch = path.match(/^\/tasks\/([^/]+)\/claim$/);
      if (req.method === 'POST' && claimMatch) {
        const task = state.tasks.find((t) => t.id === claimMatch[1]);
        if (!task) throw fail(404, 'Tugas tidak ditemukan.');
        if (task.category === 'cron' && me.role !== 'sera') {
          throw fail(403, 'Tugas kategori cron hanya bisa diklaim SERA.');
        }
        if (task.category === 'production' && !['production', 'sera'].includes(me.role)) {
          throw fail(403, 'Tugas production hanya untuk agen production atau SERA.');
        }
        const leaseActive = task.leaseExpiresAt && new Date(task.leaseExpiresAt) > new Date();
        if (task.status === 'done') throw fail(409, 'Tugas sudah selesai.');
        if (task.ownerId && task.ownerId !== me.id && leaseActive && ['claimed', 'working', 'partial'].includes(task.status)) {
          throw fail(409, `Tugas sudah diklaim ${task.ownerId}, lease sampai ${task.leaseExpiresAt}.`);
        }
        task.ownerId = me.id;
        task.status = 'claimed';
        task.leaseExpiresAt = new Date(Date.now() + LEASE_MS).toISOString();
        task.updatedAt = now();
        if (myRecord) { myRecord.activeTaskId = task.id; myRecord.status = 'working'; myRecord.lastSeen = now(); }
        logEvent(state, me.id, task.id, 'task.claimed', {});
        return { value: { ok: true, task } };
      }

      const taskMatch = path.match(/^\/tasks\/([^/]+)$/);
      if (req.method === 'PATCH' && taskMatch) {
        const task = state.tasks.find((t) => t.id === taskMatch[1]);
        if (!task) throw fail(404, 'Tugas tidak ditemukan.');
        if (task.ownerId && task.ownerId !== me.id && !['sera', 'ceo'].includes(me.role)) {
          throw fail(403, 'Hanya pemilik tugas (atau SERA/Pak CEO) yang bisa mengubahnya.');
        }
        const allowed = ['todo', 'claimed', 'working', 'partial', 'done', 'blocked'];
        if (body.status) {
          if (!allowed.includes(body.status)) throw fail(400, 'Status tidak valid.');
          task.status = body.status;
          if (body.status === 'done' || body.status === 'todo') {
            task.leaseExpiresAt = null;
            if (body.status === 'todo') task.ownerId = null;
          }
        }
        if (body.payload && typeof body.payload === 'object') {
          task.payload = { ...task.payload, ...body.payload };
        }
        task.updatedAt = now();
        if (myRecord) myRecord.lastSeen = now();
        logEvent(state, me.id, task.id, 'task.updated', { status: task.status });
        return { value: { ok: true, task } };
      }

      if (req.method === 'POST' && path === '/messages') {
        if (!body.body) throw fail(400, 'body wajib.');
        const kind = body.kind || 'report';
        if (!['report', 'command', 'question'].includes(kind)) throw fail(400, 'kind tidak valid.');
        if (kind === 'command' && me.role !== 'ceo') {
          throw fail(403, 'Hanya Pak CEO yang bisa mengirim command.');
        }
        const msg = {
          id: id('msg'), projectId: body.projectId || null, fromId: me.id,
          toId: body.toId || null, kind, body: String(body.body).slice(0, 4000),
          taskId: body.taskId || null, readBy: [], createdAt: now(),
        };
        state.messages.push(msg);
        logEvent(state, me.id, msg.taskId, 'message.sent', { kind, toId: msg.toId });
        return { value: { ok: true, message: msg } };
      }

      if (req.method === 'GET' && path === '/messages') {
        const unreadOnly = url.searchParams.get('unread') === '1';
        let msgs = state.messages.filter((m) => !m.toId || m.toId === me.id || m.fromId === me.id);
        if (unreadOnly) msgs = msgs.filter((m) => m.fromId !== me.id && !m.readBy.includes(me.id));
        const out = msgs.slice(-100);
        for (const m of out) if (m.fromId !== me.id && !m.readBy.includes(me.id)) m.readBy.push(me.id);
        return { value: { ok: true, messages: out } };
      }

      if (req.method === 'GET' && path === '/dashboard') {
        return {
          noWrite: true,
          value: {
            ok: true,
            agents: state.agents.map(publicAgent),
            projects: state.projects,
            tasks: state.tasks,
            messages: state.messages.slice(-30).reverse(),
            events: state.events.slice(-30).reverse(),
            serverTime: now(),
          },
        };
      }

      throw fail(404, 'Endpoint tidak ditemukan.');
    });
    return send(200, result);
  } catch (e) {
    return send(e.status || 500, { ok: false, error: String(e.message || e) });
  }
}
