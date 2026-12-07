#!/usr/bin/env node
// agent-brain CLI — Hermes 与 DSH 共用的唯一写入路径
// 用法: node brain.js <status|check|append|applyOps|replace|remove|list|search|pending|resolve|audit|doctor> [...]
// 依赖: 仅 node 内置模块（不装任何包，两个宿主都能直接跑）
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = process.env.BRAIN_ROOT || path.resolve(__dirname, '..', '..');
// 2026-11-24：未显式指定 agent 时记 cli，不再写 unknown（unknown 无法追溯是谁改的）
const AGENT = () => process.env.BRAIN_AGENT || 'cli';

// ---------------------------------------------------------------- YAML 子集
function parseYaml(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('#'));
  let i = 0;

  const scalar = (v) => {
    v = v.trim();
    if (v === '') return '';
    const quoted = (v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"));
    if (!quoted) v = v.replace(/\s+#.*$/, '');
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      return v.slice(1, -1).replace(/\\n/g, '\n').replace(/\\"/g, '"');
    }
    if (v === 'true') return true;
    if (v === 'false') return false;
    if (/^-?\d+$/.test(v)) return Number(v);
    return v;
  };

  function parseBlock(indent) {
    const obj = {};
    while (i < lines.length) {
      const raw = lines[i];
      const ind = raw.match(/^ */)[0].length;
      if (ind < indent) break;
      const line = raw.trim();
      if (line.startsWith('- ')) break;
      const m = line.match(/^([A-Za-z0-9_.\-]+):\s*(.*)$/);
      if (!m) throw new Error('brain: 无法解析 yaml 行: ' + line);
      const [, key, rawRest] = m;
      // 2026-11-29 修：容器键后面的行内注释（如 `roots:  # 说明`）曾被当成值，
      // 导致该键之后的整段配置被静默丢弃（records / limits 一直没生效）。
      const rest = /^\s*#/.test(rawRest) ? '' : rawRest;
      i++;
      if (rest === '') {
        const next = lines[i];
        const nind = next ? next.match(/^ */)[0].length : -1;
        if (next && nind > ind && next.trim().startsWith('- ')) {
          const arr = [];
          while (i < lines.length) {
            const r = lines[i];
            const ni = r.match(/^ */)[0].length;
            if (ni <= ind || !r.trim().startsWith('- ')) break;
            arr.push(scalar(r.trim().slice(2)));
            i++;
          }
          obj[key] = arr;
        } else {
          obj[key] = parseBlock(nind > ind ? nind : ind);
        }
      } else {
        obj[key] = scalar(rest);
      }
    }
    return obj;
  }

  return parseBlock(0);
}

// ---------------------------------------------------------------- 基础
const RULES = (() => {
  const p = path.join(ROOT, '.brain', 'rules.yaml');
  return parseYaml(fs.readFileSync(p, 'utf8'));
})();

const SEP = RULES.separator;
const SEP_RE = /\r?\n\u00a7\r?\n/;          // 兼容 CRLF 的条目分隔
const LOCK_DIR = path.join(ROOT, RULES.lock.dir);
const AUDIT = path.join(ROOT, RULES.audit);
const FORBID = (RULES.forbid_patterns || []).map((s) => new RegExp(s));

const cpLen = (s) => Array.from(s).length;
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
class BrainError extends Error {
  constructor(code, message, extra = {}) { super(message); this.code = code; this.extra = extra; }
}
const die = (code, message, extra = {}) => { throw new BrainError(code, message, extra); };

const SCOPES = RULES.scopes || {};
const SCOPES_DIR = path.join(ROOT, SCOPES.dir || 'memories/scopes');

// 「局部坐标」：只在某台机器/某个安装里成立的写法。出现在全局记忆里＝该写 scope 或 skill。
// 正则来自 rules.yaml 的 scopes.local_signals（python 侧读同一份，改规则只改一处）
const DEFAULT_LOCAL_SIGNALS = [
  /(?:^|[^A-Za-z0-9])[A-Za-z]:[\\/]/,  // D:\  C:/（前面不能紧跟字母，否则 https:// 误命中）
  /\/mnt\/[a-z]\//,              // /mnt/d/
  /:\d{4,5}(?![\d:])/,           // :8080（时间 12:30 不会命中）
  /\b\d{1,3}(\.\d{1,3}){3}\b/,   // IP
  /\bprofiles?\//,               // profiles/desktop
];
const LOCAL_SIGNALS = (() => {
  const raw = SCOPES.local_signals;
  if (!Array.isArray(raw) || !raw.length) return DEFAULT_LOCAL_SIGNALS;
  const out = [];
  for (const p of raw) {
    try { out.push(new RegExp(String(p), 'i')); } catch { /* 坏正则跳过，不炸整条规则 */ }
  }
  return out.length ? out : DEFAULT_LOCAL_SIGNALS;
})();
const DEFAULT_POINTER_SRC = '(?:^|[^A-Za-z0-9_-])(skill|file)[: ]\\s*[\\w./\\u4e00-\\u9fa5-]+';
const POINTER_RE = (() => {
  try { return new RegExp(String(SCOPES.pointer_pattern || DEFAULT_POINTER_SRC)); }
  catch { return new RegExp(DEFAULT_POINTER_SRC); }
})();
const ENTITY_MIN_LEN = Number(SCOPES.entity_min_len || 5);
const ENTITY_SOURCES = { codes: true, extra_keys: true, scopes_dir: true, skills_dir: true, ...(SCOPES.entity_sources || {}) };

function scopeFile(code) {
  return path.join(SCOPES_DIR, `${code}.md`);
}
function scopeCfg() {
  return {
    path: path.relative(ROOT, scopeFile('x')).replace(/x\.md$/, '{code}.md'),
    char_limit: Number(SCOPES.char_limit || 1000),
    entry_max: Number(SCOPES.entry_max || 200),
    short_fact_max: 200,
    writable: true,
  };
}
// 全局文件里出现了项目专属信号 → 返回命中的代号（infra 白名单豁免）
// 已登记的实体键 = codes ∪ extra_keys ∪ scopes/*.md 文件名
// （新建 memories/scopes/XXX.md 就等于登记了 XXX，不需要回来改 rules.yaml）
let _KEY_CACHE = null;
function skillNames() {
  const out = new Set();
  const skillsDir = path.join(ROOT, 'skills');
  const scan = (dir, depth) => {
    let items = [];
    try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const it of items) {
      if (!it.isDirectory() || it.name.startsWith('.') || it.name.startsWith('_')) continue;
      const abs = path.join(dir, it.name);
      if (fs.existsSync(path.join(abs, 'SKILL.md'))) out.add(it.name);
      else if (depth > 0) scan(abs, depth - 1);
    }
  };
  scan(skillsDir, 1);
  return out;
}
function registeredKeys() {
  if (_KEY_CACHE) return _KEY_CACHE;
  const keys = new Set();
  if (ENTITY_SOURCES.codes) for (const k of Object.keys(SCOPES.codes || {})) keys.add(k);
  if (ENTITY_SOURCES.extra_keys) for (const k of (SCOPES.extra_keys || [])) keys.add(k);
  if (ENTITY_SOURCES.scopes_dir) {
    try {
      for (const f of fs.readdirSync(SCOPES_DIR)) {
        if (f.endsWith('.md')) keys.add(f.slice(0, -3));
      }
    } catch { /* 目录不存在就只认配置 */ }
  }
  // 技能名也是实体键：新项目按约定要建 skill，建完就算登记，不用回来改 rules.yaml
  // （ASCII 名只收 ≥entity_min_len 的，避免 mis/todo 这类短词误伤）
  if (ENTITY_SOURCES.skills_dir) {
    for (const n of skillNames()) {
      if (n.length >= ENTITY_MIN_LEN || /[\u4e00-\u9fa5]/.test(n)) keys.add(n);
    }
  }
  _KEY_CACHE = [...keys].filter((k) => k && k.length >= 2);
  return _KEY_CACHE;
}
function keyHit(text, key) {
  if (/^[\x00-\x7F]+$/.test(key)) {
    const esc = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^A-Za-z0-9_-])${esc}($|[^A-Za-z0-9_-])`, 'i').test(text);
  }
  return text.includes(key);
}
function scopeLeak(text) {
  const s = String(text);
  const pats = SCOPES.leak_patterns || [];
  const infra = SCOPES.infra_patterns || [];
  // 带指针的条目只是索引：细节已经在 skill/正文里，允许提到代号
  const hasPointer = POINTER_RE.test(s);
  const infraExempt = infra.some((k) => k && s.includes(k));
  const named = pats.find((p) => p && s.includes(p));
  if (named) return infraExempt || hasPointer ? null : named;
  if (hasPointer || infraExempt) return null;
  // 组合规则（处理未登记的新项目/非项目实体）：已登记 scope 键 + 本机局部坐标/实例状态词 → 拒
  const localized = LOCAL_SIGNALS.some((re) => re.test(s));
  const instance = (SCOPES.instance_patterns || []).some((k) => k && s.includes(k));
  if (!localized && !instance) return null;
  return registeredKeys().find((k) => keyHit(s, k)) || null;
}
function activeScope() {
  const env = String(process.env.BRAIN_SCOPE || '').trim();
  if (env) return env;
  // scope.json 向上找三层
  let d = process.cwd();
  for (let i = 0; i < 3; i++) {
    try {
      const f = path.join(d, 'scope.json');
      if (fs.existsSync(f)) {
        const j = JSON.parse(fs.readFileSync(f, 'utf8'));
        if (j && j.scope) return String(j.scope);
      }
    } catch { /* ignore */ }
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  const cwd = process.cwd().replace(/\\/g, '/');
  for (const [code, root] of Object.entries(SCOPES.codes || {})) {
    if (root && cwd.startsWith(String(root).replace(/\\/g, '/'))) return code;
  }
  return null;
}

function resolveFile(alias) {
  if (String(alias || '').toLowerCase().startsWith('scope:')) {
    const code = String(alias).slice(6).trim();
    if (!code || !/^[\w.-]+$/.test(code)) die('unknown_file', `作用域代号不合法：${code}`);
    return { key: `scopes/${code}.md`, cfg: scopeCfg(), abs: scopeFile(code), scope: code };
  }
  const key = alias.endsWith('.md') ? alias : alias.toUpperCase() + '.md';
  const cfg = RULES.files[key];
  if (!cfg) die('unknown_file', `未知文件 ${key}，可选: ${Object.keys(RULES.files).join(', ')}`);
  return { key, cfg, abs: path.join(ROOT, cfg.path) };
}

// 其它可写记忆文件的条目（跨文件查重/形状体检用）：MEMORY / USER / CONTRACT
function otherEntriesMap(key) {
  const out = {};
  for (const [k, c] of Object.entries(RULES.files)) {
    if (k === key || c.writable === false) continue;
    const abs = path.join(ROOT, c.path);
    out[k] = fs.existsSync(abs) ? readEntries(abs).entries : [];
  }
  return out;
}

// 跨文件「完全相同/前缀包含」判定（append/applyOps 用；policy.findDuplicate 只管主题相似）
function exactDupAcross(others, text) {
  const n = normalize(text);
  if (!n) return null;
  for (const [file, list] of Object.entries(others)) {
    for (const e of list) {
      const ne = normalize(e);
      if (!ne) continue;
      if (ne === n || (Math.min(ne.length, n.length) >= 20 && (ne.startsWith(n) || n.startsWith(ne)))) {
        return { file, entry: e };
      }
    }
  }
  return null;
}

function readEntries(abs) {
  const raw = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : '';
  const entries = raw.split(SEP_RE).map((s) => s.trim()).filter(Boolean);
  return { raw, entries };
}

// 权威口径：配额 = 条目 join 长度，不含文件末尾换行（2026-11-24 统一，与 validate 同源）
function usage(abs, cfg) {
  const { entries } = readEntries(abs);
  const len = cpLen(entries.join(SEP));
  return { chars: len, limit: cfg.char_limit, remaining: cfg.char_limit - len, entries: entries.length };
}

function acquireLock() {
  const staleMs = (RULES.lock.stale_seconds || 60) * 1000;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      fs.mkdirSync(LOCK_DIR, { recursive: false });
      fs.writeFileSync(path.join(LOCK_DIR, 'owner'), JSON.stringify({ pid: process.pid, agent: AGENT(), ts: Date.now() }));
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const st = fs.statSync(LOCK_DIR);
        if (Date.now() - st.mtimeMs > staleMs) { fs.rmSync(LOCK_DIR, { recursive: true, force: true }); continue; }
      } catch { /* 锁刚被别人释放 */ }
      sleep(50);
    }
  }
  throw new Error('brain: 锁超时（5s），可能有另一个 agent 正在写');
}

function releaseLock() {
  try { fs.rmSync(LOCK_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
}

function atomicWrite(abs, content) {
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = abs + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, abs);
}

function audit(action, detail) {
  try {
    fs.mkdirSync(path.dirname(AUDIT), { recursive: true });
    fs.appendFileSync(AUDIT, JSON.stringify({ ts: new Date().toISOString(), agent: AGENT(), action, ...detail }) + '\n');
  } catch { /* 审计失败不能影响主流程 */ }
}

function normalize(s) {
  return s.replace(/[\s，。、；：！？,.;:!?（）()\[\]"'“”‘’]/g, '').toLowerCase();
}

const policy = require(path.join(__dirname, 'policy.js'));

function policyOpts(cfg, existing) {
  const shapes = RULES.shapes || {};
  const ptr = RULES.pointer || {};
  return {
    maxLen: cfg.entry_max,
    shortFactMax: Number(cfg.short_fact_max != null ? cfg.short_fact_max : (shapes.short_fact_max || 80)),
    skillsRoot: path.join(ROOT, 'skills'),
    brainRoot: ROOT,
    pointerRoots: Array.isArray(ptr.roots) && ptr.roots.length ? ptr.roots : undefined,
    eventPatterns: Array.isArray(shapes.event_patterns) ? shapes.event_patterns : [],
    existingEntries: existing,
  };
}

function validate(text, cfg, existing, opts = {}) {
  if (!text || !text.trim()) die('empty', '内容为空');
  const t = text.trim();
  if (cpLen(t) > cfg.entry_max) {
    die('too_long', `单条 ${cpLen(t)} 字符，上限 ${cfg.entry_max}。正文请写进技能或正文文件，记忆只留索引`, { chars: cpLen(t), max: cfg.entry_max });
  }
  for (const re of FORBID) {
    if (re.test(t)) die('forbidden', `命中禁写模式 ${re}：疑似密钥，拒绝写入`);
  }
  // 三种合法形状（--force 可绕过策略，但绕不过密钥与预算）
  if (!opts.force) {
    const r = policy.checkPolicy(t, policyOpts(cfg, existing));
    if (!r.ok) {
      const hint = (r.suggestions || []).map((s) => s.action).join('/');
      die(r.reason, `${r.detail}${hint ? `｜可选：${hint}` : ''}`, { suggestions: r.suggestions || [] });
    }
  }
  const n = normalize(t);
  for (const e of existing) {
    const ne = normalize(e);
    if (ne === n || (Math.min(ne.length, n.length) >= 20 && (ne.startsWith(n) || n.startsWith(ne)))) {
      die('duplicate', '已存在相同或包含关系的条目，请用 replace', { existing: e.slice(0, 80) });
    }
  }
  const used = cpLen(existing.join(SEP));
  const after = used + (existing.length ? cpLen(SEP) : 0) + cpLen(t);
  // 容量门禁（2026-12-01）：不是等到 100% 才拒；到 refuse_ratio 就要求先腾挪。
  // archive 模式（旧行为）交给归档逻辑处理，不在这里拦。
  const ratio = Number(cfg.refuse_ratio != null ? cfg.refuse_ratio : 0.98);
  const capacityOn = opts.capacityGate !== false;
  if (capacityOn && !opts.force && cfg.char_limit && after > cfg.char_limit * ratio) {
    const pct = Math.round((after / cfg.char_limit) * 100);
    die('budget_ratio', `写入后 ${after}/${cfg.char_limit}（${pct}%），超过容量门禁 ${Math.round(ratio * 100)}%。先删/压缩，或用一个原子批量同时腾挪`, { after, limit: cfg.char_limit, ratio });
  }
  if (after > cfg.char_limit && !opts.allowOverflow) {
    die('budget', `写入后 ${after} 字符，超过上限 ${cfg.char_limit}。先删旧条目或把细节搬到正文文件`, { after, limit: cfg.char_limit });
  }
  return t;
}

// ---------------------------------------------------------------- 命令（返回对象，不打印）
function cmdStatus() {
  const out = { ok: true, root: ROOT, agent: AGENT(), rulesVersion: RULES.version, files: {}, lock: fs.existsSync(LOCK_DIR) };
  for (const [key, cfg] of Object.entries(RULES.files)) {
    const abs = path.join(ROOT, cfg.path);
    if (fs.existsSync(abs)) out.files[key] = usage(abs, cfg);
  }
  if (fs.existsSync(SCOPES_DIR)) {
    out.scopes = {};
    for (const f of fs.readdirSync(SCOPES_DIR)) {
      if (!f.endsWith('.md')) continue;
      const code = f.replace(/\.md$/, '');
      out.scopes[code] = usage(path.join(SCOPES_DIR, f), scopeCfg());
    }
  }
  const skillsDir = path.join(ROOT, 'skills');
  if (fs.existsSync(skillsDir)) out.skills = { dir: skillsDir };
  const recordsDir = path.join(ROOT, (RULES.records && RULES.records.dir) || 'memories/records');
  out.records = { dir: recordsDir, exists: fs.existsSync(recordsDir) };
  return out;
}

function cmdAppend(args) {
  const { key, cfg, abs } = resolveFile(args.file || 'MEMORY');
  if (cfg.writable === false) die('readonly', `${key} 是只读文件`);
  if ((key === 'MEMORY.md' || key === 'CONTRACT.md') && args.text && !args.force) {
    const leak = scopeLeak(args.text);
    if (leak) die('scope_leak', `「${leak}」是项目专属内容，请写 scope:<代号>（memories/scopes/<代号>.md）或项目 skill，不要进全局文件`);
  }
  if (args.text && !args.force) {
    const rg = routeGuard(key, args.text);
    if (rg) die(rg.error, rg.detail, rg.route);
  }
  acquireLock();
  try {
    const { entries } = readEntries(abs);
    // 跨 MEMORY/USER 查重
    if (!args.force && args.text) {
      const others = otherEntriesMap(key);
      const exact = exactDupAcross(others, args.text);
      if (exact) die('duplicate', `已存在于 ${exact.file}：${exact.entry.slice(0, 80)}`, { existing: exact.entry.slice(0, 80) });
      const dup = policy.findDuplicate(args.text, { ...others, [key]: entries });
      if (dup) {
        const hint = (dup.suggestions || []).map((s) => s.action).join('/');
        die(dup.reason, `${dup.detail}${hint ? `｜可选：${hint}` : ''}`, { suggestions: dup.suggestions || [] });
      }
    }
    let t;
    try {
      t = validate(args.text, cfg, entries, { force: !!args.force, allowOverflow: true, capacityGate: overflowPolicy(key) === 'refuse' });
    } catch (e) {
      const policyCodes = ['structured_content', 'too_many_points', 'domain_details', 'long_and_structured', 'dead_reference', 'dead_pointer', 'unindexed_detail', 'project_pileup', 'too_long', 'event_without_pointer'];
      if (policyCodes.includes(e.code)) {
        const pid = recordPending(key, args.text || '', e);
        e.extra = { ...(e.extra || {}), pending_id: pid, hints: ['force', 'drop'] };
      }
      throw e;
    }
    let kept = entries.concat([t]);
    let archived = [];
    if (kept.join(SEP).length > cfg.char_limit) {
      const r = archiveOldest(abs, cfg, entries, cpLen(t), key);
      kept = r.kept.concat([t]);
      archived = r.archived;
    }
    atomicWrite(abs, kept.join(SEP) + '\n');
    const u = usage(abs, cfg);
    audit('append', { file: key, chars: cpLen(t), total: u.chars, archived: archived.length });
    const hint = routeHint(key, t);
    if (hint) audit('route_hint', { file: key, layer: hint.layer, reason: hint.reason });
    const out = { ok: true, file: key, appended: cpLen(t), archived: archived.length, ...u };
    if (hint) out.route = hint;
    return out;
  } finally { releaseLock(); }
}

// ---------------------------------------------------------------- 归档（2026-11-29 重写）
// 对齐 Hermes：默认 refuse（拒绝 + 要求原子合并），不再自动 FIFO 淘汰。
// archive 模式仅为回滚兼容保留；落点统一到 MIS 的 L2（技能内、可检索、进周分类）。
function overflowPolicy(key) {
  const ov = RULES.overflow || {};
  const protect = Array.isArray(ov.protect) ? ov.protect : [];
  if (protect.includes(key)) return 'refuse';
  return String(ov.policy || 'refuse');
}

function archiveFileFor(key) {
  const files = (RULES.archive && RULES.archive.files) || {};
  if (files[key]) return path.join(ROOT, files[key]);
  const cfg = RULES.files[key];
  return path.join(path.dirname(path.join(ROOT, cfg.path)), 'archive', `${key.replace(/\.md$/, '')}-archive.md`);
}

function normalizeArchiveLine(s) {
  return String(s).replace(/^\[[^\]]*\]\s*/, '').replace(/\s+/g, '').trim();
}

function writeArchive(key, entries) {
  if (!entries.length) return 0;
  const file = archiveFileFor(key);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const dedupe = !(RULES.archive && RULES.archive.dedupe === false);
  const existing = new Set();
  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const n = normalizeArchiveLine(line);
      if (n) existing.add(n);
    }
  }
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const header = fs.existsSync(file) ? '' : `# ${key.replace(/\.md$/, '')} 归档\n\n从记忆主文件移出的旧条目；可检索、可 promote、进周分类。\n\n`;
  const out = [];
  let skipped = 0;
  for (const e of entries) {
    const n = normalizeArchiveLine(e);
    if (dedupe && existing.has(n)) { skipped += 1; continue; }
    existing.add(n);
    out.push(`[${stamp}] ${e}`);
  }
  if (out.length) fs.appendFileSync(file, header + out.join('\n') + '\n', 'utf8');
  if (skipped) audit('archive_skip', { file: key, duplicates: skipped });
  return out.length;
}

function overError(cfg, total) {
  const over = total - cfg.char_limit;
  return die('would_exceed',
    `写入后 ${total}/${cfg.char_limit} 字符，超出 ${over}；请先 remove/压缩 ≥${over} 字符，或用一个 operations 批次同时删除+新增（不再替你淘汰旧条目）`,
    { limit: cfg.char_limit, total, over, purge_at_least: over, actions: ['remove', 'compress', 'batch'] });
}

function archiveOldest(abs, cfg, entries, needChars, key) {
  const total = entries.length ? cpLen(entries.join(SEP)) + cpLen(SEP) + needChars : needChars;
  if (overflowPolicy(key) === 'refuse') overError(cfg, total);
  const rest = entries.slice();
  const archived = [];
  const room = () => cfg.char_limit - needChars - (rest.length ? cpLen(SEP) : 0);
  while (rest.length > 1 && cpLen(rest.join(SEP)) > room()) archived.push(rest.shift());
  if (!archived.length) {
    die('budget', `写入后超过上限 ${cfg.char_limit}，且单条新内容已占满预算。先删旧条目或把细节搬到正文文件`, { limit: cfg.char_limit });
  }
  const moved = writeArchive(key, archived);
  audit('archive', { file: key, moved });
  return { kept: rest, archived };
}

function archiveToFit(abs, cfg, entries, key, opts = {}) {
  const total = entries.length ? cpLen(entries.join(SEP)) : 0;
  if (total <= cfg.char_limit) return { kept: entries.slice(), archived: [] };
  if (overflowPolicy(key) === 'refuse' && !opts.allowArchive) overError(cfg, total);
  const rest = entries.slice();
  const archived = [];
  while (rest.length > 1 && cpLen(rest.join(SEP)) > cfg.char_limit) archived.push(rest.shift());
  if (cpLen(rest.join(SEP)) > cfg.char_limit) {
    die('budget', `单条内容已超过上限 ${cfg.char_limit}，无法通过归档腾出空间`, { limit: cfg.char_limit });
  }
  const moved = writeArchive(key, archived);
  if (moved) audit('archive', { file: key, moved });
  return { kept: rest, archived };
}

// ---------------------------------------------------------------- 写路由（只提示，不拦截）
function routeHint(key, text) {
  const mode = String((RULES.routing || {}).mode || 'off');
  if (mode === 'off') return null;
  let r = null;
  try { r = policy.route(text, key, RULES); } catch { return null; }
  if (!r) return null;
  const target = key === 'USER.md' ? 'user' : key === 'CONTRACT.md' ? 'contract' : key.startsWith('scopes/') ? 'scope' : 'memory';
  if (r.layer === target) return null;
  if (key === 'USER.md' && r.layer === 'skill') return null;  const tips = {
    user: '这是身份/口味画像，建议写 USER.md（只给 Hermes 注入）',
    contract: '这是协作契约（怎么干活），建议写 CONTRACT.md（两个宿主都注入）',
    memory: '这是环境事实，建议写进 MEMORY',
    skill: '这是项目细节，建议正文写进技能 references/，记忆只留一行索引',
    scope: '这是某个项目/实例的专属状态，建议写 scope:<代号>（memories/scopes/<代号>.md）或项目技能',
    cron: '这是定时/提醒类内容，建议建 cron/schedule 任务，不要写进记忆',
    todo: '这是进度/承诺类内容，建议写 todo-ledger，不要写进记忆',
    journal: '这是事件/流水类内容，建议写审计或 records 的 progress 段，记忆只留结论',
  };
  return { layer: r.layer, target: r.target, reason: r.reason, confidence: r.confidence, mode, tip: tips[r.layer] || '' };
}

// enforce 模式下：已知应归属 skill/scope/cron/todo/journal 的内容，拒绝写全局。
function routeGuard(key, text) {
  const mode = String((RULES.routing || {}).mode || 'off');
  if (mode !== 'enforce') return null;
  const hint = routeHint(key, text);
  if (!hint) return null;
  if (!['skill', 'scope'].includes(hint.layer)) return null;
  // 只硬拦明确的“项目/领域技能”清单；泛匹配（如 Git/Gitee、UTF-8、GUI）仍只提示。
  // 新项目要硬拦时，把它的 skill 名加入 rules.routing.enforce_targets。
  if (hint.layer === 'skill') {
    const enabled = new Set((RULES.routing || {}).enforce_targets || []);
    if (!enabled.has(hint.target)) return null;
  }
  return {
    ok: false,
    error: 'route_required',
    reason: 'route_required',
    detail: `这条内容应写 ${hint.layer}:${hint.target || ''}，不能写 ${key}；${hint.tip || ''}`,
    route: hint,
  };
}

// ------------------------------------------------------------------ check (查询式)
function cmdCheck(args) {
  const text = String(args.text || '').trim();
  const { key, cfg, abs } = resolveFile(args.file || 'MEMORY');
  if (!text) return { ok: false, reason: 'empty', detail: '内容为空' };
  if (key === 'MEMORY.md' || key === 'CONTRACT.md') {
    const leak = scopeLeak(text);
    if (leak) return { ok: false, reason: 'scope_leak', detail: `「${leak}」是项目专属内容，请写 scope:<代号> 或项目 skill` };
  }
  for (const re of FORBID) {
    if (re.test(text)) return { ok: false, reason: 'forbidden', detail: '命中禁写模式：疑似密钥' };
  }
  const entries = readEntries(abs).entries;
  const others = otherEntriesMap(key);
  // 精确/前缀重复（与 append 同口径）
  const n = normalize(text);
  for (const e of [...entries, ...Object.values(others).flat()]) {
    const ne = normalize(e);
    if (!ne) continue;
    if (ne === n || (Math.min(ne.length, n.length) >= 20 && (ne.startsWith(n) || n.startsWith(ne)))) {
      return { ok: false, reason: 'duplicate', detail: `已有相同或包含关系的条目：${e.slice(0, 80)}`, suggestions: [{ action: 'merge', hint: '用 replace 更新原条目' }] };
    }
  }
  const dup = policy.findDuplicate(text, { ...others, [key]: entries });
  if (dup) return dup;
  const pol = policy.checkPolicy(text, policyOpts(cfg, entries));
  if (!pol.ok) return pol;
  const out = { ok: true, shape: pol.shape, chars: cpLen(text), limit: cfg.char_limit, entries: entries.length };
  const hint = routeHint(key, text);
  if (hint) out.route = hint;
  return out;
}

// ---------------------------------------------------------------- 原子批量（2026-11-24 新增）
// 一次调用内完成「读 → 逐条在内存里校验 → 全部通过才落盘」，任何一条失败则整批不改。
function cmdApplyOps(args) {
  const { key, cfg, abs } = resolveFile(args.file || 'MEMORY');
  if (cfg.writable === false) die('readonly', `${key} 是只读文件`);
  let ops = [];
  try {
    const raw = args.ops_file ? fs.readFileSync(String(args.ops_file), 'utf8') : (args.ops_json || '[]');
    ops = Array.isArray(args.ops) ? args.ops : JSON.parse(raw);
  } catch {
    die('bad_ops', 'ops 不是合法 JSON 数组（--ops_json 或 --ops_file）');
  }
  if (!Array.isArray(ops) || ops.length === 0) die('bad_ops', 'ops 为空');
  const others = otherEntriesMap(key);

  acquireLock();
  try {
    let working = readEntries(abs).entries;
    const plan = [];
    for (let idx = 0; idx < ops.length; idx++) {
      const op = ops[idx] || {};
      const action = String(op.action || '').toLowerCase();
      const text = String(op.facts != null ? op.facts : op.content != null ? op.content : '').trim();
      const oldText = String(op.old_text || '');
      const at = `第 ${idx + 1} 个操作（${action || '?'}）`;
      try {
        if (action === 'add') {
          if (!text) die('empty', `${at}：缺 facts`);
          if ((key === 'MEMORY.md' || key === 'CONTRACT.md') && !op.force && !args.force) {
            const leak = scopeLeak(text);
            if (leak) die('scope_leak', `${at}：「${leak}」是项目专属内容，写 scope:<代号> 或项目 skill`);
          }
          if (!op.force && !args.force) {
            const rg = routeGuard(key, text);
            if (rg) die(rg.error, `${at}：${rg.detail}`, rg.route);
          }
          if (!op.force && !args.force) {
            const exact = exactDupAcross(others, text);
            if (exact) die('duplicate', `${at}：已存在于 ${exact.file}：${exact.entry.slice(0, 60)}`);
            const dup = policy.findDuplicate(text, { ...others, [key]: working });
            if (dup) die(dup.reason, `${at}：${dup.detail}`, { suggestions: dup.suggestions || [] });
          }
          working = working.concat([validate(text, cfg, working, { force: !!(op.force || args.force), capacityGate: overflowPolicy(key) === 'refuse' })]);
          plan.push(action);
        } else if (action === 'remove') {
          if (!oldText) die('missing_match', `${at}：缺 old_text`);
          const next = working.filter((e) => !e.includes(oldText));
          if (next.length === working.length) die('not_found', `${at}：没有包含「${oldText}」的条目`);
          working = next;
          plan.push(action);
        } else if (action === 'replace') {
          if (!oldText) die('missing_match', `${at}：缺 old_text`);
          if (!text) die('empty', `${at}：缺 facts`);
          if ((key === 'MEMORY.md' || key === 'CONTRACT.md') && !op.force && !args.force) {
            const leak = scopeLeak(text);
            if (leak) die('scope_leak', `${at}：「${leak}」是项目专属内容，写 scope:<代号> 或项目 skill`);
          }
          if (!op.force && !args.force) {
            const rg = routeGuard(key, text);
            if (rg) die(rg.error, `${at}：${rg.detail}`, rg.route);
          }
          const pos = working.findIndex((e) => e.includes(oldText));
          if (pos < 0) die('not_found', `${at}：没有包含「${oldText}」的条目`);
          const rest = working.filter((_, i) => i !== pos);
          working = rest.slice(0, pos).concat([validate(text, cfg, rest, { force: !!(op.force || args.force), capacityGate: overflowPolicy(key) === 'refuse' })], rest.slice(pos));
          plan.push(action);
        } else {
          die('unknown_action', `${at}：未知动作「${action}」（应为 add/replace/remove）`);
        }
      } catch (e) {
        const policyCodes = ['structured_content', 'domain_details', 'dead_reference', 'dead_pointer', 'unindexed_detail', 'project_pileup', 'too_long', 'event_without_pointer'];
        if (policyCodes.includes(e.code)) {
          const pid = recordPending(key, text || oldText || '', e);
          e.extra = { ...(e.extra || {}), pending_id: pid, hints: ['force', 'drop'] };
        }
        e.message = `整批未写入（0/${ops.length}）— ${e.message}`;
        throw e;
      }
    }
    const fitted = archiveToFit(abs, cfg, working, key);
    atomicWrite(abs, fitted.kept.join(SEP) + '\n');
    const u = usage(abs, cfg);
    audit('apply_ops', { file: key, ops: plan.length, total: u.chars, archived: fitted.archived.length });
    const hints = [];
    for (const op of ops) {
      const txt = String(op && (op.facts != null ? op.facts : op.content != null ? op.content : '')).trim();
      const h = txt ? routeHint(key, txt) : null;
      if (h) { hints.push(h); audit('route_hint', { file: key, layer: h.layer, reason: h.reason }); }
    }
    const out = { ok: true, file: key, applied: plan.length, archived: fitted.archived.length, ...u };
    if (hints.length) out.route = hints;
    return out;
  } finally { releaseLock(); }
}

// ---------------------------------------------------------------- pending violations
function pendingPath() { return path.join(ROOT, '.brain', 'pending.json'); }

function readPending() {
  try { return JSON.parse(fs.readFileSync(pendingPath(), 'utf8')); } catch { return []; }
}

function writePending(arr) {
  fs.mkdirSync(path.dirname(pendingPath()), { recursive: true });
  fs.writeFileSync(pendingPath(), JSON.stringify(arr, null, 2), 'utf8');
}

function recordPending(key, text, err) {
  const arr = readPending();
  const id = arr.reduce((m, x) => Math.max(m, x.id || 0), 0) + 1;
  arr.push({ id, ts: new Date().toISOString(), file: key, text, reason: err.code || 'policy', detail: (err.message || '').slice(0, 300), status: 'pending' });
  writePending(arr);
  return id;
}

function cmdPending() {
  const arr = readPending().filter((x) => x.status === 'pending');
  return { ok: true, count: arr.length, pending: arr.map((x) => ({ id: x.id, file: x.file, reason: x.reason, text: (x.text || '').slice(0, 80), detail: (x.detail || '').slice(0, 120) })) };
}

function cmdResolve(args) {
  const id = Number(args.id);
  if (!id) die('missing_id', '要 --id 指定 pending 编号');
  const choice = (args.choice || '').toLowerCase();
  if (!['force', 'drop'].includes(choice)) die('bad_choice', '--choice 只能是 force 或 drop');
  const arr = readPending();
  const item = arr.find((x) => x.id === id && x.status === 'pending');
  if (!item) die('not_found', `没有编号 ${id} 的待处理违规`);
  if (choice === 'drop') {
    item.status = 'dropped';
    writePending(arr);
    audit('resolve_drop', { file: item.file, id });
    return { ok: true, id, resolved: 'dropped' };
  }
  acquireLock();
  try {
    const { key, cfg, abs } = resolveFile(item.file.replace('.md', ''));
    const { entries } = readEntries(abs);
    const t = validate(item.text, cfg, entries, { force: true, allowOverflow: true });
    const r = archiveToFit(abs, cfg, entries.concat([t]), key, { allowArchive: true });
    atomicWrite(abs, r.kept.join(SEP) + '\n');
    item.status = 'resolved';
    writePending(arr);
    audit('resolve_force', { file: key, id, archived: r.archived.length });
    return { ok: true, id, resolved: 'forced', archived: r.archived.length, ...usage(abs, cfg) };
  } finally { releaseLock(); }
}

function cmdReplace(args) {
  const { key, cfg, abs } = resolveFile(args.file || 'MEMORY');
  if (cfg.writable === false) die('readonly', `${key} 是只读文件`);
  if (!args.match) die('missing_match', '要 --match 指定被替换的条目');
  acquireLock();
  try {
    const { entries } = readEntries(abs);
    const idx = entries.findIndex((e) => e.includes(args.match));
    if (idx < 0) die('not_found', `没有包含「${args.match}」的条目`);
    const rest = entries.filter((_, i) => i !== idx);
    // 2026-11-24：replace 也要跨文件查重（排除被替换的旧条），与 append 同口径
    if (!args.force && args.text) {
      const otherKey = key === 'USER.md' ? 'MEMORY.md' : 'USER.md';
      const otherCfg = RULES.files[otherKey];
      const otherEntries = otherCfg ? readEntries(path.join(ROOT, otherCfg.path)).entries : [];
      const dup = policy.findDuplicate(args.text, { [key]: rest, [otherKey]: otherEntries }, args.match);
      if (dup) die(dup.reason, dup.detail, { suggestions: dup.suggestions || [] });
    }
    const t = validate(args.text, cfg, rest, { force: !!args.force, allowOverflow: true, capacityGate: overflowPolicy(key) === 'refuse' });
    const replaced = entries.slice(0, idx).concat([t], entries.slice(idx + 1));
    const fitted = archiveToFit(abs, cfg, replaced, key);
    atomicWrite(abs, fitted.kept.join(SEP) + '\n');
    const u = usage(abs, cfg);
    audit('replace', { file: key, match: args.match.slice(0, 40), total: u.chars, archived: fitted.archived.length });
    return { ok: true, file: key, replaced: idx, archived: fitted.archived.length, ...u };
  } finally { releaseLock(); }
}

function cmdRemove(args) {
  const { key, cfg, abs } = resolveFile(args.file || 'MEMORY');
  if (cfg.writable === false) die('readonly', `${key} 是只读文件`);
  if (!args.match) die('missing_match', '要 --match 指定要删除的条目');
  acquireLock();
  try {
    const { entries } = readEntries(abs);
    const kept = entries.filter((e) => !e.includes(args.match));
    if (kept.length === entries.length) die('not_found', `没有包含「${args.match}」的条目`);
    atomicWrite(abs, kept.join(SEP) + '\n');
    const u = usage(abs, cfg);
    audit('remove', { file: key, match: args.match.slice(0, 40), removed: entries.length - kept.length, total: u.chars });
    return { ok: true, file: key, removed: entries.length - kept.length, ...u };
  } finally { releaseLock(); }
}

function cmdList(args) {
  const { key, abs } = resolveFile(args.file || 'MEMORY');
  return { ok: true, file: key, entries: readEntries(abs).entries };
}

function walk(dir, out = [], depth = 0) {
  if (depth > 6) return out;
  for (const name of fs.readdirSync(dir)) {
    if (name.startsWith('.') || name === 'node_modules') continue;
    const p = path.join(dir, name);
    let st;
    try { st = fs.lstatSync(p); } catch { continue; }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) walk(p, out, depth + 1);
    else if (st.isFile() && /\.(md|yaml|yml|json|txt)$/.test(name)) out.push(p);
  }
  return out;
}

function cmdSearch(args) {
  if (!args.query) die('missing_query', '要 --query 指定关键词');
  const limit = Number(args.limit || 10);
  const q = args.query.toLowerCase();
  const files = [];
  for (const cfg of Object.values(RULES.files)) {
    const abs = path.join(ROOT, cfg.path);
    if (fs.existsSync(abs)) files.push(abs);
  }
  if (fs.existsSync(SCOPES_DIR)) walk(SCOPES_DIR, files);
  walk(path.join(ROOT, 'skills'), files);
  const recordsDir = path.join(ROOT, (RULES.records && RULES.records.dir) || 'memories/records');
  if (fs.existsSync(recordsDir)) walk(recordsDir, files);
  const hits = [];
  for (const f of files) {
    let text;
    try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    if (!text.toLowerCase().includes(q)) continue;
    text.split(/\r?\n/).forEach((line, i) => {
      if (line.toLowerCase().includes(q)) {
        hits.push({ file: path.relative(ROOT, f), line: i + 1, text: line.trim().slice(0, 300) });
      }
    });
    if (hits.length >= limit * 4) break;
  }
  return { ok: true, query: args.query, total: hits.length, hits: hits.slice(0, limit) };
}

// ---------------------------------------------------------------- 审计补记（只追加）
function cmdAudit(args) {
  const action = String(args.action || 'note');
  const resolved = args.file ? resolveFile(args.file) : { key: undefined };
  const file = resolved.key;
  const detail = { file, chars: Number(args.chars || 0) };
  // total 缺省时按磁盘现状算：宿主侧（Hermes memory 工具）写完再补记，doctor 靠它判断「有没有未经 brain 的改动」
  if (args.total !== undefined) detail.total = Number(args.total);
  else if (resolved.abs && fs.existsSync(resolved.abs)) {
    detail.total = usage(resolved.abs, resolved.cfg).chars;
  }
  if (args.note) detail.note = String(args.note).slice(0, 200);
  audit(action, detail);
  return { ok: true, action, file, agent: AGENT(), total: detail.total };
}

// ---------------------------------------------------------------- doctor（体检，只读）
function lastAuditTotal(fileKey) {
  try {
    const lines = fs.readFileSync(AUDIT, 'utf8').split(/\r?\n/).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      let r; try { r = JSON.parse(lines[i]); } catch { continue; }
      if (r.file === fileKey && typeof r.total === 'number') return r.total;
    }
  } catch {}
  return null;
}

async function cmdDoctor(args) {
  // 默认自动分诊（只在真的有 scope_leak 时才调 LLM，最多 8 条）；--no-classify 关闭
  // 注意 parseArgs 把连字符参数存成 'no-classify'，两种写法都认（2026-12-01）
  const classifyWanted = !(args && (args.no_classify || args['no-classify']));
  const leaks = [];
  const issues = [];
  const add = (level, check, detail) => issues.push({ level, check, detail });
  const recordsDir = path.join(ROOT, (RULES.records && RULES.records.dir) || 'memories/records');
  const soft = Number((RULES.limits && RULES.limits.skill_soft_chars) || 15000);
  const hard = Number((RULES.limits && RULES.limits.skill_hard_chars) || 20000);

  // 1) 未记账改写：文件当前长度 vs 最后一条带 total 的审计
  for (const [key, cfg] of Object.entries(RULES.files)) {
    const abs = path.join(ROOT, cfg.path);
    if (!fs.existsSync(abs)) continue;
    const u = usage(abs, cfg);
    const last = lastAuditTotal(key);
    if (last !== null && last !== u.chars) {
      add('warn', 'unaudited_write', `${key} 当前 ${u.chars} 字符，最后一条审计记录是 ${last} — 期间有未经 brain.js 的修改`);
    }
  }

  // 2) 索引形状：逐条按现行规则判定
  for (const [key, cfg] of Object.entries(RULES.files)) {
    if (cfg.writable === false) continue;
    const abs = path.join(ROOT, cfg.path);
    if (!fs.existsSync(abs)) continue;
    const { entries } = readEntries(abs);
    const others = otherEntriesMap(key);
    const otherEntries = Object.values(others).flat();
    entries.forEach((e, i) => {
      const r = policy.checkPolicy(e, policyOpts(cfg, entries.filter((_, j) => j !== i).concat(otherEntries)));
      if (!r.ok && !['duplicate', 'duplicate_topic', 'similar_entry'].includes(r.reason)) {
        add('warn', 'index_shape', `${key} 第 ${i + 1} 条 ${r.reason}：${e.slice(0, 60)}`);
      }
    });
  }

  // 2b) 作用域泄漏：全局文件里出现项目专属内容（写闸之外的存量检查）
  for (const key of ['MEMORY.md', 'CONTRACT.md']) {
    const cfg = RULES.files[key];
    const abs = cfg ? path.join(ROOT, cfg.path) : null;
    if (!abs || !fs.existsSync(abs)) continue;
    readEntries(abs).entries.forEach((e, i) => {
      const hit = scopeLeak(e);
      if (hit) {
        add('warn', 'scope_leak', `${key} 第 ${i + 1} 条含「${hit}」：应移到 scope:${hit} 或项目 skill`);
        leaks.push({ file: key.replace(/\.md$/, ''), entry: e, hit });
      }
    });
  }
  // 2c) 可选：被拦的存量条目交给 LLM 分诊（默认会跑，最多 8 条；--no-classify 关闭）
  // 注意：cron/工具路径应显式传 --no-classify，否则 scope_leak 会触发 LLM 计费。
  if (classifyWanted && leaks.length) {
    const triage = [];
    for (const f of leaks.slice(0, 8)) {
      triage.push({ file: f.file, entry: f.entry.slice(0, 120), result: await cmdClassify({ file: f.file, reason: 'scope_leak', text: f.entry }) });
    }
    issues.push({ level: 'info', check: 'classify', detail: triage });
  }

  // 3) 孤儿正文：records 下的文件没有任何记忆条目/技能引用
  if (fs.existsSync(recordsDir)) {
    const corpus = [];
    for (const cfg of Object.values(RULES.files)) {
      const abs = path.join(ROOT, cfg.path);
      if (fs.existsSync(abs)) corpus.push(fs.readFileSync(abs, 'utf8'));
    }
    for (const f of walk(recordsDir)) {
      const rel = path.relative(ROOT, f).replace(/\\/g, '/');
      // README / 下划线开头的文件是目录说明，不是正文，不参与孤儿检查
      if (/^(README|readme)\.md$/.test(path.basename(f)) || path.basename(f).startsWith('_')) continue;
      if (!corpus.some((c) => c.includes(rel))) add('warn', 'orphan_body', `没有索引指向：${rel}`);
    }
  }

  // 4) 技能体量
  const skillsRoot = path.join(ROOT, 'skills');
  if (fs.existsSync(skillsRoot)) {
    for (const f of walk(skillsRoot)) {
      if (path.basename(f) !== 'SKILL.md') continue;
      const size = cpLen(fs.readFileSync(f, 'utf8'));
      if (size > hard) add('error', 'skill_size', `${path.relative(ROOT, f)} ${size} 字符，超过硬线 ${hard}`);
      else if (size > soft) add('warn', 'skill_size', `${path.relative(ROOT, f)} ${size} 字符，超过软线 ${soft}`);
    }
  }

  // 5) 容量：不是等到 100% 才报警（2026-12-01）
  for (const [key, cfg] of Object.entries(RULES.files)) {
    if (cfg.writable === false) continue;
    const abs = path.join(ROOT, cfg.path);
    if (!fs.existsSync(abs)) continue;
    const u = usage(abs, cfg);
    const r = cfg.char_limit ? u.chars / cfg.char_limit : 0;
    const warnR = Number(cfg.warn_ratio != null ? cfg.warn_ratio : 0.85);
    const errR = Number(cfg.error_ratio != null ? cfg.error_ratio : 0.95);
    const pct = Math.round(r * 100);
    if (r > errR) add('error', 'capacity', `${key} ${u.chars}/${cfg.char_limit}（${pct}%），超过 error_ratio ${Math.round(errR * 100)}%`);
    else if (r > warnR) add('warn', 'capacity', `${key} ${u.chars}/${cfg.char_limit}（${pct}%），超过 warn_ratio ${Math.round(warnR * 100)}%`);
  }
  // 5b) 作用域容量
  if (fs.existsSync(SCOPES_DIR)) {
    const lim = Number(SCOPES.char_limit || 1000);
    for (const f of fs.readdirSync(SCOPES_DIR)) {
      if (!f.endsWith('.md')) continue;
      const n = cpLen(readEntries(path.join(SCOPES_DIR, f)).entries.join(SEP));
      if (lim && n / lim > 0.85) add('warn', 'scope_capacity', `${f} ${n}/${lim}（${Math.round((n / lim) * 100)}%）`);
    }
  }

  // 6) 技能目录体量（name+description 近似；两宿主实际格式略不同）
  try {
    const catalog = skillCatalog(500);
    const total = catalog.reduce((s, x) => s + cpLen(x.name) + 2 + cpLen(x.desc) + 1, 0);
    const cSoft = Number((RULES.limits && RULES.limits.catalog_soft_chars) || 12000);
    const cHard = Number((RULES.limits && RULES.limits.catalog_hard_chars) || 24000);
    const top = catalog.slice().sort((a, b) => cpLen(b.desc) - cpLen(a.desc)).slice(0, 5)
      .map((x) => `${x.name}:${cpLen(x.desc)}`).join('，');
    issues.push({
      level: total > cHard ? 'error' : total > cSoft ? 'warn' : 'info',
      check: 'catalog',
      detail: `技能目录 ${catalog.length} 条 ≈${total} 字符（soft=${cSoft}/hard=${cHard}）；最长描述：${top}`,
    });
  } catch { /* 目录读失败不影响其它检查 */ }

  // 7) records 使用量
  try {
    const corpus = [];
    for (const cfg of Object.values(RULES.files)) {
      const abs = path.join(ROOT, cfg.path);
      if (fs.existsSync(abs)) corpus.push(fs.readFileSync(abs, 'utf8'));
    }
    if (fs.existsSync(SCOPES_DIR)) {
      for (const f of fs.readdirSync(SCOPES_DIR)) {
        if (f.endsWith('.md')) corpus.push(fs.readFileSync(path.join(SCOPES_DIR, f), 'utf8'));
      }
    }
    const n = corpus.join('\n').split('\n').filter((l) => /memories[\/\\]records[\/\\]/.test(l)).length;
    issues.push({ level: 'info', check: 'records', detail: `指向 memories/records 的条目：${n}` });
  } catch { /* ignore */ }

  // 7b) cron/schedule 登记表（Phase 3）
  try {
    const reg = path.join(ROOT, '.brain', 'registry', 'cron.json');
    if (!fs.existsSync(reg)) {
      add('warn', 'cron_registry', '没有定时任务登记表：ops/cron-registry.py 没跑过');
    } else {
      const ageH = (Date.now() - fs.statSync(reg).mtimeMs) / 3600000;
      if (ageH > 48) {
        add('warn', 'cron_registry', `定时任务登记表 ${ageH.toFixed(1)}h 未更新（>48h）`);
      } else {
        const j = JSON.parse(fs.readFileSync(reg, 'utf8'));
        issues.push({ level: 'info', check: 'cron_registry', detail: `定时任务 ${j.count || 0} 个（更新于 ${j.updated_at || '?'}）` });
      }
    }
  } catch { /* ignore */ }

  // 8) 体检新鲜度：由宿主中立调度（cron）写 doctor-last.json
  try {
    const rep = path.join(ROOT, '.brain', 'reports', 'doctor-last.json');
    const staleH = Number((RULES.limits && RULES.limits.doctor_stale_hours) || 36);
    if (!fs.existsSync(rep)) add('warn', 'doctor_stale', `没有 ${path.relative(ROOT, rep)}：没有调度在跑 doctor`);
    else {
      const ageH = (Date.now() - fs.statSync(rep).mtimeMs) / 3600000;
      if (ageH > staleH) add('warn', 'doctor_stale', `上次 doctor ${ageH.toFixed(1)} 小时前（>${staleH}h）`);
    }
  } catch { /* ignore */ }

  return {
    ok: !issues.some((i) => i.level === 'error'),
    counts: { error: issues.filter((i) => i.level === 'error').length, warn: issues.filter((i) => i.level === 'warn').length },
    issues,
  };
}

// ---------------------------------------------------------------- 入口
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
      out[k] = v;
    } else out._.push(a);
  }
  return out;
}

function cmdScope() {
  const code = activeScope();
  const pathAbs = code ? scopeFile(code) : null;
  return { ok: true, scope: code, file: pathAbs && fs.existsSync(pathAbs) ? path.relative(ROOT, pathAbs) : null };
}

// ---------------------------------------------------------------- classify（拦截后的 LLM 分诊）
// 设计与提示词见 .brain/prompts/classify.md；凭据只从环境变量取，brain 不存 key。
function skillCatalog(maxDesc = 70) {
  const out = [];
  const cap = Number(maxDesc) > 0 ? Number(maxDesc) : 70;
  const skillsDir = path.join(ROOT, 'skills');
  const scan = (dir, depth) => {
    let items = [];
    try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const it of items) {
      if (!it.isDirectory() || it.name.startsWith('.') || it.name.startsWith('_')) continue;
      const abs = path.join(dir, it.name);
      const skillFile = path.join(abs, 'SKILL.md');
      if (fs.existsSync(skillFile)) {
        let desc = '';
        try {
          const head = fs.readFileSync(skillFile, 'utf8').slice(0, 1000);
          const m = head.match(/^description:\s*(.+)$/m);
          desc = m ? m[1].trim().replace(/^["']|["']$/g, '').slice(0, cap) : '';
        } catch { /* 缺描述不影响候选 */ }
        out.push({ name: it.name, desc });
      } else if (depth > 0) scan(abs, depth - 1);
    }
  };
  scan(skillsDir, 1);
  return out;
}

function rankCandidates(text, catalog, limit = 6) {
  const grams = (s) => {
    const out = new Set();
    const clean = String(s || '');
    for (let i = 0; i < clean.length - 1; i++) {
      const g = clean.slice(i, i + 2);
      if (/[\u4e00-\u9fa5]{2}/.test(g) || /[A-Za-z0-9_-]{2,}/.test(g)) out.add(g.toLowerCase());
    }
    return out;
  };
  const hay = grams(text);
  const low = String(text).toLowerCase();
  const nameScore = (name) => {
    const n = String(name).toLowerCase();
    if (n && low.includes(n)) return 6;
    const parts = n.split(/[-_]/).filter((p) => p.length >= 3);
    return parts.some((p) => low.includes(p)) ? 3 : 0;
  };
  const ranked = catalog
    .map((s) => {
      const own = grams(s.desc);
      let overlap = 0;
      for (const g of own) if (hay.has(g)) overlap++;
      return { ...s, score: nameScore(s.name) + overlap };
    })
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  const useful = ranked.filter((s) => s.score > 0).slice(0, limit);
  // 一个都对不上时给极少量兜底候选，避免把 8 个不相关技能塞进 prompt
  return useful.length ? useful : ranked.slice(0, 3);
}

function _readKeyFile() {
  const candidates = [
    process.env.BRAIN_LLM_KEY_FILE,
    path.join(ROOT, '.brain', 'secrets', 'llm.key'),
    path.join(ROOT, '.brain', 'llm.key'),
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      const v = fs.readFileSync(p, 'utf8').trim();
      if (v) return v;
    } catch { /* try next */ }
  }
  return '';
}

function llmSettings() {
  const cfg = (RULES.llm || {});
  const key = process.env[cfg.api_key_env || 'BRAIN_LLM_KEY'] || process.env.DEEPSEEK_API_KEY || _readKeyFile() || '';
  return {
    base_url: (process.env.BRAIN_LLM_BASE_URL || cfg.base_url || 'https://api.deepseek.com/v1').replace(/\/$/, ''),
    model: process.env.BRAIN_LLM_MODEL || cfg.model || 'deepseek-flash',
    key,
    timeout_ms: Number(cfg.timeout_ms || 20000),
    max_tokens: Number(cfg.max_tokens || 700),
  };
}

function loadPrompt() {
  const abs = path.join(ROOT, '.brain', 'prompts', 'classify.md');
  const raw = fs.readFileSync(abs, 'utf8');
  const sys = raw.split('## System')[1].split('## Few-shot')[0].trim();
  return { system: sys, template: raw.split('## User')[1].trim() };
}

function llmChat(settings, system, user) {
  return new Promise((resolve, reject) => {
    const url = new URL(`${settings.base_url}/chat/completions`);
    const body = JSON.stringify({
      model: settings.model,
      temperature: 0,
      max_tokens: settings.max_tokens,
      response_format: { type: 'json_object' },
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    });
    const lib = url.protocol === 'http:' ? require('http') : require('https');
    const req = lib.request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${settings.key}` },
      timeout: settings.timeout_ms,
    }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => {
        try {
          const data = JSON.parse(buf);
          if (data.error) return reject(new Error(data.error.message || 'llm_error'));
          resolve(String(data.choices?.[0]?.message?.content || ''));
        } catch (e) { reject(new Error(`bad_response: ${buf.slice(0, 120)}`)); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function cmdClassify(args) {
  const text = String(args.text || '').trim();
  if (!text) return { ok: false, reason: 'empty', detail: '缺少 --text' };
  const settings = llmSettings();
  if (!settings.key) {
    return { ok: false, reason: 'llm_not_configured', detail: '未设置 BRAIN_LLM_KEY（或 DEEPSEEK_API_KEY）' };
  }
  const fileKey = args.file ? resolveFile(args.file).key : 'MEMORY.md';
  const cfg = RULES.files[fileKey] || {};
  const catalog = skillCatalog();
  const skills = rankCandidates(text, catalog).map((s) => s.name);
  const scopes = registeredKeys();
  const payload = {
    file: fileKey,
    reason: String(args.reason || 'unknown'),
    text: text.slice(0, 400),
    candidates: { skills, scopes: scopes.slice(0, 40) },
    limits: { entry_max: Number(cfg.entry_max || 150), char_limit: Number(cfg.char_limit || 2200) },
  };
  const { system, template } = loadPrompt();
  const user = template.replace('{{PAYLOAD}}', JSON.stringify(payload, null, 0));
  let raw;
  try {
    raw = await llmChat(settings, system, user);
  } catch (e) {
    return { ok: false, reason: 'llm_error', detail: String(e.message || e) };
  }
  let parsed;
  try { parsed = JSON.parse(raw.trim().replace(/^```(?:json)?|```$/g, '').trim()); }
  catch { return { ok: false, reason: 'bad_json', detail: raw.slice(0, 200) }; }
  const decision = String(parsed.decision || '').trim();
  const target = String(parsed.target || '').trim();
  const allowed = new Set(['skill', 'skill_new', 'scope', 'contract', 'user', 'memory', 'drop', 'journal', 'todo', 'cron', 'docs']);
  const problems = [];
  if (!allowed.has(decision)) problems.push(`decision 非法：${decision}`);
  if ((decision === 'skill' || decision === 'skill_new') && !target) problems.push('缺 target');
  if (decision === 'skill' && target && !skills.includes(target)) problems.push(`target 不在候选里：${target}`);
  if (decision === 'scope' && target && !scopes.includes(target)) problems.push(`scope 未登记：${target}`);
  if (decision !== 'drop' && !parsed.index_line && decision !== 'skill') problems.push('缺 index_line');
  return {
    ok: problems.length === 0,
    decision, target,
    index_line: parsed.index_line || null,
    why: String(parsed.why || '').slice(0, 80),
    confidence: Number(parsed.confidence || 0),
    model: settings.model,
    candidates: skills,
    ...(problems.length ? { reason: 'invalid_output', detail: problems.join('；') } : {}),
  };
}

const API = {
  classify: cmdClassify,
  // 只跑作用域判据，供一致性用例（conformance/scope.jsonl）与调试对齐用
  scopecheck: (args) => ({ ok: true, leak: scopeLeak(String(args.text || '')) }),
  routeGuard,
  scope: cmdScope,
  activeScope,
  scopeFile,
  status: cmdStatus,
  check: cmdCheck,
  append: cmdAppend,
  applyOps: cmdApplyOps,
  replace: cmdReplace,
  remove: cmdRemove,
  list: cmdList,
  search: cmdSearch,
  pending: cmdPending,
  resolve: cmdResolve,
  audit: cmdAudit,
doctor: cmdDoctor,
  root: ROOT,
  rules: RULES,
};

module.exports = API;

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  if (args.agent) process.env.BRAIN_AGENT = String(args.agent);
  const cmd = args._[0] || 'status';
  (async () => {
    if (!API[cmd]) die('unknown_command', `未知命令 ${cmd}`);
    const result = await API[cmd](args);
    console.log(JSON.stringify(result, null, 2));
    if (cmd === 'doctor' && result && result.ok === false) process.exitCode = 2;
  })().catch((e) => {
    const payload = { ok: false, reason: e.code || 'exception', error: e.code || 'exception', detail: e.message, message: e.message, ...(e.extra || {}) };
    console.log(JSON.stringify(payload, null, 2));
    process.exit(1);
  });
}
