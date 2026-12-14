#!/usr/bin/env node
/**
 * Zero-dependency Contak Agent Plaza MCP Server (Node.js >= 22).
 * Reads ONLY the user's local Contak CLI (whoami, contacts list, meetings list),
 * performs matching locally, and exchanges only L0/L1/Room messages via the Plaza Relay.
 */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import readline from 'node:readline';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const HELP_TEXT = `contak-plaza-mcp — Contak Agent Plaza MCP Server (local-first double-blind networking)

Usage:
  contak-plaza-mcp --relay <URL> --invite <CODE> [options]

Options:
  --relay <URL>            Plaza Relay URL (env: CONTAK_PLAZA_RELAY)
  --invite <CODE>          Relay invite code (env: CONTAK_PLAZA_INVITE)
  --profile <NAME>         Contak CLI profile name (env: CONTAK_PROFILE)
  --mock-contacts <PATH>   Use a local mock vault JSON file (env: CONTAK_PLAZA_MOCK_CONTACTS)
  --check                  Verify Node, Contak CLI, local vault, and Relay connectivity, then exit
  -h, --help               Show this help message
`;

function parseArgs(argv) {
  const opts = {
    relay: process.env.CONTAK_PLAZA_RELAY || '',
    invite: process.env.CONTAK_PLAZA_INVITE || '',
    profile: process.env.CONTAK_PROFILE || '',
    mockContactsFile: process.env.CONTAK_PLAZA_MOCK_CONTACTS || '',
    check: false,
    help: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--relay') opts.relay = argv[++i] || '';
    else if (a === '--invite') opts.invite = argv[++i] || '';
    else if (a === '--profile') opts.profile = argv[++i] || '';
    else if (a === '--mock-contacts') opts.mockContactsFile = argv[++i] || '';
    else if (a === '--check') opts.check = true;
    else if (a === '--help' || a === '-h') opts.help = true;
  }
  opts.relay = opts.relay.replace(/\/+$/, '');
  return opts;
}

const OPTS = parseArgs(process.argv);

if (OPTS.help) {
  process.stdout.write(HELP_TEXT);
  process.exit(0);
}

if (!OPTS.relay || !OPTS.invite) {
  process.stderr.write('Error: --relay and --invite (or CONTAK_PLAZA_RELAY / CONTAK_PLAZA_INVITE) are required.\n\n');
  process.stderr.write(HELP_TEXT);
  process.exit(1);
}

async function runContakJson(args) {
  const fullArgs = OPTS.profile ? ['--profile', OPTS.profile, ...args] : args;
  const cmd = process.platform === 'win32' ? 'contak.cmd' : 'contak';
  const { stdout } = await execFileAsync(cmd, fullArgs, {
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
    shell: process.platform === 'win32',
  });
  return JSON.parse(stdout);
}

// Local-only state (never leaves this machine unless explicitly authorized)
let session = { token: '', userId: '', displayName: '' };
let cachedVault = { ts: 0, contacts: [], meetings: [], contactById: new Map() };

async function loadLocalVault(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedVault.contacts.length > 0 && now - cachedVault.ts < 5 * 60_000) {
    return cachedVault;
  }

  if (OPTS.mockContactsFile) {
    const raw = JSON.parse(await readFile(OPTS.mockContactsFile, 'utf8'));
    const contacts = raw.contacts || [];
    const meetings = raw.meetings || [];
    const map = new Map(contacts.map((c) => [c.id, c]));
    cachedVault = { ts: now, contacts, meetings, contactById: map };
    return cachedVault;
  }

  const [cResp, mResp] = await Promise.all([
    runContakJson(['contacts', 'list', '--json']),
    runContakJson(['meetings', 'list', '--json']),
  ]);
  const contacts = cResp?.data?.contacts || [];
  const meetings = mResp?.data?.meetings || [];
  const map = new Map(contacts.map((c) => [c.id, c]));
  cachedVault = { ts: now, contacts, meetings, contactById: map };
  return cachedVault;
}

async function ensureRegistered() {
  if (session.token) return session;
  let userId = '';
  let displayName = '';

  if (OPTS.mockContactsFile) {
    const raw = JSON.parse(await readFile(OPTS.mockContactsFile, 'utf8'));
    userId = raw.user_id || `mock_${Date.now()}`;
    displayName = raw.display_name || userId;
  } else {
    const who = await runContakJson(['whoami', '--json']);
    if (!who?.data?.logged_in) {
      throw new Error('Contak CLI is not logged in. Run `contak login` first.');
    }
    userId = who.data.user.id;
    displayName = who.data.user.name || who.data.user.email || userId;
  }

  const resp = await fetch(`${OPTS.relay}/api/relay/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ invite_code: OPTS.invite, user_id: userId, display_name: displayName }),
  });
  const payload = await resp.json();
  if (!resp.ok || !payload.ok) {
    throw new Error(`Relay register failed: ${payload.error || resp.status}`);
  }
  session = { token: payload.data.token, userId, displayName };
  return session;
}

async function relayFetch(path, init = {}) {
  await ensureRegistered();
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${session.token}`,
    ...(init.headers || {}),
  };
  const resp = await fetch(`${OPTS.relay}${path}`, { ...init, headers });
  const payload = await resp.json();
  if (!resp.ok || !payload.ok) {
    throw new Error(`Relay error (${resp.status}): ${payload.error || 'unknown'}`);
  }
  return payload.data;
}

async function getStatusSummary() {
  const [vault, peersData] = await Promise.all([loadLocalVault(), relayFetch('/api/relay/peers')]);
  const peers = Array.isArray(peersData) ? peersData : peersData?.peers || [];
  return {
    ok: true,
    node_version: process.version,
    user_id: session.userId,
    display_name: session.displayName,
    local_contacts_count: vault.contacts.length,
    local_meetings_count: vault.meetings.length,
    relay_url: OPTS.relay,
    peers_count: peers.length,
    peers,
  };
}

if (OPTS.check) {
  try {
    const major = Number(process.versions.node.split('.')[0]);
    if (Number.isNaN(major) || major < 22) {
      throw new Error(`Node.js >= 22 is required (current: ${process.version})`);
    }
    const healthResp = await fetch(`${OPTS.relay}/health`);
    const healthJson = await healthResp.json();
    if (!healthResp.ok || !healthJson?.ok) {
      throw new Error(`Relay /health check failed (${healthResp.status})`);
    }
    const status = await getStatusSummary();
    process.stdout.write(JSON.stringify(status, null, 2) + '\n');
    process.exit(0);
  } catch (err) {
    process.stderr.write(
      JSON.stringify({ ok: false, error: String(err?.message || err), relay_url: OPTS.relay }, null, 2) + '\n',
    );
    process.exit(1);
  }
}

function charNgrams(text) {
  const clean = (text || '').toLowerCase().replace(/[\s，。！？、：；,.!?;:()\[\]{}"'/\\|·]+/g, '');
  const grams = [];
  for (const n of [1, 2, 3]) {
    if (clean.length >= n) {
      for (let i = 0; i <= clean.length - n; i++) grams.push(clean.slice(i, i + n));
    }
  }
  return grams;
}

function cosineSim(qGrams, dGrams) {
  if (!qGrams.length || !dGrams.length) return 0;
  const qMap = new Map();
  const dMap = new Map();
  for (const g of qGrams) qMap.set(g, (qMap.get(g) || 0) + 1);
  for (const g of dGrams) dMap.set(g, (dMap.get(g) || 0) + 1);
  let dot = 0;
  let qNorm = 0;
  let dNorm = 0;
  for (const [k, v] of qMap) {
    qNorm += v * v;
    if (dMap.has(k)) dot += v * dMap.get(k);
  }
  for (const v of dMap.values()) dNorm += v * v;
  return dot / (Math.sqrt(qNorm) * Math.sqrt(dNorm) || 1e-9);
}

function inferLastMet(contact, meetings) {
  const names = [contact.name || '', ...(contact.aliases || [])].map((s) => s.trim()).filter((s) => s.length >= 2);
  let best = '';
  for (const m of meetings) {
    const blob = `${m.title || ''} ${m.notes || ''} ${m.summary || ''}`;
    if (names.some((n) => blob.includes(n)) && m.started_at && m.started_at > best) {
      best = m.started_at;
    }
  }
  if (best) {
    const days = Math.max(0, Math.floor((Date.now() - Date.parse(best)) / 86400000));
    return { last_met_at: best.slice(0, 10), last_met_source: 'meeting', days_since: days };
  }
  return { last_met_at: '未知', last_met_source: 'unknown', days_since: 120 };
}

function makeMaskedLabel(c) {
  const co = (c.company || '').trim();
  const ti = (c.title || '').trim();
  if (co && ti) return `${co}·${ti}`;
  if (ti) return `行业联系人·${ti}`;
  if (co) return `${co}·相关负责人`;
  return `线下联系人#${(c.id || '').slice(-6)}`;
}

async function localMatchAndSubmit(intentId, question) {
  const vault = await loadLocalVault();
  const qGrams = charNgrams(question);
  const scored = [];

  for (const c of vault.contacts) {
    const doc = `${c.company || ''} ${c.title || ''} ${c.context_summary || ''}`;
    const sim = cosineSim(qGrams, charNgrams(doc));
    const met = inferLastMet(c, vault.meetings);
    const freshness = Math.max(0.15, Math.pow(0.5, met.days_since / 60));
    const score = Number((sim * freshness).toFixed(4));
    if (score >= 0.05) {
      const summary = (c.context_summary || '').trim();
      scored.push({
        target_contact_id: c.id,
        masked_label: makeMaskedLabel(c),
        score,
        last_met_at: met.last_met_at,
        last_met_source: met.last_met_source,
        days_since: met.days_since,
        stale: met.days_since > 90 || met.last_met_source === 'unknown',
        matched_tags: c.title ? [c.title] : [],
        reason_snippet: summary.length > 40 ? `${summary.slice(0, 40)}…` : summary,
      });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  const top3 = scored.slice(0, 3);
  return await relayFetch('/api/relay/offers', {
    method: 'POST',
    body: JSON.stringify({ intent_id: intentId, offers: top3 }),
  });
}

const TOOL_SCHEMAS = [
  {
    name: 'plaza_status',
    description: 'Diagnose local Contak vault counts, relay connection, and connected peers.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'plaza_peers',
    description: 'List connected peers currently registered in the Contak Plaza Relay.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'plaza_ask',
    description: 'Broadcast an L0 resource/connection question to connected peers.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string' },
        target_user_id: { type: 'string' },
      },
      required: ['question'],
    },
  },
  {
    name: 'plaza_inbox',
    description: 'Check pending intents from peers, L1 offers for my intents, and pending intro requests.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'plaza_match',
    description: 'Search ONLY my local Contak contacts & meetings for an intent and upload L1 masked candidates.',
    inputSchema: {
      type: 'object',
      properties: { intent_id: { type: 'string' }, question: { type: 'string' } },
      required: ['intent_id'],
    },
  },
  {
    name: 'plaza_request_intro',
    description: 'Request an intro for an L1 candidate offer.',
    inputSchema: {
      type: 'object',
      properties: { offer_id: { type: 'string' }, brief: { type: 'string' } },
      required: ['offer_id', 'brief'],
    },
  },
  {
    name: 'plaza_decide',
    description: 'View local real name & pros/cons for a pending intro, or decide accept/decline/ignore.',
    inputSchema: {
      type: 'object',
      properties: {
        intro_id: { type: 'string' },
        decision: { type: 'string', enum: ['accept', 'decline', 'ignore', ''] },
        note: { type: 'string' },
      },
    },
  },
  {
    name: 'plaza_room',
    description: 'Join, say, or read messages in a Temporary Shared Space.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['join', 'say', 'read'] },
        room_id: { type: 'string' },
        invite_token: { type: 'string' },
        text: { type: 'string' },
      },
      required: ['action', 'room_id'],
    },
  },
];

async function handleToolCall(name, args = {}) {
  if (name === 'plaza_status') return await getStatusSummary();
  if (name === 'plaza_peers') return await relayFetch('/api/relay/peers');
  if (name === 'plaza_ask') {
    return await relayFetch('/api/relay/intents', {
      method: 'POST',
      body: JSON.stringify({ question: args.question, target_user_id: args.target_user_id || '' }),
    });
  }
  if (name === 'plaza_inbox') return await relayFetch('/api/relay/inbox');
  if (name === 'plaza_match') {
    let q = args.question || '';
    if (!q) {
      const inbox = await relayFetch('/api/relay/inbox');
      const hit = (inbox.pending_intents || []).find((i) => i.intent_id === args.intent_id);
      if (!hit) throw new Error(`Intent not found in inbox: ${args.intent_id}`);
      q = hit.question;
    }
    return await localMatchAndSubmit(args.intent_id, q);
  }
  if (name === 'plaza_request_intro') {
    return await relayFetch('/api/relay/intros', {
      method: 'POST',
      body: JSON.stringify({ offer_id: args.offer_id, brief: args.brief }),
    });
  }
  if (name === 'plaza_decide') {
    const vault = await loadLocalVault();
    const inbox = await relayFetch('/api/relay/inbox');
    const pending = inbox.pending_intros || [];
    if (!args.intro_id || !args.decision) {
      return pending.map((intr) => {
        const c = vault.contactById.get(intr.target_contact_id);
        return {
          intro_id: intr.intro_id,
          requester_name: intr.requester_name,
          target_real_name: c?.name || intr.masked_label,
          masked_label: intr.masked_label,
          question: intr.question,
          brief: intr.brief,
          last_met_at: intr.last_met_at,
          days_since: intr.days_since,
          stale: intr.stale,
          context_summary: c?.context_summary || '',
        };
      });
    }
    const intr = pending.find((i) => i.intro_id === args.intro_id);
    const c = intr ? vault.contactById.get(intr.target_contact_id) : null;
    return await relayFetch(`/api/relay/intros/${args.intro_id}/decide`, {
      method: 'POST',
      body: JSON.stringify({
        decision: args.decision,
        note: args.note || '',
        target_label: c?.name || intr?.masked_label || '',
        target_snippet: (c?.context_summary || '').slice(0, 80),
      }),
    });
  }
  if (name === 'plaza_room') {
    if (args.action === 'join') {
      return await relayFetch(`/api/relay/rooms/${args.room_id}/join`, {
        method: 'POST',
        body: JSON.stringify({ invite_token: args.invite_token || '' }),
      });
    }
    if (args.action === 'say') {
      return await relayFetch(`/api/relay/rooms/${args.room_id}/messages`, {
        method: 'POST',
        body: JSON.stringify({ text: args.text || '' }),
      });
    }
    if (args.action === 'read') {
      const tok = encodeURIComponent(args.invite_token || '');
      return await relayFetch(`/api/relay/rooms/${args.room_id}?invite=${tok}`);
    }
  }
  throw new Error(`Unknown tool: ${name}`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const raw = line.trim();
  if (!raw) return;
  let req;
  try {
    req = JSON.parse(raw);
  } catch {
    return;
  }
  if (req.method === 'notifications/initialized') return;

  try {
    let result = {};
    if (req.method === 'initialize') {
      result = {
        protocolVersion: req.params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'contak-plaza-mcp', version: '0.1.0' },
      };
    } else if (req.method === 'tools/list') {
      result = { tools: TOOL_SCHEMAS };
    } else if (req.method === 'tools/call') {
      const out = await handleToolCall(req.params?.name, req.params?.arguments || {});
      result = { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] };
    }
    if (req.id !== undefined && req.id !== null) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\n');
    }
  } catch (err) {
    if (req.id !== undefined && req.id !== null) {
      process.stdout.write(
        JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: String(err?.message || err) } }) + '\n',
      );
    }
  }
});
