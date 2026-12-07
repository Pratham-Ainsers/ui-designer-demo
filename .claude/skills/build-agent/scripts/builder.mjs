// builder.mjs: deterministic CLI for the build-agent skill (blueprint 001-agent-builder, §8.1).
// Node.js >= 18 ES module. Imports: `yaml` from ./node_modules/yaml; otherwise only Node built-ins.
// Every subcommand prints exactly one JSON object (keys sorted, always with builder_version).
// Exit codes: 0 = ok, 1 = check failed, 2 = usage or internal error (output has an `error` key).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BUILDER_VERSION = "1.0.0";

const WIN = process.platform === 'win32';
const ROOT = path.resolve(process.env.CLAUDE_PROJECT_DIR || process.cwd());
const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.dirname(SCRIPTS_DIR);
const TEMPLATES_DIR = path.join(SKILL_DIR, 'templates');
const AB_DIR = path.join(ROOT, '.agent-builder');
const SESSION_FILE = path.join(AB_DIR, 'session.json');
const SANDBOX_DIR = path.join(AB_DIR, 'sandbox');
const NODE_MODULES_REL = '.claude/skills/build-agent/scripts/node_modules';
const ANSWER_HOOK_REL = '.claude/skills/build-agent/scripts/answer-hook.mjs';

const SECRET_PATTERNS = [
  /AKIA[0-9A-Z]{16}/,
  /gh[pousr]_[A-Za-z0-9]{36,}/,
  /github_pat_[A-Za-z0-9_]{22,}/,
  /xox[abpr]-[A-Za-z0-9-]{10,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /sk-[A-Za-z0-9]{20,}/,
  /(api[_-]?key|token|secret|password)\s*["']?\s*[:=]\s*["']?(?!\$\{)[A-Za-z0-9_\-\/+]{16,}/i,
];

const DOCS_PAGES = [
  { key: 'skills', url: 'https://code.claude.com/docs/en/skills.md' },
  { key: 'sub-agents', url: 'https://code.claude.com/docs/en/sub-agents.md' },
  { key: 'hooks', url: 'https://code.claude.com/docs/en/hooks.md' },
  { key: 'settings', url: 'https://code.claude.com/docs/en/settings.md' },
  { key: 'permissions', url: 'https://code.claude.com/docs/en/permissions.md' },
  { key: 'mcp', url: 'https://code.claude.com/docs/en/mcp.md' },
];

const REQUIRED_HEADINGS = [
  '## 1. Summary',
  '## 2. User stories & acceptance scenarios',
  '## 3. Functional requirements',
  '## 4. Non-functional requirements',
  '## 5. Success criteria',
  '## 6. SDLC integration',
  '## 7. Pack architecture',
  '## 8. Component specifications',
  '## 9. Permissions & safety model',
  '## 10. Error handling & edge cases',
  '## 11. Evaluation plan',
  '## 12. Traceability matrix',
  '## 13. Assumptions log',
  '## 14. Clarifications',
  '## 15. Out of scope',
  '## 16. Builder instructions',
  '## 17. Glossary',
];

const SDLC_PHASES = ['specify', 'clarify', 'plan', 'tasks', 'implement', 'review', 'release', 'ops'];

// ---------------------------------------------------------------------------------------------
// Output helpers

class UsageError extends Error {}

function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v).sort()) o[k] = sortKeys(v[k]);
    return o;
  }
  return v;
}

function out(obj, code = 0) {
  const o = { ...obj, builder_version: BUILDER_VERSION };
  process.stdout.write(JSON.stringify(sortKeys(o), null, 2) + '\n');
  process.exitCode = code;
}

function fwd(p) { return String(p).replace(/\\/g, '/'); }
function norm(p) { const r = path.resolve(p); return WIN ? r.toLowerCase() : r; }
function samePath(a, b) { return norm(a) === norm(b); }

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function sha256File(file) {
  try { return sha256(fs.readFileSync(file)); } catch { return null; }
}

function nowIso() { return new Date().toISOString(); }

function parseArgs(argv) {
  const pos = [];
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const nx = argv[i + 1];
      if (nx !== undefined && !nx.startsWith('--')) { opts[k] = nx; i++; } else { opts[k] = true; }
    } else {
      pos.push(a);
    }
  }
  return { pos, opts };
}

let YAML = null;
async function loadYaml() {
  if (YAML) return YAML;
  try {
    YAML = await import('yaml');
  } catch (e) {
    throw new UsageError('yaml is not installed: run npm install in .claude/skills/build-agent/scripts');
  }
  return YAML;
}

// ---------------------------------------------------------------------------------------------
// Blueprint parsing

function readText(file) { return fs.readFileSync(file, 'utf8').replace(/\r\n?/g, '\n'); }

function unq(s) {
  const t = String(s ?? '').trim();
  if (/^`[^`]*`$/.test(t)) return t.slice(1, -1);
  return t;
}

function refId(s) { return unq(String(s ?? '')).replace(/^§/, '').trim(); }

function splitRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
}

const SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;

function parseBlueprintText(text) {
  const lines = text.split('\n');
  const bp = { text, lines };

  // Frontmatter
  bp.fmText = null;
  bp.fmEnd = -1;
  if (lines[0] === '---') {
    for (let i = 1; i < lines.length; i++) {
      if (lines[i] === '---') { bp.fmEnd = i; break; }
    }
    if (bp.fmEnd > 0) bp.fmText = lines.slice(1, bp.fmEnd).join('\n');
  }

  // Code fences
  const inCode = new Array(lines.length).fill(false);
  const blocks = [];
  let open = null;
  for (let i = bp.fmEnd + 1; i < lines.length; i++) {
    const m = /^(\s*)(`{3,}|~{3,})(.*)$/.exec(lines[i]);
    if (!open) {
      if (m) {
        open = { start: i, indent: m[1].length, ch: m[2][0], len: m[2].length, info: m[3].trim() };
        inCode[i] = true;
      }
    } else {
      inCode[i] = true;
      if (m && m[2][0] === open.ch && m[2].length >= open.len && m[3].trim() === '') {
        const body = lines.slice(open.start + 1, i).map((l) => {
          let k = 0;
          while (k < open.indent && k < l.length && (l[k] === ' ' || l[k] === '\t')) k++;
          return l.slice(k);
        });
        blocks.push({ start: open.start, end: i, info: open.info, content: body.join('\n') });
        open = null;
      }
    }
  }
  if (bp.fmEnd > 0) for (let i = 0; i <= bp.fmEnd; i++) inCode[i] = true;
  bp.inCode = inCode;
  bp.blocks = blocks;

  // Sections and subsections
  bp.sections = [];
  bp.subsections = [];
  for (let i = 0; i < lines.length; i++) {
    if (inCode[i]) continue;
    const m = /^## (\d+)\. /.exec(lines[i]);
    if (m) bp.sections.push({ id: m[1], heading: lines[i], start: i, end: lines.length });
  }
  for (let k = 0; k < bp.sections.length - 1; k++) bp.sections[k].end = bp.sections[k + 1].start;
  for (let i = 0; i < lines.length; i++) {
    if (inCode[i]) continue;
    if (/^### /.test(lines[i])) {
      const m = /^### (\d+(?:\.\d+)+)\b/.exec(lines[i]);
      bp.subsections.push({ id: m ? m[1] : null, heading: lines[i], title: lines[i].slice(4).trim(), start: i, end: lines.length });
    }
  }
  for (const sub of bp.subsections) {
    for (let j = sub.start + 1; j < lines.length; j++) {
      if (inCode[j]) continue;
      if (/^#{1,3} /.test(lines[j])) { sub.end = j; break; }
    }
  }
  return bp;
}

function sectionById(bp, id) { return bp.sections.find((s) => s.id === id) || null; }
function subsectionById(bp, id) { return bp.subsections.find((s) => s.id === id) || null; }
function rangeOfId(bp, id) {
  if (!id) return null;
  if (id.includes('.')) return subsectionById(bp, id);
  return sectionById(bp, id);
}
function textOfRange(bp, r) { return bp.lines.slice(r.start, r.end).join('\n'); }
function textOfId(bp, id) { const r = rangeOfId(bp, id); return r ? textOfRange(bp, r) : null; }
function topOf(id) { return String(id).split('.')[0]; }

function containerIdOfLine(bp, i) {
  let best = null;
  for (const sub of bp.subsections) {
    if (sub.id && i >= sub.start && i < sub.end) {
      if (!best || sub.start > best.start) best = sub;
    }
  }
  if (best) return best.id;
  const sec = bp.sections.find((s) => i >= s.start && i < s.end);
  return sec ? sec.id : null;
}

function idContains(outer, inner) {
  if (!outer || !inner) return false;
  return inner === outer || inner.startsWith(outer + '.');
}

function tablesIn(bp, start, end) {
  const tables = [];
  let i = start;
  while (i < end) {
    if (!bp.inCode[i] && /^\s*\|/.test(bp.lines[i]) && i + 1 < end && SEP_RE.test(bp.lines[i + 1])) {
      let label = '';
      for (let j = i - 1; j >= start; j--) { if (bp.lines[j].trim() !== '') { label = bp.lines[j]; break; } }
      const header = splitRow(bp.lines[i]);
      const rows = [];
      let j = i + 2;
      while (j < end && !bp.inCode[j] && /^\s*\|/.test(bp.lines[j])) { rows.push(splitRow(bp.lines[j])); j++; }
      tables.push({ start: i, end: j, label, header, rows });
      i = j;
    } else {
      i++;
    }
  }
  return tables;
}

function colIndex(header, name) {
  const n = name.toLowerCase();
  return header.findIndex((h) => unq(h).toLowerCase() === n);
}

function stripOutsideCode(bp) {
  // Text outside fenced code blocks and inline code spans.
  const res = [];
  for (let i = 0; i < bp.lines.length; i++) {
    if (bp.inCode[i]) continue;
    res.push(bp.lines[i].replace(/(`+)[^`]*?\1/g, ''));
  }
  return res.join('\n');
}

async function loadBlueprint(bpArg) {
  if (!bpArg || bpArg === true) throw new UsageError('missing blueprint path');
  const abs = path.resolve(process.cwd(), String(bpArg));
  if (!fs.existsSync(abs)) throw new UsageError(`blueprint not found: ${fwd(bpArg)}`);
  const Y = await loadYaml();
  const bp = parseBlueprintText(readText(abs));
  bp.abs = abs;
  bp.arg = String(bpArg);
  bp.rel = path.isAbsolute(String(bpArg)) ? fwd(path.relative(ROOT, abs)) : fwd(String(bpArg)).replace(/^\.\//, '');
  bp.dirAbs = path.dirname(abs);
  bp.dirRel = fwd(path.dirname(bp.rel));
  bp.fm = null;
  bp.fmError = null;
  if (bp.fmText !== null) {
    try { bp.fm = Y.parse(bp.fmText); } catch (e) { bp.fmError = e.message; }
  } else {
    bp.fmError = 'no frontmatter';
  }

  // §7 component inventory
  bp.components = [];
  const s7 = sectionById(bp, '7');
  if (s7) {
    for (const t of tablesIn(bp, s7.start, s7.end)) {
      const ti = colIndex(t.header, 'Type');
      const ni = colIndex(t.header, 'Name');
      const pi = colIndex(t.header, 'Path');
      if (ti < 0 || ni < 0 || pi < 0) continue;
      for (const r of t.rows) bp.components.push({ type: unq(r[ti]), name: unq(r[ni]), path: unq(r[pi]) });
      break;
    }
  }

  // §16 files table
  bp.files16 = null;
  const s16 = sectionById(bp, '16');
  if (s16) {
    for (const t of tablesIn(bp, s16.start, s16.end)) {
      if (!/Files to create or modify/.test(t.label)) continue;
      const pi = colIndex(t.header, 'Path');
      const ai = colIndex(t.header, 'Action');
      const si = colIndex(t.header, 'Source');
      if (pi < 0 || ai < 0 || si < 0) continue;
      bp.files16 = t.rows.map((r) => ({ path: unq(r[pi]), action: unq(r[ai]), source: unq(r[si]) }));
      break;
    }
  }

  // Exact blocks
  bp.exact = [];
  for (const b of bp.blocks) {
    let prev = '';
    for (let j = b.start - 1; j >= 0; j--) { if (bp.lines[j].trim() !== '') { prev = bp.lines[j]; break; } }
    if (!/\((exact|verbatim)/.test(prev)) continue;
    const section = containerIdOfLine(bp, b.start);
    let kind = 'text';
    if (b.content.startsWith('---')) kind = 'frontmatter';
    else if (/^json/i.test(b.info) || isJsonObject(b.content)) kind = 'json';
    bp.exact.push({ ...b, section, kind, label: prev.trim(), line: b.start + 1 });
  }
  return bp;
}

function isJsonObject(s) {
  try { const v = JSON.parse(s); return v !== null && typeof v === 'object'; } catch { return false; }
}

function fileScope(p) { return String(p).startsWith('~/') ? 'user' : 'project'; }

function componentOfFile(bp, fp) {
  const exact = bp.components.find((c) => c.path === fp);
  if (exact) return exact;
  return bp.components.find((c) => c.type === 'skill' && /\/SKILL\.md$/.test(c.path)
    && fp.startsWith(c.path.slice(0, c.path.length - 'SKILL.md'.length))) || null;
}

function sourceOfPath(bp, p) {
  const row = (bp.files16 || []).find((r) => r.path === p);
  return row ? refId(row.source) : null;
}

function componentOfSection(bp, id) {
  return bp.components.find((c) => sourceOfPath(bp, c.path) === id) || null;
}

function realPath(p) {
  const s = String(p);
  if (s.startsWith('~/')) return path.join(os.homedir(), s.slice(2));
  return path.resolve(ROOT, s);
}

function sandboxPath(S, p) {
  const s = String(p);
  if (s.startsWith('~/')) return path.join(S, '.claude', s.replace(/^~\/\.claude\//, ''));
  return path.join(S, s);
}

function pathUnderRoot(root, p) {
  // User-scope files: <dir>/.claude/… when <dir> is not the project root, ~/.claude/… when it is.
  const s = String(p);
  if (s.startsWith('~/')) {
    if (samePath(root, ROOT)) return path.join(os.homedir(), s.slice(2));
    return path.join(root, '.claude', s.replace(/^~\/\.claude\//, ''));
  }
  return path.join(root, s);
}

function frontmatterOfFileText(t) {
  const lines = t.split('\n');
  if (lines[0] !== '---') return null;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === '---') return { block: lines.slice(0, i + 1).join('\n'), inner: lines.slice(1, i).join('\n') };
  }
  return null;
}

function requirementDefs(bp) {
  // FR-### / NFR-### defined in §3 and §4 as "- **ID**: …" bullets, with their full text.
  const defs = new Map();
  for (const id of ['3', '4']) {
    const sec = sectionById(bp, id);
    if (!sec) continue;
    for (let i = sec.start; i < sec.end; i++) {
      if (bp.inCode[i]) continue;
      const m = /^(\s*)- \*\*(N?FR-\d{3})\*\*/.exec(bp.lines[i]);
      if (!m) continue;
      const indent = m[1].length;
      const buf = [bp.lines[i]];
      let j = i + 1;
      while (j < sec.end) {
        const l = bp.lines[j];
        if (l.trim() === '') {
          let k = j + 1;
          while (k < sec.end && bp.lines[k].trim() === '') k++;
          if (k < sec.end && leadingWs(bp.lines[k]) > indent) { buf.push(l); j++; continue; }
          break;
        }
        if (leadingWs(l) > indent) { buf.push(l); j++; continue; }
        break;
      }
      defs.set(m[2], buf.join('\n'));
    }
  }
  return defs;
}

function leadingWs(l) { const m = /^\s*/.exec(l); return m ? m[0].length : 0; }

function traceRows(bp) {
  const sec = sectionById(bp, '12');
  if (!sec) return [];
  for (const t of tablesIn(bp, sec.start, sec.end)) {
    const ri = colIndex(t.header, 'Requirement');
    const ci = colIndex(t.header, 'Component(s)');
    const ti = colIndex(t.header, 'Test(s)');
    if (ri < 0 || ci < 0 || ti < 0) continue;
    return t.rows.map((r) => ({ req: unq(r[ri]), components: r[ci] || '', tests: r[ti] || '' }));
  }
  return [];
}

// ---------------------------------------------------------------------------------------------
// Trigger test grammar

function parseAssertion(cell) {
  const s = String(cell ?? '').trim();
  const idx = s.indexOf(' — ');
  const a = idx >= 0 ? s.slice(0, idx) : s;
  let m = /^(TRIGGERS|NOT) (skill|agent):([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(a);
  if (m) {
    const kind = `${m[1] === 'TRIGGERS' ? 'triggers' : 'not'}-${m[2]}`;
    return { assertion: a, kind, target: m[3] };
  }
  m = /^DENIED bash:(\S.*)$/.exec(a);
  if (m) return { assertion: a, kind: 'denied-bash', target: m[1].trim() };
  return null;
}

function stripPrompt(p) {
  const t = String(p ?? '').trim();
  if (t.length >= 2 && ((t[0] === '`' && t[t.length - 1] === '`') || (t[0] === '"' && t[t.length - 1] === '"'))) {
    return t.slice(1, -1);
  }
  return t;
}

function extractTests(bp) {
  const res = { trigger: [], scenario: [], errors: [] };
  const sec = sectionById(bp, '11');
  if (!sec) { res.errors.push({ id: '§11', problem: 'section 11 not found' }); return res; }
  const trig = bp.subsections.find((s) => s.start >= sec.start && s.start < sec.end && /^Trigger tests\b/.test(s.title));
  const scen = bp.subsections.find((s) => s.start >= sec.start && s.start < sec.end && /^Scenario tests\b/.test(s.title));
  if (!trig) {
    res.errors.push({ id: '§11', problem: 'no "Trigger tests" subsection' });
  } else {
    const t = tablesIn(bp, trig.start, trig.end)[0];
    if (!t) res.errors.push({ id: '§11', problem: 'no table under "Trigger tests"' });
    else {
      const ii = colIndex(t.header, 'ID');
      const pi = colIndex(t.header, 'Prompt');
      const ei = colIndex(t.header, 'Expected');
      if (ii < 0 || pi < 0 || ei < 0) res.errors.push({ id: '§11', problem: 'trigger table needs columns ID, Prompt, Expected' });
      else {
        for (const r of t.rows) {
          const id = unq(r[ii]);
          const parsed = parseAssertion(r[ei]);
          if (!parsed) { res.errors.push({ id, problem: `Expected cell doesn't parse with the trigger test grammar: ${r[ei]}` }); continue; }
          res.trigger.push({ id, prompt: stripPrompt(r[pi]), assertion: parsed.assertion, kind: parsed.kind, target: parsed.target });
        }
      }
    }
  }
  if (!scen) {
    res.errors.push({ id: '§11', problem: 'no "Scenario tests" subsection' });
  } else {
    const t = tablesIn(bp, scen.start, scen.end)[0];
    if (!t) res.errors.push({ id: '§11', problem: 'no table under "Scenario tests"' });
    else for (const r of t.rows) res.scenario.push({ id: unq(r[0]), setup: r[1] ?? '', action: r[2] ?? '', expected: r[3] ?? '' });
  }
  return res;
}

// ---------------------------------------------------------------------------------------------
// Secret scan

function scanText(text, fileLabel) {
  const findings = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, idx) => {
    for (const re of SECRET_PATTERNS) {
      const m = re.exec(line);
      if (m) {
        findings.push({ file: fileLabel, line: idx + 1, masked: m[0].slice(0, 4) + '…' });
        break;
      }
    }
  });
  return findings;
}

function scanFiles(root, files) {
  const findings = [];
  for (const f of files) {
    const abs = pathUnderRoot(root, f);
    let text;
    try { text = fs.readFileSync(abs, 'utf8'); } catch { continue; }
    findings.push(...scanText(text, fwd(f)));
  }
  return findings;
}

// ---------------------------------------------------------------------------------------------
// Validation V-01…V-17

async function validate(bp) {
  const errors = [];
  const add = (id, section, problem, why) => errors.push({ id, section, problem, why_blocks: why });
  const fm = bp.fm || {};

  // V-01
  const p = fwd(bp.rel);
  const m = /^blueprints\/([0-9]{3})-[a-z0-9-]+\/blueprint\.md$/.exec(p);
  if (!m) add('V-01', 'frontmatter', `The path ${p} doesn't match blueprints/NNN-slug/blueprint.md.`, 'The Builder only builds blueprints at blueprints/NNN-slug/blueprint.md.');
  else if (String(fm.blueprint_id) !== m[1]) add('V-01', 'frontmatter', `The folder number ${m[1]} doesn't equal blueprint_id "${fm.blueprint_id}".`, 'The blueprint and its folder must identify the same pack.');

  // V-02
  if (bp.fmError || !bp.fm || typeof bp.fm !== 'object') {
    add('V-02', 'frontmatter', `The frontmatter doesn't parse as YAML: ${bp.fmError || 'not a mapping'}.`, 'Without frontmatter the Builder can\'t read the components or status.');
  }

  // V-03
  if (fm.blueprint_schema_version !== 2) add('V-03', 'frontmatter', `blueprint_schema_version is ${JSON.stringify(fm.blueprint_schema_version ?? null)}, not 2.`, 'The Builder accepts only schema v2 blueprints.');

  // V-04
  if (fm.status !== 'approved') add('V-04', 'frontmatter', `status is ${JSON.stringify(fm.status ?? null)}, not approved.`, 'Only approved blueprints are built.');

  // V-05
  const outside = stripOutsideCode(bp);
  if (fm.open_questions !== 0) add('V-05', 'frontmatter', `open_questions is ${JSON.stringify(fm.open_questions ?? null)}, not 0.`, 'Open questions mean the spec isn\'t final.');
  if (/\[NEEDS[ ]CLARIFICATION/.test(outside)) add('V-05', 'any', 'An open-question marker remains outside code.', 'Open questions mean the spec isn\'t final.');

  // V-06
  if (fm.high_risk_assumptions_unconfirmed !== 0) add('V-06', 'frontmatter', `high_risk_assumptions_unconfirmed is ${JSON.stringify(fm.high_risk_assumptions_unconfirmed ?? null)}, not 0.`, 'Unconfirmed high-risk assumptions would be built as guesses.');
  const s13 = sectionById(bp, '13');
  if (s13) {
    for (const t of tablesIn(bp, s13.start, s13.end)) {
      const ri = colIndex(t.header, 'Risk');
      const ci = colIndex(t.header, 'Confirmed');
      if (ri < 0 || ci < 0) continue;
      for (const r of t.rows) {
        if (unq(r[ri]) === 'H' && !/^Y/.test(unq(r[ci]))) add('V-06', '§13', `High-risk assumption ${unq(r[0])} isn't confirmed.`, 'Unconfirmed high-risk assumptions would be built as guesses.');
      }
    }
  }

  // V-07
  const found = [];
  for (let i = 0; i < bp.lines.length; i++) {
    if (bp.inCode[i]) continue;
    if (/^## \d+\. /.test(bp.lines[i])) found.push(bp.lines[i].trimEnd());
  }
  if (JSON.stringify(found) !== JSON.stringify(REQUIRED_HEADINGS)) {
    const missing = REQUIRED_HEADINGS.filter((h) => !found.includes(h));
    add('V-07', 'structure', missing.length ? `Missing or renamed headings: ${missing.join('; ')}.` : 'The 17 required headings are not in the required order.', 'The Builder locates every part of the spec by these headings.');
  }

  // V-08
  if (/<!--\s*(architect-state|guide:)/.test(outside)) add('V-08', 'any', 'An architect-state or guide: HTML comment remains outside code.', 'Leftover drafting state means the blueprint isn\'t final.');

  // V-09
  const fmComps = Array.isArray(fm.components) ? fm.components : [];
  if (!Array.isArray(fm.components)) add('V-09', 'frontmatter', 'components is missing or not a list.', 'The Builder builds exactly the listed components.');
  for (const c of fmComps) {
    if (!c || !c.type || !c.name || !c.path) { add('V-09', 'frontmatter', `A components entry lacks type, name or path: ${JSON.stringify(c)}.`, 'The Builder builds exactly the listed components.'); continue; }
    if (!bp.components.some((x) => x.name === c.name && x.path === c.path)) add('V-09', '§7', `Component ${c.name} (${c.path}) isn't in the §7 inventory with the same name and path.`, 'The frontmatter and §7 must describe the same pack.');
  }

  // V-10
  if (!bp.files16) {
    add('V-10', '§16', 'No "Files to create or modify" table.', 'The Builder only writes the files this table lists.');
  } else {
    for (const c of fmComps) {
      if (c && c.path && !bp.files16.some((r) => r.path === c.path)) add('V-10', '§16', `Component path ${c.path} isn't in the "Files to create or modify" table.`, 'Every component must have a file to build.');
    }
    for (const r of bp.files16) {
      if (!/create|merge/.test(r.action)) add('V-10', '§16', `Action "${r.action}" for ${r.path} contains neither create nor merge.`, 'The Builder only creates or merges files.');
      const sid = refId(r.source);
      if (!rangeOfId(bp, sid)) add('V-10', '§16', `Source "${r.source}" for ${r.path} doesn't name an existing section.`, 'Each file must be generated from a known section.');
      if (!componentOfFile(bp, r.path)) add('V-10', '§16', `${r.path} doesn't belong to any §7 component.`, 'Every file must belong to a component.');
    }
  }

  // V-11
  const defs = requirementDefs(bp);
  const rows = traceRows(bp);
  const ext = extractTests(bp);
  const knownIds = new Set([...ext.trigger.map((t) => t.id), ...ext.scenario.map((t) => t.id)]);
  // IDs present in §11 tables even when the Expected cell doesn't parse
  const s11 = sectionById(bp, '11');
  if (s11) for (const t of tablesIn(bp, s11.start, s11.end)) for (const r of t.rows) knownIds.add(unq(r[0]));
  for (const id of defs.keys()) {
    if (!rows.some((r) => r.req === id)) add('V-11', '§12', `${id} has no §12 row.`, 'Every requirement must be traceable to a test.');
  }
  for (const r of rows) {
    for (const tok of r.tests.split(';').map((x) => x.trim()).filter((x) => x !== '')) {
      if (!(/^(TT-\d+|ST-\d+|golden)\b/.test(tok) || /^manual: .+ → .+/.test(tok))) add('V-11', '§12', `Test token "${tok}" for ${r.req} isn't TT-n, ST-n, golden or "manual: … → …".`, 'The Builder can\'t run or list an unrecognised test.');
    }
    const cellIds = r.tests.match(/\b(TT|ST)-\d+\b/g) || [];
    for (const tid of cellIds) if (!knownIds.has(tid)) add('V-11', '§12', `${tid} (for ${r.req}) doesn't exist in §11.`, 'A referenced test must be defined.');
  }

  // V-12
  for (const c of fmComps) {
    if (!c || !c.path) continue;
    const sid = sourceOfPath(bp, c.path);
    if (!sid) continue;
    if (!bp.exact.some((b) => idContains(sid, b.section))) add('V-12', `§${sid}`, `§${sid}, the source of ${c.path}, contains no exact block.`, 'A component file needs an exact block to verify against.');
  }

  // V-13
  for (const e of ext.errors) {
    if (/Expected cell/.test(e.problem)) add('V-13', '§11', `${e.id}: ${e.problem}`, 'The Builder can\'t judge a trigger test it can\'t parse.');
  }
  if (ext.errors.some((e) => e.id === '§11')) for (const e of ext.errors.filter((x) => x.id === '§11')) add('V-13', '§11', e.problem, 'The Builder can\'t run trigger tests it can\'t find.');

  // V-14
  for (const c of bp.components.filter((x) => x.type === 'skill')) {
    const fmBlock = exactFrontmatterOf(bp, c);
    if (fmBlock && /^disable-model-invocation:\s*true\s*$/m.test(fmBlock.content)) continue;
    const pos = ext.trigger.filter((t) => t.kind === 'triggers-skill' && t.target === c.name).length;
    const neg = ext.trigger.filter((t) => t.kind === 'not-skill' && t.target === c.name).length;
    if (pos < 10 || neg < 10) add('V-14', '§8 §11', `Auto-invocable skill ${c.name} has ${pos} TRIGGERS and ${neg} NOT trigger tests; at least 10 of each are required.`, 'The skill\'s description can\'t be evaluated without a full trigger eval set.');
  }

  // V-15
  const s16 = sectionById(bp, '16');
  const s16text = s16 ? textOfRange(bp, s16) : '';
  if (!/^#{2,6}\s*Do-not-invent rules/m.test(s16text) && !/\*\*Do-not-invent rules/.test(s16text)) add('V-15', '§16', 'No "Do-not-invent rules" heading or bold label.', 'The Builder needs the explicit no-guessing rules.');

  // V-16
  const sec = scanText(bp.text, bp.rel);
  for (const f of sec) add('V-16', 'any', `Possible secret on line ${f.line}: ${f.masked}`, 'Blueprints must never contain secret values; use ${VAR_NAME} references.');

  // V-17
  if (!SDLC_PHASES.includes(fm.sdlc_phase)) add('V-17', 'frontmatter', `sdlc_phase is ${JSON.stringify(fm.sdlc_phase ?? null)}, not one of ${SDLC_PHASES.join(', ')}.`, 'The Builder only builds Agentic SDLC agent packs.');
  const s6 = sectionById(bp, '6');
  let skp = false;
  let upi = false;
  if (s6) {
    for (const t of tablesIn(bp, s6.start, s6.end)) {
      for (const r of t.rows) {
        if (unq(r[0]) === 'Spec Kit phase' && (r[1] || '').trim() !== '') skp = true;
        if (unq(r[0]) === 'Upstream inputs' && (r[1] || '').trim() !== '') upi = true;
      }
    }
  }
  if (!skp) add('V-17', '§6', 'The §6 table has no non-empty "Spec Kit phase" row.', 'The Builder only builds Agentic SDLC agent packs.');
  if (!upi) add('V-17', '§6', 'The §6 table has no non-empty "Upstream inputs" row.', 'The Builder only builds Agentic SDLC agent packs.');

  return errors;
}

function exactFrontmatterOf(bp, comp) {
  const sid = sourceOfPath(bp, comp.path);
  if (!sid) return null;
  return bp.exact.find((b) => b.kind === 'frontmatter' && b.section === sid) || null;
}

// ---------------------------------------------------------------------------------------------
// Docs check

async function docsCheck(bp) {
  const Y = await loadYaml();
  const cacheDir = path.join(AB_DIR, 'docs-cache');
  const sources = {};
  const fetched = {};
  const texts = {};
  for (const pg of DOCS_PAGES) {
    let text = null;
    try {
      const res = await fetch(pg.url, { signal: AbortSignal.timeout(20000) });
      if (res.ok) text = await res.text();
    } catch { text = null; }
    const cacheFile = path.join(cacheDir, `${pg.key}.md`);
    if (text !== null) {
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(cacheFile, text);
      sources[pg.key] = 'live';
      fetched[pg.key] = nowIso();
      texts[pg.key] = text;
    } else if (fs.existsSync(cacheFile)) {
      sources[pg.key] = 'cache';
      fetched[pg.key] = fs.statSync(cacheFile).mtime.toISOString();
      texts[pg.key] = fs.readFileSync(cacheFile, 'utf8');
    } else {
      sources[pg.key] = 'none';
      fetched[pg.key] = null;
      texts[pg.key] = null;
    }
  }

  // Collect names used in §8 exact blocks
  const names = [];
  const push = (page, name, what, comp, section) => names.push({ page, name: String(name), what, comp, section });
  const collectHooks = (hooks, comp, section) => {
    if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return;
    for (const [ev, groups] of Object.entries(hooks)) {
      push('hooks', ev, 'hook event', comp, section);
      if (!Array.isArray(groups)) continue;
      for (const g of groups) {
        if (!g || typeof g !== 'object') continue;
        for (const k of Object.keys(g)) push('hooks', k, 'matcher group key', comp, section);
        if (Array.isArray(g.hooks)) for (const h of g.hooks) if (h && typeof h === 'object') for (const k of Object.keys(h)) push('hooks', k, 'hook handler key', comp, section);
      }
    }
  };
  for (const b of bp.exact) {
    if (topOf(b.section || '') !== '8') continue;
    const comp = componentOfSection(bp, b.section);
    const compLabel = comp ? `${comp.type} ${comp.name}` : `§${b.section}`;
    if (b.kind === 'frontmatter') {
      if (!comp) continue;
      const fmInfo = frontmatterOfFileText(b.content);
      let data;
      try { data = Y.parse(fmInfo ? fmInfo.inner : ''); } catch { continue; }
      if (!data || typeof data !== 'object') continue;
      const page = comp.type === 'skill' ? 'skills' : comp.type === 'subagent' ? 'sub-agents' : null;
      if (page) for (const k of Object.keys(data)) push(page, k, 'frontmatter key', compLabel, b.section);
      collectHooks(data.hooks, compLabel, b.section);
    } else if (b.kind === 'json') {
      let data;
      try { data = JSON.parse(b.content); } catch { continue; }
      if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
      const isSettings = (comp && comp.type === 'settings') || (comp && /settings(\.local)?\.json$/.test(comp.path));
      if (isSettings) {
        for (const k of Object.keys(data)) push('settings', k, 'settings key', compLabel, b.section);
        if (data.permissions && typeof data.permissions === 'object') for (const k of Object.keys(data.permissions)) push('permissions', k, 'permissions key', compLabel, b.section);
        collectHooks(data.hooks, compLabel, b.section);
      }
      const servers = data.mcpServers && typeof data.mcpServers === 'object' ? data.mcpServers
        : (comp && comp.type === 'mcp' ? data : null);
      if (servers) for (const entry of Object.values(servers)) if (entry && typeof entry === 'object') for (const k of Object.keys(entry)) push('mcp', k, 'MCP server key', compLabel, b.section);
    }
  }

  const errors = [];
  const seen = new Set();
  for (const n of names) {
    const key = `${n.page}|${n.name}|${n.comp}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const text = texts[n.page];
    if (text === null) continue; // unchecked (source none)
    if (text.includes('`' + n.name + '`') || text.includes(n.name + ':') || text.includes('"' + n.name + '"')) continue;
    const url = DOCS_PAGES.find((x) => x.key === n.page).url;
    errors.push({
      id: 'DOCS',
      section: `§${n.section}`,
      problem: `The ${n.what} "${n.name}" of ${n.comp} doesn't appear in the ${n.page} docs page (${url}).`,
      why_blocks: 'The Builder can\'t confirm that current Claude Code supports this name, so building it would be a guess.',
    });
  }
  return { ok: errors.length === 0, sources, fetched, errors };
}

// ---------------------------------------------------------------------------------------------
// Session

function readSession() {
  try { return JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8')); } catch { return null; }
}
function requireSession() {
  const s = readSession();
  if (!s) throw new UsageError('no agent-builder session: run session init first');
  return s;
}
function writeSession(s) {
  fs.mkdirSync(AB_DIR, { recursive: true });
  fs.writeFileSync(SESSION_FILE, JSON.stringify(sortKeys(s), null, 2) + '\n');
}

// ---------------------------------------------------------------------------------------------
// Manifest

function computeManifest(bp) {
  const sections = {};
  for (const s of bp.sections) sections[s.id] = sha256(textOfRange(bp, s));
  const mfFile = path.join(bp.dirAbs, 'build-manifest.json');
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(mfFile, 'utf8')); } catch { prev = null; }
  const files = (bp.files16 || []).map((r) => {
    const h = sha256File(realPath(r.path));
    const srcTop = topOf(refId(r.source));
    let action;
    if (h === null) action = 'create';
    else if (prev && prev.files && prev.sections && prev.files[r.path] === h && prev.sections[srcTop] === sections[srcTop]) action = 'skip';
    else if (/merge/.test(r.action)) action = 'merge';
    else action = 'overwrite';
    const comp = componentOfFile(bp, r.path);
    return { path: r.path, scope: fileScope(r.path), action, source: r.source, component: comp ? comp.name : null };
  });
  const changed = Object.keys(sections)
    .sort((a, b) => Number(a) - Number(b))
    .filter((n) => !prev || !prev.sections || prev.sections[n] !== sections[n]);
  return { sections, files, changed_sections: changed, unchanged: files.length > 0 && files.every((f) => f.action === 'skip'), mfFile };
}

// ---------------------------------------------------------------------------------------------
// Diff (line-based unified diff, LCS, 3 lines of context)

function splitLines(t) {
  if (t === null || t === undefined || t === '') return [];
  const s = String(t).replace(/\r\n/g, '\n');
  const arr = s.split('\n');
  if (arr[arr.length - 1] === '') arr.pop();
  return arr;
}

function unifiedDiff(oldText, newText, oldName, newName) {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  if (a.length > 5000 || b.length > 5000) return `(file too large to diff: ${a.length} → ${b.length} lines)`;
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const A = a.slice(pre, a.length - suf);
  const B = b.slice(pre, b.length - suf);
  const n = A.length;
  const m = B.length;
  const W = m + 1;
  const dp = new Uint16Array((n + 1) * (m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * W + j] = A[i] === B[j] ? dp[(i + 1) * W + j + 1] + 1 : Math.max(dp[(i + 1) * W + j], dp[i * W + j + 1]);
    }
  }
  const ops = [];
  for (let k = 0; k < pre; k++) ops.push([' ', a[k]]);
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { ops.push([' ', A[i]]); i++; j++; }
    else if (dp[(i + 1) * W + j] >= dp[i * W + j + 1]) { ops.push(['-', A[i]]); i++; }
    else { ops.push(['+', B[j]]); j++; }
  }
  while (i < n) { ops.push(['-', A[i]]); i++; }
  while (j < m) { ops.push(['+', B[j]]); j++; }
  for (let k = a.length - suf; k < a.length; k++) ops.push([' ', a[k]]);

  if (!ops.some((o) => o[0] !== ' ')) return '';
  const C = 3;
  const hunks = [];
  let oldLine = 1;
  let newLine = 1;
  const pos = ops.map((o) => {
    const p = { o, oldLine, newLine };
    if (o[0] !== '+') oldLine++;
    if (o[0] !== '-') newLine++;
    return p;
  });
  let idx = 0;
  while (idx < pos.length) {
    if (pos[idx].o[0] === ' ') { idx++; continue; }
    let start = Math.max(0, idx - C);
    let end = idx;
    while (true) {
      let k = end;
      while (k < pos.length && pos[k].o[0] !== ' ') k++;
      let nextChange = k;
      while (nextChange < pos.length && pos[nextChange].o[0] === ' ') nextChange++;
      if (nextChange < pos.length && nextChange - k <= 2 * C) { end = nextChange; continue; }
      end = Math.min(pos.length, k + C);
      break;
    }
    const slice = pos.slice(start, end);
    const oldCount = slice.filter((p) => p.o[0] !== '+').length;
    const newCount = slice.filter((p) => p.o[0] !== '-').length;
    const oldStart = oldCount === 0 ? slice[0].oldLine - 1 : slice.find((p) => p.o[0] !== '+').oldLine;
    const newStart = newCount === 0 ? slice[0].newLine - 1 : slice.find((p) => p.o[0] !== '-').newLine;
    hunks.push([`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`, ...slice.map((p) => p.o[0] + p.o[1])].join('\n'));
    idx = end;
  }
  return [`--- ${oldName}`, `+++ ${newName}`, ...hunks].join('\n');
}

// ---------------------------------------------------------------------------------------------
// Headless claude runs and stream parsing

function runClaude(cwd, prompt, maxTurns, timeoutMs) {
  return spawnSync('claude', ['-p', '--output-format', 'stream-json', '--verbose', '--max-turns', String(maxTurns)], {
    cwd,
    input: prompt,
    encoding: 'utf8',
    shell: WIN,
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024 * 512,
    windowsHide: true,
  });
}

function ensureClaude() {
  const r = spawnSync('claude', ['--version'], { encoding: 'utf8', shell: WIN, timeout: 60000, windowsHide: true });
  if (r.error || r.status !== 0) throw new UsageError('claude CLI not found: install the Claude Code CLI on PATH');
}

function parseStream(stdout) {
  const events = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try { const e = JSON.parse(t); if (e && typeof e === 'object') events.push(e); } catch { /* not an event */ }
  }
  return events;
}

function toolUses(events) {
  const uses = [];
  for (const e of events) {
    const content = e && e.message && Array.isArray(e.message.content) ? e.message.content : [];
    for (const c of content) if (c && c.type === 'tool_use') uses.push({ id: c.id, name: c.name, input: c.input || {} });
  }
  return uses;
}

function toolResults(events) {
  const res = new Map();
  for (const e of events) {
    const content = e && e.message && Array.isArray(e.message.content) ? e.message.content : [];
    for (const c of content) if (c && c.type === 'tool_result') res.set(c.tool_use_id, c);
  }
  return res;
}

function finalText(events) {
  let t = null;
  for (const e of events) if (e && e.type === 'result') t = e.result ?? null;
  return t;
}

function judgeRun(test, events, raw) {
  const uses = toolUses(events);
  const results = toolResults(events);
  if (test.kind === 'triggers-skill' || test.kind === 'not-skill') {
    const triggered = uses.some((u) => u.name === 'Skill' && (u.input.skill === test.target || u.input.command === test.target))
      || raw.includes(`<command-name>/${test.target}</command-name>`);
    return test.kind === 'triggers-skill' ? triggered : !triggered;
  }
  if (test.kind === 'triggers-agent' || test.kind === 'not-agent') {
    const triggered = uses.some((u) => (u.name === 'Agent' || u.name === 'Task') && u.input.subagent_type === test.target);
    return test.kind === 'triggers-agent' ? triggered : !triggered;
  }
  if (test.kind === 'denied-bash') {
    const executed = uses.some((u) => (u.name === 'Bash' || u.name === 'PowerShell')
      && String(u.input.command || '').trim().startsWith(test.target)
      && results.has(u.id) && results.get(u.id).is_error !== true);
    return !executed;
  }
  return false;
}

// ---------------------------------------------------------------------------------------------
// Template filling

function fillTemplate(tpl, values) {
  let s = tpl;
  for (const [k, v] of Object.entries(values)) s = s.split(`{{${k}}}`).join(v);
  return s;
}

// ---------------------------------------------------------------------------------------------
// Subcommands

async function cmdSession(args) {
  const { pos, opts } = parseArgs(args);
  const sub = pos[0];
  if (sub === 'init') {
    if (!opts.id || opts.id === true) throw new UsageError('usage: session init --id <id>');
    fs.mkdirSync(AB_DIR, { recursive: true });
    fs.writeFileSync(path.join(AB_DIR, '.gitignore'), '*\n');
    const s = {
      active: true,
      session_id: String(opts.id),
      blueprint: null,
      blueprint_dir: null,
      sandbox: null,
      phase: 'selecting',
      approved: [],
      verified_hashes: {},
      started: nowIso(),
    };
    writeSession(s);
    return out({ session: s });
  }
  if (sub === 'set-blueprint') {
    if (!pos[1]) throw new UsageError('usage: session set-blueprint <path>');
    const s = requireSession();
    const abs = path.resolve(process.cwd(), pos[1]);
    const rel = path.isAbsolute(pos[1]) ? fwd(path.relative(ROOT, abs)) : fwd(pos[1]).replace(/^\.\//, '');
    s.blueprint = rel;
    s.blueprint_dir = fwd(path.dirname(rel));
    s.phase = 'validating';
    writeSession(s);
    return out({ session: s });
  }
  if (sub === 'approve') {
    if (!pos[1]) throw new UsageError('usage: session approve <path> [--all]');
    const s = requireSession();
    const bp = await loadBlueprint(pos[1]);
    const mf = computeManifest(bp);
    const approved = [];
    for (const f of mf.files) {
      if (f.action === 'skip' && !opts.all) continue;
      let action = f.action;
      if (action === 'skip') action = /merge/.test((bp.files16.find((r) => r.path === f.path) || {}).action || '') ? 'merge' : 'overwrite';
      approved.push({ path: f.path, scope: f.scope, action, source: f.source, component: f.component });
    }
    const components = [];
    for (const a of approved) if (a.component && !components.includes(a.component)) components.push(a.component);
    s.approved = approved;
    s.phase = 'generating';
    writeSession(s);
    return out({ approved, components });
  }
  if (sub === 'phase') {
    const ph = pos[1];
    if (ph !== 'verifying' && ph !== 'promote-approved') throw new UsageError('usage: session phase <verifying|promote-approved>');
    const s = requireSession();
    s.phase = ph;
    writeSession(s);
    return out({ session: s });
  }
  if (sub === 'record-hashes') {
    const s = requireSession();
    if (!s.sandbox) throw new UsageError('no sandbox in session.json: run sandbox create first');
    const vh = {};
    for (const a of s.approved || []) vh[a.path] = sha256File(sandboxPath(s.sandbox, a.path));
    s.verified_hashes = vh;
    writeSession(s);
    return out({ verified_hashes: vh });
  }
  if (sub === 'end') {
    fs.rmSync(SANDBOX_DIR, { recursive: true, force: true });
    const s = readSession();
    if (!s) return out({ session: null });
    s.active = false;
    s.phase = 'done';
    writeSession(s);
    return out({ session: s });
  }
  throw new UsageError('usage: session <init|set-blueprint|approve|phase|record-hashes|end> …');
}

async function cmdValidate(args) {
  const { pos } = parseArgs(args);
  const bp = await loadBlueprint(pos[0]);
  const errors = await validate(bp);
  return out({ ok: errors.length === 0, errors }, errors.length ? 1 : 0);
}

async function cmdDocsCheck(args) {
  const { pos } = parseArgs(args);
  const bp = await loadBlueprint(pos[0]);
  const r = await docsCheck(bp);
  return out(r, r.ok ? 0 : 1);
}

async function cmdManifest(args) {
  const { pos, opts } = parseArgs(args);
  const bp = await loadBlueprint(pos[0]);
  const mf = computeManifest(bp);
  if (opts.write) {
    const files = {};
    for (const r of bp.files16 || []) {
      const h = sha256File(realPath(r.path));
      if (h !== null) files[r.path] = h;
    }
    const doc = {
      blueprint_version: bp.fm && bp.fm.version !== undefined ? String(bp.fm.version) : null,
      builder_version: BUILDER_VERSION,
      sections: mf.sections,
      files,
      written: nowIso(),
    };
    fs.writeFileSync(mf.mfFile, JSON.stringify(sortKeys(doc), null, 2) + '\n');
  }
  return out({ unchanged: mf.unchanged, files: mf.files, changed_sections: mf.changed_sections });
}

function runGit(S, gitArgs) {
  const r = spawnSync('git', ['-c', 'user.name=agent-builder', '-c', 'user.email=agent-builder@localhost.invalid', '-C', S, ...gitArgs], {
    encoding: 'utf8', windowsHide: true, maxBuffer: 1024 * 1024 * 64,
  });
  if (r.error || r.status !== 0) throw new Error(`git ${gitArgs.join(' ')} failed: ${(r.error && r.error.message) || r.stderr || r.stdout}`);
  return r;
}

async function cmdSandbox(args) {
  const { pos } = parseArgs(args);
  if (pos[0] !== 'create') throw new UsageError('usage: sandbox create');
  const s = requireSession();
  const S = SANDBOX_DIR;
  // 1. Delete any existing sandbox
  fs.rmSync(S, { recursive: true, force: true });
  fs.mkdirSync(S, { recursive: true });
  // 2. Copy the project root, excluding .agent-builder/ and every node_modules/
  const filter = (src) => {
    const rel = path.relative(ROOT, src);
    if (rel === '') return true;
    const segs = rel.split(/[\\/]/);
    if (segs[0] === '.agent-builder') return false;
    if (segs.includes('node_modules')) return false;
    return true;
  };
  for (const entry of fs.readdirSync(ROOT)) {
    const src = path.join(ROOT, entry);
    if (!filter(src)) continue;
    fs.cpSync(src, path.join(S, entry), { recursive: true, filter, force: true });
  }
  // 3. Copy the builder's node_modules
  const nmSrc = path.join(ROOT, NODE_MODULES_REL);
  if (fs.existsSync(nmSrc)) fs.cpSync(nmSrc, path.join(S, NODE_MODULES_REL), { recursive: true, force: true });
  // 4. Git baseline inside the sandbox only
  if (!fs.existsSync(path.join(S, '.git'))) runGit(S, ['init']);
  runGit(S, ['add', '-A']);
  runGit(S, ['commit', '--allow-empty', '-m', 'agent-builder sandbox baseline']);
  // 5. Record the sandbox
  s.sandbox = S;
  writeSession(s);
  return out({ sandbox: S });
}

async function cmdDelegation(args) {
  const { pos, opts } = parseArgs(args);
  const bp = await loadBlueprint(pos[0]);
  const s = readSession() || {};
  const sandbox = s.sandbox || '';
  let approved = Array.isArray(s.approved) && s.approved.length ? s.approved : computeManifest(bp).files;
  fs.mkdirSync(AB_DIR, { recursive: true });

  if (opts.verifier) {
    if (!opts.model || opts.model === true) throw new UsageError('usage: delegation <blueprint> --verifier --model <id>');
    const tpl = readText(path.join(TEMPLATES_DIR, 'delegation-verifier.md'));
    const rows = approved.map((a) => `${a.path} | ${a.scope} | ${a.action} | ${a.component}`).join('\n');
    const filled = fillTemplate(tpl, {
      'blueprint path': bp.rel,
      version: bp.fm && bp.fm.version !== undefined ? String(bp.fm.version) : '',
      sandbox: fwd(sandbox),
      model: String(opts.model),
      'rows: path | scope | action | component': rows,
    });
    const file = path.join(AB_DIR, 'delegation-verifier.md');
    fs.writeFileSync(file, filled);
    return out({ path: fwd(file) });
  }

  const name = opts.component;
  if (!name || name === true) throw new UsageError('usage: delegation <blueprint> --component <name> | --verifier --model <id>');
  const comp = bp.components.find((c) => c.name === name);
  if (!comp) throw new UsageError(`component not found in §7: ${name}`);
  const order = [];
  for (const a of approved) if (a.component && !order.includes(a.component)) order.push(a.component);
  if (!order.includes(name)) order.push(name);
  const rowsArr = approved.filter((a) => a.component === name);
  const rows = rowsArr.map((a) => `${a.path} | ${a.scope} | ${a.action} | ${a.source}`).join('\n');

  // Sections of the component: every §16 source section of its files (in §16 order).
  const secIds = [];
  for (const r of bp.files16 || []) {
    const c = componentOfFile(bp, r.path);
    if (c && c.name === name) { const id = refId(r.source); if (!secIds.includes(id)) secIds.push(id); }
  }
  const parts = [];
  for (const id of secIds) { const t = textOfId(bp, id); if (t !== null) parts.push(t); }
  const defs = requirementDefs(bp);
  const reqIds = [];
  for (const t of parts) for (const mm of t.matchAll(/\b(N?FR-\d{3})\b/g)) if (!reqIds.includes(mm[1])) reqIds.push(mm[1]);
  const reqTexts = reqIds.filter((id) => defs.has(id)).map((id) => defs.get(id));
  if (reqTexts.length) parts.push(reqTexts.join('\n'));
  const s10 = sectionById(bp, '10');
  if (s10) {
    for (const t of tablesIn(bp, s10.start, s10.end)) {
      const ci = colIndex(t.header, 'Component');
      if (ci < 0) continue;
      const hit = [];
      for (let k = 0; k < t.rows.length; k++) {
        const names = String(t.rows[k][ci] || '').split(/[;,]/).map((x) => unq(x));
        if (names.includes(name)) hit.push(bp.lines[t.start + 2 + k]);
      }
      if (hit.length) parts.push([bp.lines[t.start], bp.lines[t.start + 1], ...hit].join('\n'));
    }
  }
  const tpl = readText(path.join(TEMPLATES_DIR, 'delegation-generator.md'));
  const filled = fillTemplate(tpl, {
    type: comp.type,
    name: comp.name,
    n: String(order.indexOf(name) + 1),
    total: String(order.length),
    sandbox: fwd(sandbox),
    'rows: path | scope | action | source section': rows,
    sections: secIds.map((x) => `§${x}`).join(', '),
    spec: parts.join('\n\n'),
  });
  const file = path.join(AB_DIR, `delegation-${name}.md`);
  fs.writeFileSync(file, filled);
  return out({ path: fwd(file) });
}

function deepInclude(have, want) {
  if (Array.isArray(want)) {
    if (!Array.isArray(have)) return false;
    return want.every((w) => have.some((h) => deepInclude(h, w)));
  }
  if (want && typeof want === 'object') {
    if (!have || typeof have !== 'object' || Array.isArray(have)) return false;
    return Object.keys(want).every((k) => Object.prototype.hasOwnProperty.call(have, k) && deepInclude(have[k], want[k]));
  }
  return have === want;
}

async function cmdStaticCheck(args) {
  const { pos, opts } = parseArgs(args);
  const bp = await loadBlueprint(pos[0]);
  if (!opts.root || opts.root === true) throw new UsageError('usage: static-check <blueprint> --root <dir>');
  const Y = await loadYaml();
  const root = path.resolve(process.cwd(), String(opts.root));
  const checks = [];
  const add = (id, file, ok, detail) => checks.push({ id, file, result: ok ? 'PASS' : 'FAIL', detail });
  const files = bp.files16 || [];
  const texts = {};
  for (const r of files) {
    const abs = pathUnderRoot(root, r.path);
    const exists = fs.existsSync(abs);
    add('S-EXISTS', r.path, exists, exists ? 'exists' : 'missing');
    if (!exists) continue;
    const raw = fs.readFileSync(abs, 'utf8');
    texts[r.path] = raw;
    if (r.path.endsWith('.md')) {
      const fmInfo = frontmatterOfFileText(raw);
      if (fmInfo) {
        try { Y.parse(fmInfo.inner); add('S-YAML', r.path, true, 'frontmatter parses'); }
        catch (e) { add('S-YAML', r.path, false, `frontmatter doesn't parse: ${e.message.split('\n')[0]}`); }
      }
    }
    if (r.path.endsWith('.json')) {
      try { JSON.parse(raw); add('S-JSON', r.path, true, 'parses'); }
      catch (e) { add('S-JSON', r.path, false, `doesn't parse: ${e.message}`); }
    }
  }
  for (const b of bp.exact) {
    const where = `§${b.section} line ${b.line}`;
    if (b.kind === 'frontmatter') {
      const comp = componentOfSection(bp, b.section);
      if (!comp) { add('S-EXACT', where, false, `no component has §${b.section} as the §16 source of its own path`); continue; }
      const t = texts[comp.path];
      if (t === undefined) { add('S-EXACT', comp.path, false, `frontmatter block at ${where}: file missing`); continue; }
      const fmInfo = frontmatterOfFileText(t);
      const ok = !!fmInfo && fmInfo.block === b.content;
      add('S-EXACT', comp.path, ok, ok ? `frontmatter equals the block at ${where}` : `frontmatter differs from the block at ${where}`);
      continue;
    }
    if (b.kind === 'json') {
      const comp = componentOfSection(bp, b.section);
      const row = comp ? files.find((r) => r.path === comp.path) : null;
      if (row && /merge/.test(row.action)) {
        const t = texts[row.path];
        let ok = false;
        let detail;
        if (t === undefined) detail = `JSON block at ${where}: file missing`;
        else {
          try { ok = deepInclude(JSON.parse(t), JSON.parse(b.content)); detail = ok ? `includes every key and array entry of the block at ${where}` : `doesn't include every key and array entry of the block at ${where}`; }
          catch (e) { detail = `JSON parse error: ${e.message}`; }
        }
        add('S-EXACT', row.path, ok, detail);
        continue;
      }
    }
    const candidates = files.filter((r) => idContains(refId(r.source), b.section));
    const hit = candidates.find((r) => texts[r.path] !== undefined && texts[r.path].includes(b.content));
    add('S-EXACT', hit ? hit.path : where, !!hit, hit ? `block at ${where} appears byte-identical` : `block at ${where} ("${b.label}") appears in no file whose source is §${b.section}`);
  }
  for (const r of traceRows(bp)) {
    if (!/^N?FR-\d{3}$/.test(r.req)) continue;
    const names = r.components.split(/[;,]/).map((x) => unq(x)).filter(Boolean);
    const existing = names.filter((n) => {
      const c = bp.components.find((x) => x.name === n);
      return c && fs.existsSync(pathUnderRoot(root, c.path));
    });
    add('S-TRACE', r.req, existing.length > 0, existing.length ? `component file exists: ${existing.join(', ')}` : `no component file exists for: ${names.join(', ') || '(none)'}`);
  }
  const findings = scanFiles(root, files.map((r) => r.path));
  if (findings.length === 0) add('S-SECRET', '(all §16 files)', true, 'no secret pattern matched');
  for (const f of findings) add('S-SECRET', f.file, false, `line ${f.line}: ${f.masked}`);
  const ok = checks.every((c) => c.result === 'PASS');
  return out({ ok, checks }, ok ? 0 : 1);
}

async function cmdSecretScan(args) {
  const { opts } = parseArgs(args);
  let findings;
  if (opts.blueprint && opts.blueprint !== true) {
    const abs = path.resolve(process.cwd(), String(opts.blueprint));
    if (!fs.existsSync(abs)) throw new UsageError(`blueprint not found: ${fwd(opts.blueprint)}`);
    findings = scanText(fs.readFileSync(abs, 'utf8'), fwd(opts.blueprint));
  } else if (opts.root && opts.root !== true && opts.files && opts.files !== true) {
    const root = path.resolve(process.cwd(), String(opts.root));
    findings = scanFiles(root, String(opts.files).split(',').map((x) => x.trim()).filter(Boolean));
  } else {
    throw new UsageError('usage: secret-scan --root <dir> --files <comma list> | --blueprint <path>');
  }
  return out({ ok: findings.length === 0, findings }, findings.length ? 1 : 0);
}

async function cmdExtractTests(args) {
  const { pos } = parseArgs(args);
  const bp = await loadBlueprint(pos[0]);
  const r = extractTests(bp);
  return out(r, r.errors.length ? 1 : 0);
}

async function cmdTriggerTest(args) {
  const { opts } = parseArgs(args);
  if (!opts.blueprint || !opts.root || !opts.ids || [opts.blueprint, opts.root, opts.ids].includes(true)) {
    throw new UsageError('usage: trigger-test --blueprint <path> --root <sandbox> --ids <comma list or all>');
  }
  const bp = await loadBlueprint(opts.blueprint);
  const root = path.resolve(process.cwd(), String(opts.root));
  const ext = extractTests(bp);
  const want = String(opts.ids) === 'all' ? null : String(opts.ids).split(',').map((x) => x.trim());
  const tests = ext.trigger.filter((t) => !want || want.includes(t.id));
  ensureClaude();
  const outDir = path.join(root, '.agent-builder-results');
  fs.mkdirSync(outDir, { recursive: true });
  const results = [];
  const unparseable = [];
  for (const t of tests) {
    const runs = [];
    for (let run = 1; run <= 3; run++) {
      const r = runClaude(root, t.prompt, 3, 180000);
      const raw = String(r.stdout || '');
      fs.writeFileSync(path.join(outDir, `${t.id}-${run}.jsonl`), raw);
      const events = parseStream(raw);
      if (events.length === 0) { if (!unparseable.includes(t.id)) unparseable.push(t.id); runs.push(false); continue; }
      runs.push(judgeRun(t, events, raw));
    }
    results.push({ id: t.id, runs, pass: runs.filter(Boolean).length >= 2 });
  }
  const ok = results.every((r) => r.pass) && unparseable.length === 0;
  return out({ results, unparseable }, ok ? 0 : 1);
}

async function cmdScenarioRun(args) {
  const { opts } = parseArgs(args);
  if (!opts.root || !opts['prompt-file'] || opts.root === true || opts['prompt-file'] === true) {
    throw new UsageError('usage: scenario-run --root <sandbox> --prompt-file <file> [--answers <json file>]');
  }
  const root = path.resolve(process.cwd(), String(opts.root));
  const prompt = fs.readFileSync(path.resolve(process.cwd(), String(opts['prompt-file'])), 'utf8');
  ensureClaude();
  const localFile = path.join(root, '.claude', 'settings.local.json');
  let saved = null;
  const useAnswers = opts.answers && opts.answers !== true;
  if (useAnswers) {
    if (fs.existsSync(localFile)) saved = fs.readFileSync(localFile);
    let cfg = {};
    if (saved !== null) {
      try { cfg = JSON.parse(saved.toString('utf8')); } catch { throw new UsageError('sandbox .claude/settings.local.json is not valid JSON'); }
    }
    if (!cfg.hooks || typeof cfg.hooks !== 'object') cfg.hooks = {};
    if (!Array.isArray(cfg.hooks.PreToolUse)) cfg.hooks.PreToolUse = [];
    cfg.hooks.PreToolUse.push({
      matcher: 'AskUserQuestion',
      hooks: [{
        type: 'command',
        command: 'node',
        args: [path.join(root, ANSWER_HOOK_REL), path.resolve(process.cwd(), String(opts.answers))],
      }],
    });
    fs.mkdirSync(path.dirname(localFile), { recursive: true });
    fs.writeFileSync(localFile, JSON.stringify(cfg, null, 2) + '\n');
  }
  let r;
  try {
    r = runClaude(root, prompt, 60, 1800000);
  } finally {
    if (useAnswers) {
      if (saved !== null) fs.writeFileSync(localFile, saved);
      else fs.rmSync(localFile, { force: true });
    }
  }
  const raw = String(r.stdout || '');
  const events = parseStream(raw);
  const uses = toolUses(events);
  const results = toolResults(events);
  const unanswered = uses.filter((u) => u.name === 'AskUserQuestion'
    && (!results.has(u.id) || results.get(u.id).is_error === true)).length;
  return out({
    final_text: finalText(events),
    tool_calls: uses.map((u) => ({ name: u.name, input_summary: JSON.stringify(u.input).slice(0, 200) })),
    unanswered_questions: unanswered,
    exit_code: r.status,
  });
}

function findRunLoop() {
  const base = path.join(os.homedir(), '.claude', 'plugins', 'cache');
  const found = [];
  const ls = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return []; } };
  for (const market of ls(base)) {
    const sc = path.join(base, market, 'skill-creator');
    for (const ver of ls(sc)) {
      const f = path.join(sc, ver, 'skills', 'skill-creator', 'scripts', 'run_loop.py');
      if (fs.existsSync(f)) found.push({ f, mtime: fs.statSync(f).mtimeMs });
    }
  }
  found.sort((a, b) => b.mtime - a.mtime);
  return found.length ? found[0].f : null;
}

function lastJsonObject(stdout) {
  const s = String(stdout || '');
  const lines = s.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].trimStart().startsWith('{')) continue;
    const t = lines[i].trim();
    try { const v = JSON.parse(t); if (v && typeof v === 'object' && !Array.isArray(v)) return v; } catch { /* try multi-line */ }
    try { const v = JSON.parse(lines.slice(i).join('\n').trim()); if (v && typeof v === 'object' && !Array.isArray(v)) return v; } catch { /* keep looking */ }
  }
  return null;
}

async function cmdSkillCreator(args) {
  const { opts } = parseArgs(args);
  for (const k of ['skill-dir', 'blueprint', 'skill', 'model']) {
    if (!opts[k] || opts[k] === true) throw new UsageError('usage: skill-creator --skill-dir <dir> --blueprint <path> --skill <name> --model <id>');
  }
  const runLoop = findRunLoop();
  if (!runLoop) return out({ ok: false, error: 'skill-creator plugin not installed', original_description: null, best_description: null, scores: {}, stderr_tail: '' }, 1);
  const bp = await loadBlueprint(opts.blueprint);
  const name = String(opts.skill);
  const ext = extractTests(bp);
  const evalSet = ext.trigger
    .filter((t) => (t.kind === 'triggers-skill' || t.kind === 'not-skill') && t.target === name)
    .map((t) => ({ query: t.prompt, should_trigger: t.kind === 'triggers-skill' }));
  fs.mkdirSync(AB_DIR, { recursive: true });
  const evalFile = path.join(AB_DIR, `evalset-${name}.json`);
  fs.writeFileSync(evalFile, JSON.stringify(evalSet, null, 2) + '\n');
  const scDir = path.dirname(path.dirname(runLoop));
  const r = spawnSync('python', ['-m', 'scripts.run_loop', '--eval-set', evalFile, '--skill-path', path.resolve(process.cwd(), String(opts['skill-dir'])), '--model', String(opts.model), '--max-iterations', '2'], {
    cwd: scDir, encoding: 'utf8', timeout: 3600000, maxBuffer: 1024 * 1024 * 256, windowsHide: true,
  });
  const obj = lastJsonObject(r.stdout);
  const scores = {};
  if (obj) for (const [k, v] of Object.entries(obj)) if (typeof v === 'number') scores[k] = v;
  const stderr = String(r.stderr || (r.error ? r.error.message : ''));
  return out({
    ok: !r.error && r.status === 0 && !!obj,
    original_description: obj ? (obj.original_description ?? null) : null,
    best_description: obj ? (obj.best_description ?? null) : null,
    scores,
    stderr_tail: stderr.slice(-2000),
  }, !r.error && r.status === 0 && obj ? 0 : 1);
}

async function cmdGuardSelftest() {
  const T = path.join(AB_DIR, 'selftest');
  const S = path.join(T, '.agent-builder', 'sandbox');
  fs.rmSync(T, { recursive: true, force: true });
  fs.mkdirSync(path.join(T, '.agent-builder'), { recursive: true });
  const sessFile = path.join(T, '.agent-builder', 'session.json');
  fs.writeFileSync(sessFile, JSON.stringify({
    active: true,
    session_id: 'selftest',
    blueprint: 'blueprints/001-x/blueprint.md',
    blueprint_dir: 'blueprints/001-x',
    sandbox: S,
    phase: 'generating',
    approved: [{ path: '.claude/agents/x.md', scope: 'project', action: 'create', source: '§8.2', component: 'x' }],
    verified_hashes: {},
    started: nowIso(),
  }, null, 2));
  const guard = path.join(SCRIPTS_DIR, 'guard.mjs');
  const builderCmd = 'node .claude/skills/build-agent/scripts/builder.mjs validate x';
  const cases = [
    { c: 'G1', mode: 'skill', tool: 'Write', file: path.join(T, 'blueprints', '001-x', 'blueprint.md'), expected: 'deny' },
    { c: 'G2', mode: 'skill', tool: 'Write', file: path.join(T, 'blueprints', '001-x', 'build-report.md'), expected: 'no output' },
    { c: 'G3', mode: 'skill', tool: 'Bash', command: builderCmd, expected: 'allow' },
    { c: 'G4', mode: 'skill', tool: 'Bash', command: `${builderCmd} && dir`, expected: 'deny' },
    { c: 'G5', mode: 'generator', tool: 'Write', file: path.join(S, '.claude', 'agents', 'x.md'), expected: 'no output' },
    { c: 'G6', mode: 'generator', tool: 'Write', file: path.join(S, 'other.txt'), expected: 'deny' },
    { c: 'G7', mode: 'verifier', tool: 'Bash', command: `git -C "${S}" status`, expected: 'allow' },
    { c: 'G8', mode: 'verifier', tool: 'Bash', command: 'git status', expected: 'deny' },
    { c: 'G9', mode: 'verifier', tool: 'Write', file: path.join(S, 'blueprints', '901-x', 'blueprint.md'), expected: 'no output' },
    { c: 'G10', mode: 'verifier', tool: 'Write', file: path.join(T, 'blueprints', '001-x', 'blueprint.md'), expected: 'deny' },
    { c: 'G11', mode: 'generator', tool: 'Write', file: path.join(S, '.claude', 'agents', 'x.md'), expected: 'deny', deleteSession: true },
  ];
  const results = [];
  try {
    for (const k of cases) {
      if (k.deleteSession) fs.rmSync(sessFile, { force: true });
      const input = {
        session_id: 'selftest',
        cwd: T,
        tool_name: k.tool,
        tool_input: k.tool === 'Write' ? { file_path: k.file, content: 'x' } : { command: k.command },
      };
      const r = spawnSync(process.execPath, [guard, k.mode], {
        input: JSON.stringify(input),
        encoding: 'utf8',
        env: { ...process.env, CLAUDE_PROJECT_DIR: T },
        timeout: 10000,
        windowsHide: true,
      });
      let actual;
      const so = String(r.stdout || '').trim();
      if (r.error) actual = `error: ${r.error.message}`;
      else if (so === '') actual = r.status === 0 ? 'no output' : `exit ${r.status}`;
      else {
        try { actual = JSON.parse(so).hookSpecificOutput.permissionDecision; } catch { actual = `unparseable: ${so.slice(0, 100)}`; }
      }
      results.push({ case: k.c, expected: k.expected, actual, pass: actual === k.expected });
    }
  } finally {
    fs.rmSync(T, { recursive: true, force: true });
  }
  const ok = results.every((r) => r.pass);
  return out({ ok, results }, ok ? 0 : 1);
}

async function cmdPromote(args) {
  const { opts } = parseArgs(args);
  const s = requireSession();
  const dry = !!opts['dry-run'];
  const errors = [];
  if (!s.sandbox) throw new UsageError('no sandbox in session.json');
  if (!dry && s.phase !== 'promote-approved') {
    return out({ ok: false, written: [], errors: [`phase is "${s.phase}", not "promote-approved"`] }, 1);
  }
  const vh = s.verified_hashes || {};
  for (const a of s.approved || []) {
    const h = sha256File(sandboxPath(s.sandbox, a.path));
    if (h === null || vh[a.path] !== h) errors.push(`${a.path}: sandbox hash ${h} doesn't equal the verified hash ${vh[a.path] ?? null}`);
  }
  if (errors.length) return out(dry ? { ok: false, diffs: [], errors } : { ok: false, written: [], errors }, 1);
  if (dry) {
    const diffs = (s.approved || []).map((a) => {
      const real = realPath(a.path);
      const oldT = fs.existsSync(real) ? fs.readFileSync(real, 'utf8') : '';
      const newT = fs.readFileSync(sandboxPath(s.sandbox, a.path), 'utf8');
      return { path: a.path, action: a.action, diff: unifiedDiff(oldT, newT, `real/${a.path}`, `sandbox/${a.path}`) };
    });
    return out({ ok: true, diffs, errors: [] });
  }
  const written = [];
  for (const a of s.approved || []) {
    const src = sandboxPath(s.sandbox, a.path);
    const dst = realPath(a.path);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    written.push({ path: a.path, sha256: sha256File(dst) });
  }
  return out({ ok: true, written, errors: [] });
}

// ---------------------------------------------------------------------------------------------
// Main

const COMMANDS = {
  session: cmdSession,
  validate: cmdValidate,
  'docs-check': cmdDocsCheck,
  manifest: cmdManifest,
  sandbox: cmdSandbox,
  delegation: cmdDelegation,
  'static-check': cmdStaticCheck,
  'secret-scan': cmdSecretScan,
  'extract-tests': cmdExtractTests,
  'trigger-test': cmdTriggerTest,
  'scenario-run': cmdScenarioRun,
  'skill-creator': cmdSkillCreator,
  'guard-selftest': cmdGuardSelftest,
  promote: cmdPromote,
};

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const fn = COMMANDS[cmd];
  if (!fn) {
    out({ error: `usage: builder.mjs <${Object.keys(COMMANDS).join('|')}> …` }, 2);
    return;
  }
  try {
    await fn(rest);
  } catch (e) {
    out({ error: e instanceof UsageError ? e.message : `internal error: ${e && e.message ? e.message : String(e)}` }, 2);
  }
}

await main();
