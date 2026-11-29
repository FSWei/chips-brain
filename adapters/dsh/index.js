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

export const name = 'chips-brain-memory';
export const inject = ['memory'];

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
      return {
        ok: false,
        message: `[chips-brain] ${e.code || 'error'}: ${e.message}${pending}`,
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
        '不要用 write/edit 直接改 memories/ 或 skills/。',
      ...parts,
    ].join('\n\n');
  },
};

export function apply(ctx) {
  ctx.effect(() => ctx.memory.registerProvider(provider), 'chips-brain.memory-provider');
}
