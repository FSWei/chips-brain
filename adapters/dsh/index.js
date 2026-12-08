// chips-brain memory provider for @lmzhen/dsh-memory
//
// 为什么要有这一层：evolution 自带的 memory-files 只复制了 Hermes 的「格式」
// （MEMORY.md/USER.md + § 分隔 + 2200/1375），没有 MIS 的「语义」：
// 索引级校验、skill 引用校验、相似度查重、跨宿主目录锁、统一审计。
// 这个 provider 把四个方法全部委托给 brain.js —— 与 Hermes 的 MIS 共用
// 同一份实现、同一把锁、同一本 audit.jsonl。
//
// 装载：cordis.patch.yml 里把 memory 行指向本 provider
//   - id: memory
//     config:
//       provider: chips-brain
// 并把本插件插进 profile 的 bundles/insert 列表。
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';

const require = createRequire(import.meta.url);

const ROOT = process.env.BRAIN_ROOT
  || (process.platform === 'win32' ? 'D:\\agent-brain' : require('os').homedir() + '/agent-brain');
process.env.BRAIN_AGENT = process.env.BRAIN_AGENT || 'dsh';
const brain = require(path.join(ROOT, '.brain', 'bin', 'brain.js'));

// 2026-11-29：DSH 的「user」槽位在本宿主语义里就是协作契约 —— 上游 memory 工具只允许
// memory|user 两个 target（@lmzhen/dsh-memory/lib/tools），所以把 user 映射到 CONTRACT，
// 既能写契约，又保证 DSH 永远碰不到身份画像 USER.md。
const FILE_KEY = { memory: 'MEMORY', user: 'CONTRACT', contract: 'CONTRACT' };
const FILE_PATH = { memory: 'memories/MEMORY.md', user: 'memories/CONTRACT.md', contract: 'memories/CONTRACT.md' };
const LABEL = { memory: '共享记忆（索引）', user: '协作契约（怎么干活）', contract: '协作契约（怎么干活）' };
const SEP_RE = /\r?\n\u00a7\r?\n/;
const BUDGET = Number(process.env.BRAIN_CONTEXT_BUDGET || 4000);
const LEASE_CLI = path.join(ROOT, 'ops', 'agent_lease.py');
const AUDIT_CLI = path.join(ROOT, 'ops', 'session_audit.py');
const WRITE_REVIEW_CLI = path.join(ROOT, 'ops', 'write_review.py');
const LEASE_LOG = path.join(ROOT, '.brain', 'runtime', 'dsh-provider-lease.log');
const SESSION_CONTEXT_FILE = path.join(ROOT, '.brain', 'runtime', 'session-context.json');
let lastSessionContext = null;
let contextQueue = [];
const MAX_CONTEXT_QUEUE = 8;

function memoryArgTexts(args) {
  const out = [];
  try {
    const ops = args && Array.isArray(args.operations) ? args.operations : [args];
    for (const op of ops) {
      if (!op || typeof op !== 'object') continue;
      const t = op.facts != null ? op.facts : (op.content != null ? op.content : '');
      if (typeof t === 'string' && t.trim()) out.push(t.trim().slice(0, 500));
    }
  } catch {}
  return out;
}

function scopeForCwd(cwd) {
  const codes = (brain.rules && brain.rules.scopes && brain.rules.scopes.codes) || {};
  const p = String(cwd || '').replace(/\\/g, '/').toLowerCase();
  if (!p) return '';
  for (const [code, root] of Object.entries(codes)) {
    const r = String(root || '').replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
    if (r && (p === r || p.startsWith(r + '/'))) return code;
  }
  return '';
}

function cleanUserText(text) {
  let t = String(text || '');
  try {
    // DSH 会把系统提醒/时间戳和用户输入放在同一个 user message 里，主题只保留真正用户文本。
    t = t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ');
    t = t.split(/\r?\n/).filter((line) => {
      const s = line.trim();
      if (!s) return false;
      if (/^Time sampled\b/i.test(s)) return false;
      if (/^Browser time zone\b/i.test(s)) return false;
      if (/^Elapsed since\b/i.test(s)) return false;
      if (/^Current working directory\b/i.test(s)) return false;
      if (/^Current DSH file policy\b/i.test(s)) return false;
      if (/^Current DeepSeek Harness\b/i.test(s)) return false;
      return true;
    }).join('\n');
  } catch {}
  return t.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

function messageText(data) {
  try {
    const msg = data && (data.message || data);
    const c = msg && msg.content;
    if (typeof c === 'string') return cleanUserText(c);
    if (Array.isArray(c)) {
      return cleanUserText(c.map((b) => (typeof b === 'string' ? b : (b && (b.text || b.content)) || '')).join(' '));
    }
    if (c && typeof c === 'object' && typeof c.text === 'string') return cleanUserText(c.text);
  } catch {}
  return '';
}

function recentUserMessages(session, limit = 2) {
  const out = [];
  try {
    const nodes = session && session.surface && session.surface.nodes ? session.surface.nodes : [];
    for (let i = nodes.length - 1; i >= 0 && out.length < limit; i--) {
      const e = session && typeof session.eventAt === 'function' ? session.eventAt(nodes[i]) : null;
      if (!e || e.type !== 'user/message') continue;
      const text = messageText(e.data || {});
      if (text) out.unshift(text.slice(0, 300));
    }
  } catch {}
  return out;
}

function captureSession(session, source) {
  try {
    if (!session || !session.header) return;
    const cwd = String(session.header.cwd || '');
    const recent = recentUserMessages(session);
    const context = {
      host: 'dsh',
      session_id: String(session.id || ''),
      cwd,
      scope: scopeForCwd(cwd),
      parent_session: String(session.header.parentSession || ''),
      origin: String(session.header.origin || ''),
      delegation_depth: Number(session.header.delegationDepth || 0),
      agent_preset: String(session.header.agentPreset || ''),
      topic: recent.length ? recent[recent.length - 1].slice(0, 200) : '',
      recent_user: recent,
      source,
      updated: new Date().toISOString(),
    };
    lastSessionContext = context;
    fs.mkdirSync(path.dirname(SESSION_CONTEXT_FILE), { recursive: true });
    const tmp = `${SESSION_CONTEXT_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(context, null, 2), 'utf8');
    fs.renameSync(tmp, SESSION_CONTEXT_FILE);
    return context;
  } catch {}
  return null;
}

function rememberMemoryContext(exec) {
  try {
    const session = (exec && exec.agent && exec.agent.session) || (exec && exec.session);
    if (!session) return;
    const context = captureSession(session, 'memory-tool');
    if (context) {
      contextQueue.push({
        context,
        texts: memoryArgTexts(exec.arguments),
        at: Date.now(),
      });
      if (contextQueue.length > MAX_CONTEXT_QUEUE) contextQueue = contextQueue.slice(-MAX_CONTEXT_QUEUE);
    }
  } catch {}
}

function contextForOps(ops) {
  const texts = (Array.isArray(ops) ? ops : []).map((op) => String(
    op && (op.facts != null ? op.facts : (op.content != null ? op.content : '')) || ''
  ).trim()).filter(Boolean);
  const now = Date.now();
  for (let i = contextQueue.length - 1; i >= 0; i--) {
    const item = contextQueue[i];
    if (!item || now - item.at > 30000) continue;
    if (!texts.length) return item.context;
    if (item.texts.some((t) => texts.some((x) => x.includes(t) || t.includes(x)))) return item.context;
  }
  return lastSessionContext;
}
const INJECTION_FILE = path.join(ROOT, '.brain', 'runtime', 'injection.json');
const PYTHON = (() => {
  const env = process.env.DSH_PYTHON || process.env.BRAIN_PYTHON;
  if (env) return env;
  const local = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Python', 'Python311', 'python.exe')
    : '';
  return local && fs.existsSync(local) ? local : 'python';
})();

function logLease(line) {
  try {
    fs.mkdirSync(path.dirname(LEASE_LOG), { recursive: true });
    fs.appendFileSync(LEASE_LOG, `${new Date().toISOString()} ${line}\n`);
  } catch {}
}

// 默认注入开启；brain_inject 关闭只影响 system prompt，不影响 memory/scope/doctor/audit/sidecar。
// 状态按宿主分键：hosts.dsh，后续 Codex/Copilot 各用自己的 key，互不影响。
function readInjectionState() {
  try {
    const data = JSON.parse(fs.readFileSync(INJECTION_FILE, 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

function injectionEnabled(host = 'dsh') {
  const data = readInjectionState();
  const hosts = data.hosts && typeof data.hosts === 'object' ? data.hosts : {};
  if (typeof hosts[host] === 'boolean') return hosts[host];
  if (typeof data.enabled === 'boolean') return data.enabled;
  const env = String(process.env.BRAIN_INJECT || '').toLowerCase();
  return !['0', 'false', 'off', 'no'].includes(env);
}

function setInjection(enabled, host = 'dsh') {
  const data = readInjectionState();
  const hosts = data.hosts && typeof data.hosts === 'object' ? data.hosts : {};
  hosts[host] = Boolean(enabled);
  const next = { ...data, hosts, updated: new Date().toISOString() };
  fs.mkdirSync(path.dirname(INJECTION_FILE), { recursive: true });
  fs.writeFileSync(INJECTION_FILE, JSON.stringify(next, null, 2), 'utf8');
}

function lease(action, agentId) {
  try {
    const id = String(agentId || '').trim();
    if (!id) return;
    logLease(`lease ${action} ${id}`);
    const child = spawn(PYTHON, [LEASE_CLI, action, '--id', `dsh:${id}`, '--agent', 'dsh'], {
      cwd: ROOT,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', (e) => logLease(`lease ${action} ${id} spawn: ${e.message}`));
    child.on('exit', (code) => logLease(`lease ${action} ${id} exit=${code}`));
    child.unref();
  } catch (e) {
    logLease(`lease ${action} ${agentId} catch: ${e.message}`);
  }
}

// session-end 确定性审计：无 LLM、无 sidecar；session_audit 自带 5 分钟 debounce。
function scheduleAudit() {
  try {
    if (!fs.existsSync(AUDIT_CLI)) return;
    const child = spawn(PYTHON, [AUDIT_CLI, '--quiet'], {
      cwd: ROOT,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', (e) => logLease(`audit spawn: ${e.message}`));
    child.on('exit', (code) => logLease(`audit exit=${code}`));
    child.unref();
  } catch (e) {
    logLease(`audit catch: ${e.message}`);
  }
}

// 只对“拒绝后”的写入做一次 LLM 建议；不参与正常写入，也不自动落盘。
function reviewWrite(text, file, context) {
  return new Promise((resolve) => {
    if (String(process.env.BRAIN_WRITE_REVIEW || '').toLowerCase() === 'off') return resolve(null);
    if (!fs.existsSync(WRITE_REVIEW_CLI)) return resolve(null);
    let out = '';
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      try { child.kill(); } catch {}
      resolve(v);
    };
    const child = spawn(PYTHON, [WRITE_REVIEW_CLI, '--file', String(file || 'MEMORY.md')], {
      cwd: ROOT,
      env: { ...process.env, BRAIN_WRITE_CONTEXT: JSON.stringify(context || {}) },
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const timer = setTimeout(() => finish(null), 9000);
    child.stdout.on('data', (d) => { out += String(d); if (out.length > 20000) finish(null); });
    child.on('error', () => { clearTimeout(timer); finish(null); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return finish(null);
      try {
        const v = JSON.parse(out.trim());
        finish(v && v.ok ? v : null);
      } catch { finish(null); }
    });
    try { child.stdin.end(String(text || '')); } catch { finish(null); }
  });
}

export const name = 'chips-brain-memory';
export const inject = ['memory'];

// ================================================================ A) 直写守卫
//
// 为什么要有：Hermes 侧的写入闸门管得住自己的 memory 工具，但 DSH 的 `write`/`edit`
// 工具是按路径直接落盘的 —— 它能绕过 brain.js 的锁、形状校验、查重和 audit.jsonl，
// 等于把「唯一写入路径」掏空。这里在工具执行前把它挡掉。
//
// 为什么不用内核的 `fs/write-intent` / `fs/edit-intent`（任务里的首选方案）：
// 它们是「版本守卫决策」waterfall，返回类型是 `createIfAbsent | replaceIfVersion |
// undefined`，没有 deny 分支；而且文档写明是**单槽先到先得**，占住它就等于顶掉
// `dsh-fs-observation-policy` 的「读后写」校验（会把别的写操作搞坏）。见安装版本的
// docs/subsystems/filesystem.md「The fs policy events」。`tools/pre-execute` 的
// `PreToolDecision` 才有 `deny`，且内核文档（cookbook/adding-a-tool.md）明确把部署
// 策略指向它，因此守卫落在这一层。
//
// 规则：命中 <brain>/memories/ 的写/编辑 → deny（改走 memory 工具 / brain_scope_append）；
// <brain>/skills/ 及一切其它路径 → 放行（skill_manage 需要）。异常一律 fail-open。
const INSTALL_ROOT = fileURLToPath(new URL('../../', import.meta.url)).replace(/[\\/]+$/, '');

const GUARDED_TOOL_NAMES = new Set([
  'write',
  'edit',
  'write_file',
  'edit_file',
  'apply_patch',
  'str_replace_editor',
  'notebook_edit',
  'multi_edit',
]);
const GUARD_PATH_KEYS = ['file_path', 'path', 'filePath', 'file', 'target', 'destination', 'destination_path'];
const PATCH_HEADER_RE = /^\s*\*\*\*\s*(?:Add File|Update File|Delete File|Move to):\s*(.+)$/gm;
const DENY_CODE = 'BRAIN_MEMORIES_DIRECT_WRITE';

// 受保护的脑：装进哪个脑就守哪个脑（INSTALL_ROOT 由插件自身位置推出），
// 再叠上 BRAIN_ROOT（测试/临时脑时两者不同，两个都要守）。
function normalizeGuardPath(p) {
  let s = String(p == null ? '' : p).trim();
  if (!s) return '';
  s = s.replace(/\//g, '\\');
  if (s.startsWith('.\\')) s = s.slice(2);
  try { s = path.win32.normalize(s); } catch { /* 坏路径保留原样，只做字符串比对 */ }
  return s.replace(/\\+$/, '');
}

const BRAIN_GUARD_ROOTS = (() => {
  const roots = new Set();
  for (const p of [INSTALL_ROOT, process.env.BRAIN_ROOT]) {
    if (!p) continue;
    const n = normalizeGuardPath(p).toLowerCase();
    if (n) roots.add(n);
  }
  return [...roots];
})();

function isGuardedMemoryPath(p) {
  const n = normalizeGuardPath(p);
  if (!n) return false;
  const lower = n.toLowerCase();
  const absolute = /^[a-z]:\\/.test(lower) || lower.startsWith('\\\\');
  if (!absolute) {
    // 相对路径：按首段名判定（会话 cwd 很可能就是 <brain> 本身）。只认首段，
    // 避免误伤项目里同名的 memories/ 子目录。
    return lower === 'memories' || lower.startsWith('memories\\');
  }
  for (const root of BRAIN_GUARD_ROOTS) {
    const mem = `${root}\\memories`;
    if (lower === mem || lower.startsWith(`${mem}\\`)) return true;
  }
  return false;
}

// 从工具参数里取出所有「这次调用会碰到的路径」：显式路径字段 + patch 文本里的文件头。
function collectToolPaths(args) {
  const out = [];
  if (!args || typeof args !== 'object') return out;
  for (const key of GUARD_PATH_KEYS) {
    const v = args[key];
    if (typeof v === 'string' && v) out.push(v);
  }
  const patchText = ['patch', 'patch_text', 'diff', 'input', 'text']
    .map((k) => args[k])
    .find((v) => typeof v === 'string' && v.includes('*** '));
  if (patchText) {
    PATCH_HEADER_RE.lastIndex = 0;
    let m;
    let guard = 0;
    while ((m = PATCH_HEADER_RE.exec(patchText)) && guard < 50) {
      if (m[1]) out.push(m[1].trim());
      guard += 1;
    }
  }
  return out;
}

function denyTemplate(toolName, hitPath) {
  return [
    `[chips-brain] 拒绝 ${toolName} 写 ${hitPath}。`,
    'memories/ 是 Hermes 与 DSH 共用的共享记忆，只能经 brain.js 写入（统一锁 / 索引形状校验 / 跨文件查重 / audit 记账）；直写会绕过全部闸门。',
    '改走：写索引 → memory 工具（target=memory 写 MEMORY.md，target=user 写 CONTRACT.md）；写项目作用域 memories/scopes/<代号>.md → brain_scope_append（先 brain_scope_list 看现状）；写正文 → skills/<技能名>/references/（skill_manage）。',
  ].join(' ');
}

// 纯函数：判定一次写类工具调用是否该拒。返回 null 表示放行。
export function writeGuardVerdict(toolName, args) {
  if (!GUARDED_TOOL_NAMES.has(String(toolName || ''))) return null;
  for (const p of collectToolPaths(args)) {
    if (!isGuardedMemoryPath(p)) continue;
    return {
      reason: denyTemplate(toolName, p),
      info: { name: 'ChipsBrainWriteGuard', code: DENY_CODE, reason: String(p).slice(0, 200) },
    };
  }
  return null;
}

// 可导出给测试的只读事实（不含密钥，纯路径）
export const guardInfo = () => ({ installRoot: INSTALL_ROOT, roots: [...BRAIN_GUARD_ROOTS] });


function limits(target) {
  const rules = brain.rules;
  const f = rules.files[`${FILE_KEY[target] || target.toUpperCase()}.md`] || {};
  return { chars: Number(f.char_limit) || 2200, entries: Number(f.entry_max) || 150 };
}

function list(target) {
  const r = brain.list({ file: FILE_KEY[target] });
  return Array.isArray(r.entries) ? r.entries : [];
}

// 按条目边界截断：宁可少注入几条，也不把一条切成半截
function clipAtEntry(text, room) {
  if (text.length <= room) return { body: text, dropped: 0 };
  const entries = text.split(SEP_RE);
  const out = [];
  let used = 0;
  let dropped = 0;
  for (const e of entries) {
    const need = (out.length ? 3 : 0) + e.length;
    if (used + need > room) { dropped += 1; continue; }
    out.push(e); used += need;
  }
  return { body: out.join('\n§\n'), dropped };
}

function applyOne(target, op) {
  const file = FILE_KEY[target];
  const text = op.facts ?? op.content ?? '';
  switch (op.action) {
    case 'add':
      return brain.append({ file, text });
    case 'replace':
      if (!op.old_text) throw Object.assign(new Error('replace 需要 old_text'), { code: 'missing_old_text' });
      return brain.replace({ file, match: op.old_text, text });
    case 'remove':
      if (!op.old_text) throw Object.assign(new Error('remove 需要 old_text'), { code: 'missing_old_text' });
      return brain.remove({ file, match: op.old_text });
    default:
      throw Object.assign(new Error(`未知操作 ${op.action}`), { code: 'unknown_action' });
  }
}

const provider = {
  name: 'chips-brain',

  async read(target) {
    return list(target);
  },

  // 2026-11-24：整批交给 brain.applyOps —— 同一把锁内「全部校验通过才落盘」，
  // 任何一条失败则整批不改（旧实现逐条应用，remove 之后 add 被拒会静默丢条目）。
  async applyBatch(target, operations) {
    const file = FILE_KEY[target];
    const ops = Array.isArray(operations) ? operations : [];
    try {
      const r = brain.applyOps({ file, ops });
      const entries = list(target);
      const archived = r.archived ? `（超预算归档 ${r.archived} 条）` : '';
      return {
        ok: true,
        message: `已应用 ${r.applied}/${ops.length} 条${archived}`,
        entries,
        chars: r.chars,
        limit: r.limit,
      };
    } catch (e) {
      const entries = list(target);
      const lim = limits(target);
      const extra = e.extra || {};
      const pending = extra.pending_id ? `（已登记 pending #${extra.pending_id}；可选 force 强写，或精简后重试）` : '';
      let msg = `[chips-brain] ${e.code || 'error'}: ${e.message}${pending}`;
      const route = extra.route || (extra.layer ? extra : null);
      if (route && route.layer) msg += `｜应写：${route.layer}:${route.target || ''}`;
      const reviewable = new Set(['unindexed_detail', 'structured_content', 'domain_details', 'event_without_pointer', 'scope_leak', 'dead_reference', 'dead_pointer']);
      const op = ops.length === 1 ? ops[0] : null;
      const action = String((op && op.action) || '').toLowerCase();
      const text = String(op && (op.facts != null ? op.facts : op.content != null ? op.content : '')).trim();
      if (reviewable.has(String(e.code)) && (action === 'add' || action === 'replace') && text) {
        const sug = await reviewWrite(text, file, contextForOps(ops));
        if (sug) {
          const label = sug.needs_review ? 'needs_review' : (sug.target || 'needs_review');
          msg += `｜LLM建议：${label}（confidence=${sug.confidence ?? '?'}）`;
          if (sug.evidence) msg += `｜${String(sug.evidence).slice(0, 120)}`;
        }
      }
      return {
        ok: false,
        message: msg,
        entries,
        chars: entries.join('\n§\n').length,
        limit: lim.chars,
      };
    }
  },

  async snapshot() {
    const memory = list('memory');
    const contract = list('contract');
    const h = crypto.createHash('sha256');
    h.update(memory.join('\n§\n')); h.update('\u0000'); h.update(contract.join('\n§\n'));
    return { version: 1, sha256: h.digest('hex'), memory, contract };
  },

  async renderContext() {
    if (!injectionEnabled()) return '';
    const parts = [];
    let used = 0;
    const push = (target) => {
      let text = '';
      try { text = fs.readFileSync(path.join(ROOT, FILE_PATH[target]), 'utf8').trim(); } catch { return; }
      if (!text) return;
      const room = BUDGET - used;
      if (room <= 80) return;
      const { body, dropped } = clipAtEntry(text, room);
      if (!body) return;
      const note = dropped ? `\n…（还有 ${dropped} 条未注入，用 memory/search 检索）` : '';
      parts.push(`### ${LABEL[target]}\n${body}${note}`);
      used += body.length;
    };
    // 2026-11-29：DSH 是工程项目工具，只注入「协作契约 + 索引」，不注入个人画像（USER.md）
    push('contract');
    push('memory');
    // 2026-11-29：活跃项目作用域（BRAIN_SCOPE / scope.json / cwd 匹配），只注入当前项目
    try {
      const code = typeof brain.activeScope === 'function' ? brain.activeScope() : null;
      if (code) {
        const scFile = path.join(ROOT, 'memories', 'scopes', `${code}.md`);
        const text = fs.readFileSync(scFile, 'utf8').trim();
        const room = BUDGET - used;
        if (text && room > 80) {
          const { body, dropped } = clipAtEntry(text, room);
          if (body) {
            const note = dropped ? `\n…（还有 ${dropped} 条未注入）` : '';
            parts.push(`### 项目作用域（${code}）\n${body}${note}`);
            used += body.length;
          }
        }
      }
    } catch { /* 没有作用域文件就跳过 */ }
    if (!parts.length) return '';
    return [
      `[chips-brain] 共享记忆（Chips 的大脑，根目录 ${ROOT}）。` +
        '索引 memories\\MEMORY.md、协作契约 memories\\CONTRACT.md；正文在 skills\\<名>\\references\\ 与 memories\\records\\。' +
        '写入只写一行：≤80 字的自包含短事实，或「一句话结论 + 指针」（见 skill <名> ／ → memories/records/<域>/<主题>.md），指针必须真实存在。' +
        '写入通道：索引用 memory 工具（memory→MEMORY.md，user→CONTRACT.md），项目作用域用 brain_scope_append，技能正文用 skill_manage；write/edit 直写 memories/ 已被插件硬拦截。',
      ...parts,
    ].join('\n\n');
  },
};

// ================================================================ 工具（B）
// 用「裸 JSON Schema ToolDefinition」而不是 defineTool：本包是 link 进 profile 的
// 外部包，解析不到 @deepseek-ai/dsh-tools（会 ESM 解析失败）；内核文档
// cookbook/extension-cookbook.md 明确说 ctx.tools.register() 直接收原始 schema，
// MCP 工具就是这么进来的。输出侧的限制：每个 object 都要显式 additionalProperties，
// 且 output 不支持 required —— 所以返回值一律先 pick() 裁到声明字段（多出来的键会被
// 内核的快照校验判成 isError）。
const text = (s) => [{ type: 'text', text: String(s) }];
const COMMON_OUT = { ok: { type: 'boolean' }, error: { type: 'string' }, message: { type: 'string' } };
const pick = (obj, keys) =>
  Object.fromEntries(keys.map((k) => [k, obj[k]]).filter(([, v]) => v !== undefined));

/** 简版 JSON Schema 生成：`{ scope: { type: 'string', required: true } }` → parameters。 */
function params(properties = {}) {
  const required = Object.entries(properties)
    .filter(([, v]) => v && v.required)
    .map(([k]) => k);
  const clean = Object.fromEntries(
    Object.entries(properties).map(([k, v]) => {
      const { required: _r, ...rest } = v || {};
      return [k, rest];
    }),
  );
  const schema = { type: 'object', properties: clean };
  if (required.length) schema.required = required;
  return schema;
}

const SCOPE_CODE_RE = /^[\w.-]+$/;

function activeScopeCode() {
  try {
    const code = typeof brain.activeScope === 'function' ? brain.activeScope() : null;
    return code ? String(code) : '';
  } catch {
    return '';
  }
}

function resolveScope(argScope) {
  const explicit = String(argScope || '').trim();
  const code = explicit || activeScopeCode();
  if (!code) return { ok: false, error: 'no_scope', message: '没有活跃作用域；请用 scope 指定代号，或先设 BRAIN_SCOPE / scope.json' };
  if (!SCOPE_CODE_RE.test(code)) return { ok: false, error: 'bad_scope', message: `作用域代号不合法：${code}` };
  return { ok: true, code };
}

function scopeLimit() {
  const cfg = (brain.rules && brain.rules.scopes) || {};
  return Number(cfg.char_limit) || 1000;
}

function brainError(e) {
  const extra = (e && e.extra) || {};
  const pending = extra.pending_id ? `（已登记 pending #${extra.pending_id}；可选 force 强写或精简后重试）` : '';
  return { ok: false, error: String((e && e.code) || 'error'), message: `${(e && e.message) || String(e)}${pending}` };
}

/** brain_scope_list：读一个作用域文件（等价 CLI `list --file scope:CODE`）。 */
const TOOL_SCOPE_LIST = {
  name: 'brain_scope_list',
  description:
    'Read the entries of one project scope index (memories/scopes/<code>.md) in the chips-brain shared memory. ' +
    'Defaults to the session active scope. Read-only; use it before brain_scope_append.',
  parameters: params({
    scope: { type: 'string', description: 'Scope code such as "dsh" or "chips-town". Omit for the active scope.' },
  }),
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ...COMMON_OUT,
        scope: { type: 'string' },
        file: { type: 'string' },
        count: { type: 'number' },
        chars: { type: 'number' },
        limit: { type: 'number' },
        entries: { type: 'array', items: { type: 'string' } },
      },
    },
    render: (args, v) => {
      if (!v.ok) return text(`读取失败：${v.message}`);
      const lines = [`scope:${v.scope}  ${v.count} 条 / ${v.chars} 字符（上限 ${v.limit}）  ${v.file}`];
      for (const e of v.entries || []) lines.push(`- ${e}`);
      if (!v.count) lines.push('（空作用域）');
      return text(lines.join('\n'));
    },
  },
  execute: async (args) => {
    const sc = resolveScope(args && args.scope);
    if (!sc.ok) return sc;
    try {
      const r = brain.list({ file: `scope:${sc.code}` });
      const entries = Array.isArray(r.entries) ? r.entries : [];
      return pick(
        {
          ok: true,
          scope: sc.code,
          file: r.file || '',
          count: entries.length,
          chars: entries.join('\n§\n').length,
          limit: scopeLimit(),
          entries: entries.slice(0, 200).map((e) => String(e)),
        },
        ['ok', 'error', 'message', 'scope', 'file', 'count', 'chars', 'limit', 'entries'],
      );
    } catch (e) {
      return pick(brainError(e), ['ok', 'error', 'message']);
    }
  },
};

/** brain_scope_append：往作用域文件追加一行（等价 CLI `append --file scope:CODE`）。 */
const TOOL_SCOPE_APPEND = {
  name: 'brain_scope_append',
  description:
    'Append one entry to a project scope index (memories/scopes/<code>.md) through brain.js, so the shared lock, ' +
    'shape rules, dedupe and audit all apply. Use for project-specific facts that must not enter MEMORY.md.',
  parameters: params({
    text: {
      type: 'string',
      required: true,
      description: 'One self-contained line: a fact of at most 80 characters, or a one-sentence conclusion plus a real pointer (skill:<name> / file:<path>).',
    },
    scope: { type: 'string', description: 'Scope code. Omit for the active scope.' },
  }),
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ...COMMON_OUT,
        scope: { type: 'string' },
        file: { type: 'string' },
        appended: { type: 'number' },
        archived: { type: 'number' },
        chars: { type: 'number' },
        limit: { type: 'number' },
        total: { type: 'number' },
      },
    },
    render: (args, v) =>
      text(
        v.ok
          ? `已写入 scope:${v.scope}（+${v.appended} 字符，${v.total} 条，${v.chars}/${v.limit}）`
          : `写入被拒：${v.error} — ${v.message}`,
      ),
  },
  execute: async (args) => {
    const content = String((args && args.text) || '').trim();
    if (!content) return { ok: false, error: 'empty_text', message: 'text 不能为空' };
    const sc = resolveScope(args && args.scope);
    if (!sc.ok) return sc;
    try {
      const r = brain.append({ file: `scope:${sc.code}`, text: content });
      return pick(
        {
          ok: true,
          scope: sc.code,
          file: r.file || '',
          appended: Number(r.appended) || 0,
          archived: Number(r.archived) || 0,
          chars: Number(r.chars) || 0,
          limit: Number(r.limit) || scopeLimit(),
          total: Number(r.entries) || 0,
        },
        ['ok', 'error', 'message', 'scope', 'file', 'appended', 'archived', 'chars', 'limit', 'total'],
      );
    } catch (e) {
      return pick({ ...brainError(e), scope: sc.code }, ['ok', 'error', 'message', 'scope']);
    }
  },
};

/** brain_doctor：只读体检（等价 CLI `doctor --no-classify`）。 */
// 注意：CLI 的 `--no-classify` 实际不生效 —— brain.js 的 parseArgs 把 `--no-classify`
// 存成带连字符的 `args['no-classify']`，而 cmdDoctor 读的是 `args.no_classify`，
// 所以走 CLI 会退化成「默认可能调 LLM 分诊」。这里直接调模块 API 传下划线键，
// 语义正确且不花 token（只读，不写任何文件）。
const TOOL_DOCTOR = {
  name: 'brain_doctor',
  description:
    'Run the chips-brain read-only health check: index shape, scope leaks, orphan body files, skill size. ' +
    'Never classifies with an LLM and never writes. Use when auditing the shared memory.',
  parameters: params({}),
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ...COMMON_OUT,
        healthy: { type: 'boolean' },
        error_count: { type: 'number' },
        warn_count: { type: 'number' },
        issues: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              level: { type: 'string' },
              check: { type: 'string' },
              detail: { type: 'string' },
            },
          },
        },
      },
    },
    render: (args, v) => {
      if (!v.ok) return text(`体检失败：${v.message}`);
      const head = `体检结果：${v.healthy ? '通过' : '不通过'}（${v.error_count} error / ${v.warn_count} warn）`;
      const lines = [head];
      for (const i of v.issues || []) lines.push(`  [${i.level}] ${i.check}: ${i.detail}`);
      if (!(v.issues || []).length) lines.push('  （无问题）');
      return text(lines.join('\n'));
    },
  },
  execute: async () => {
    try {
      const r = await brain.doctor({ no_classify: true });
      const issues = (Array.isArray(r.issues) ? r.issues : []).slice(0, 40).map((i) => ({
        level: String(i.level || 'info'),
        check: String(i.check || ''),
        detail: String(i.detail || '').slice(0, 200),
      }));
      const counts = r.counts || {};
      return pick(
        {
          ok: true,
          healthy: !!r.ok,
          error_count: Number(counts.error) || 0,
          warn_count: Number(counts.warn) || 0,
          issues,
        },
        ['ok', 'error', 'message', 'healthy', 'error_count', 'warn_count', 'issues'],
      );
    } catch (e) {
      return pick({ ok: false, error: String((e && e.code) || 'error'), message: (e && e.message) || String(e) }, [
        'ok',
        'error',
        'message',
      ]);
    }
  },
};

/** brain_inject：开关共享记忆注入；不影响整理/写入/审计。 */
const TOOL_INJECT = {
  name: 'brain_inject',
  description:
    'Enable or disable injection of shared MEMORY/CONTRACT into the system prompt on this machine. ' +
    'Default is enabled. Disabling only stops prompt injection; memory/scope writes, brain_scope_append, brain_doctor and audit keep working.',
  parameters: params({
    enabled: { type: 'boolean', required: true, description: 'true = inject, false = stop injecting' },
  }),
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ...COMMON_OUT,
        enabled: { type: 'boolean' },
        file: { type: 'string' },
      },
    },
    render: (args, v) =>
      v.ok
        ? text(`brain 注入已${v.enabled ? '开启' : '关闭'}（${v.file}）`)
        : text(`切换失败：${v.message}`),
  },
  execute: async (args) => {
    try {
      const enabled = Boolean(args && args.enabled);
      setInjection(enabled);
      return pick({ ok: true, enabled, file: INJECTION_FILE }, ['ok', 'error', 'message', 'enabled', 'file']);
    } catch (e) {
      return pick({ ok: false, error: 'inject_write_failed', message: (e && e.message) || String(e) }, [
        'ok', 'error', 'message',
      ]);
    }
  },
};

export const BRAIN_TOOLS = [TOOL_SCOPE_LIST, TOOL_SCOPE_APPEND, TOOL_DOCTOR, TOOL_INJECT];

function registerGuard(tctx) {
  // 1) 可重排策略层：内核文档指定的部署策略位，有 deny 分支。
  tctx.on('tools/pre-execute', async (exec, next) => {
    try {
      rememberMemoryContext(exec);
      const verdict = writeGuardVerdict(exec && exec.name, exec && exec.arguments);
      if (verdict) return { kind: 'deny', reason: verdict.reason, info: verdict.info };
    } catch { /* fail-open：守卫自己出错时不拖垮会话 */ }
    return next();
  });
  // 2) 单调守卫兜底：其它 pre-execute 监听器若先返回 allow 会短路，guard 无法被后手撤销。
  tctx.effect(
    () =>
      tctx.tools.guard((exec) => {
        try {
          rememberMemoryContext(exec);
          const verdict = writeGuardVerdict(exec && exec.name, exec && exec.arguments);
          return verdict ? { reason: verdict.reason, info: verdict.info } : undefined;
        } catch {
          return undefined;
        }
      }),
    'chips-brain.write-guard',
  );
}

function registerCommands(cctx) {
  if (!cctx.commands || typeof cctx.commands.register !== 'function') return;
  cctx.commands.register({
    name: 'brain-inject',
    description: '打开/关闭 DSH 的 brain 注入，不修改配置文件；/brain-inject on|off|status',
    input: { hint: 'on | off | status' },
    handler: (invocation) => {
      const arg = String((invocation && invocation.rawInput) || '').trim().toLowerCase();
      if (arg === 'on' || arg === 'true' || arg === '1') {
        setInjection(true, 'dsh');
        return { kind: 'success', text: 'brain 注入已开启。' };
      }
      if (arg === 'off' || arg === 'false' || arg === '0') {
        setInjection(false, 'dsh');
        return { kind: 'success', text: 'brain 注入已关闭；写入、作用域、doctor、审计继续工作。' };
      }
      if (arg === 'status' || arg === '') {
        return { kind: 'success', text: `brain 注入当前：${injectionEnabled('dsh') ? '开启' : '关闭'}。` };
      }
      return { kind: 'error', text: '用法：/brain-inject on|off|status' };
    },
  });
}

export function apply(ctx) {
  logLease(`apply on=${typeof ctx.on}`);
  if (typeof ctx.on === 'function') {
    ctx.on('session/created', (session) => captureSession(session, 'session/created'));
    ctx.on('session/disposed', (session) => captureSession(session, 'session/disposed'));
    ctx.on('agent/created', (payload) => {
      const session = payload && payload.agent && payload.agent.session;
      if (session) captureSession(session, 'agent/created');
      lease('start', payload?.agent?.id);
    });
    ctx.on('agent/disposed', (payload) => {
      lease('stop', payload?.agent?.id);
      scheduleAudit();
    });
  } else {
    logLease('apply: ctx.on missing');
  }
  ctx.effect(() => ctx.memory.registerProvider(provider), 'chips-brain.memory-provider');
  ctx.inject(['commands'], (cctx) => registerCommands(cctx));
  // 用 ctx.inject 而不是写进 export inject：profile 里没有 tools 服务时本插件仍要
  // 正常提供 memory provider（fail-open），有 tools 时才挂守卫 + 工具。
  ctx.inject(['tools'], (tctx) => {
    registerGuard(tctx);
    for (const def of BRAIN_TOOLS) tctx.tools.register(def);
  });
}
