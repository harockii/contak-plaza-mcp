import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const BIN = join(ROOT, 'bin', 'contak-plaza-mcp.mjs');
const RELAY_SCRIPT = join(ROOT, 'relay', 'plaza_relay.py');

function createJsonRpcClient(cmdArgs, env = {}) {
  const proc = spawn(process.execPath, [BIN, ...cmdArgs], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  });
  const rl = readline.createInterface({ input: proc.stdout });
  let nextId = 1;
  const pending = new Map();
  let stderr = '';
  proc.stderr.on('data', (d) => {
    stderr += d.toString();
  });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve: res, reject: rej } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) rej(new Error(msg.error.message));
      else res(msg.result);
    }
  });
  function rpc(method, params = {}) {
    const id = nextId++;
    return new Promise((res, rej) => {
      pending.set(id, { resolve: res, reject: rej });
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  async function callTool(name, args = {}) {
    const r = await rpc('tools/call', { name, arguments: args });
    return JSON.parse(r.content[0].text);
  }
  async function close() {
    rl.close();
    proc.kill();
  }
  return { rpc, callTool, close, getStderr: () => stderr };
}

async function startRelay(port, statePath, inviteCode) {
  const pyCmd = process.platform === 'win32' ? 'py' : 'python3';
  const pyArgs = process.platform === 'win32' ? ['-3', '-X', 'utf8', RELAY_SCRIPT] : [RELAY_SCRIPT];
  const proc = spawn(pyCmd, pyArgs, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      PLAZA_RELAY_PORT: String(port),
      PLAZA_RELAY_STATE: statePath,
      PLAZA_INVITE_CODE: inviteCode,
    },
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${baseUrl}/health`);
      if (r.ok) return { proc, baseUrl };
    } catch {
      // wait
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  proc.kill();
  throw new Error('Relay failed to start');
}

test('contak-plaza-mcp --check and full 2-peer MCP round-trip', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'contak-plaza-test-'));
  const port = 48000 + Math.floor(Math.random() * 1000);
  const invite = 'TEST-INVITE-999';
  const statePath = join(dir, 'relay_state.json');

  const requesterVault = join(dir, 'vault_a.json');
  const providerVault = join(dir, 'vault_b.json');
  writeFileSync(
    requesterVault,
    JSON.stringify({
      user_id: 'user_alice',
      display_name: 'Alice',
      contacts: [],
      meetings: [],
    }),
  );
  writeFileSync(
    providerVault,
    JSON.stringify({
      user_id: 'user_bob',
      display_name: 'Bob',
      contacts: [
        {
          id: 'c_101',
          name: '张工',
          company: '星辰硬件',
          title: '供应链负责人',
          context_summary: '专注智能硬件小批量试产与深圳供应链对接，上周刚沟通过。',
        },
      ],
      meetings: [
        {
          id: 'm_1',
          title: '与张工聊硬件试产',
          started_at: new Date(Date.now() - 5 * 86400000).toISOString(),
          notes: '张工介绍了深圳模具厂资源',
        },
      ],
    }),
  );

  const relay = await startRelay(port, statePath, invite);
  try {
    // 1. Test --check mode
    const checkOut = await new Promise((res, rej) => {
      const p = spawn(
        process.execPath,
        [BIN, '--check', '--relay', relay.baseUrl, '--invite', invite, '--mock-contacts', providerVault],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let out = '';
      let err = '';
      p.stdout.on('data', (d) => (out += d.toString()));
      p.stderr.on('data', (d) => (err += d.toString()));
      p.on('close', (code) => {
        if (code !== 0) rej(new Error(`--check failed (${code}): ${err}`));
        else res(JSON.parse(out));
      });
    });
    assert.equal(checkOut.ok, true);
    assert.equal(checkOut.user_id, 'user_bob');
    assert.equal(checkOut.local_contacts_count, 1);

    // 2. Test full 2-peer MCP stdio flow
    const alice = createJsonRpcClient(['--relay', relay.baseUrl, '--invite', invite, '--mock-contacts', requesterVault]);
    const bob = createJsonRpcClient(['--relay', relay.baseUrl, '--invite', invite, '--mock-contacts', providerVault]);

    try {
      const initA = await alice.rpc('initialize');
      assert.equal(initA.serverInfo.name, 'contak-plaza-mcp');
      const toolsA = await alice.rpc('tools/list');
      assert.ok(toolsA.tools.some((t) => t.name === 'plaza_status'));

      const statusB = await bob.callTool('plaza_status');
      assert.equal(statusB.local_contacts_count, 1);

      const intent = await alice.callTool('plaza_ask', {
        question: '找熟悉智能硬件供应链试产的负责人',
        target_user_id: 'user_bob',
      });
      assert.ok(intent.intent_id);

      const inboxB = await bob.callTool('plaza_inbox');
      assert.ok(inboxB.pending_intents.some((i) => i.intent_id === intent.intent_id));

      const matched = await bob.callTool('plaza_match', { intent_id: intent.intent_id });
      assert.equal(matched.length, 1);
      assert.equal(matched[0].masked_label, '星辰硬件·供应链负责人');

      const inboxA = await alice.callTool('plaza_inbox');
      const offerId = inboxA.offers_for_my_intents[0].offer_id;
      const intro = await alice.callTool('plaza_request_intro', {
        offer_id: offerId,
        brief: '我们在做新款穿戴设备，想咨询深圳小批量试产',
      });
      assert.ok(intro.intro_id);

      const pendingDecide = await bob.callTool('plaza_decide');
      assert.equal(pendingDecide[0].target_real_name, '张工');

      const accepted = await bob.callTool('plaza_decide', {
        intro_id: intro.intro_id,
        decision: 'accept',
        note: '可以拉进临时空间聊',
      });
      assert.equal(accepted.status, 'accepted');
      assert.ok(accepted.room_id);
      assert.ok(accepted.invite_url);
      const inviteToken = new URL(accepted.invite_url).searchParams.get('invite');
      assert.ok(inviteToken);

      await alice.callTool('plaza_room', {
        action: 'join',
        room_id: accepted.room_id,
        invite_token: inviteToken,
      });
      await alice.callTool('plaza_room', {
        action: 'say',
        room_id: accepted.room_id,
        text: '你好，感谢引荐！',
      });
      const roomView = await bob.callTool('plaza_room', {
        action: 'read',
        room_id: accepted.room_id,
        invite_token: inviteToken,
      });
      assert.ok(roomView.messages.some((m) => m.text === '你好，感谢引荐！'));
    } finally {
      await alice.close();
      await bob.close();
    }
  } finally {
    relay.proc.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});
