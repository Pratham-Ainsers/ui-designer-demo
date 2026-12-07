// guard.mjs: PreToolUse guard hook for the agent-builder pack (blueprint 001, §8.5).
// Node.js >= 18, ES module, Node built-ins only.
// Usage (from hook frontmatter): node guard.mjs <skill|generator|verifier>
import fs from 'node:fs';
import path from 'node:path';

const MODE = process.argv[2];
const WIN = process.platform === 'win32';

const MSG = {
  noSession: 'No active agent-builder session.',
  blueprint: 'The Builder never edits blueprints.',
  skillWrite: 'build-agent may only write its reports during a build.',
  skillShell: 'Only builder.mjs commands are allowed during a build.',
  genWrite: 'Path not in the approved build plan.',
  verWrite: 'The verifier may only write fixtures inside the sandbox.',
  verShell: 'Only builder.mjs and git -C <sandbox> are allowed.',
};

const BUILDER_RE = /^node \.claude\/skills\/build-agent\/scripts\/builder\.mjs [a-z-]+( .*)?$/;

function emit(decision, reason) {
  const out = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision } };
  if (reason !== undefined) out.hookSpecificOutput.permissionDecisionReason = reason;
  process.stdout.write(JSON.stringify(out));
  process.exitCode = 0;
}
const deny = (reason) => emit('deny', reason);
const allow = (reason) => emit('allow', reason);
const noOutput = () => { process.exitCode = 0; };

function norm(p) {
  const r = path.resolve(p);
  return WIN ? r.toLowerCase() : r;
}
function samePath(a, b) { return norm(a) === norm(b); }
function inside(dir, p) {
  const rel = path.relative(norm(dir), norm(p));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function hasForbidden(cmd) {
  if (/[&;|><`\n]/.test(cmd) || cmd.includes('$(')) return true;
  if (/^git(\s|$)/.test(cmd) && cmd.includes('--output')) return true;
  return false;
}

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function gitRe(S) {
  const parts = path.resolve(S).split(/[\\/]+/).filter((x, i) => x !== '' || i === 0);
  const sPattern = parts.map(escapeRe).join('[\\\\/]');
  return new RegExp(`^git -C "?${sPattern}"? (checkout|add|commit|switch|branch|status|log|diff|reset|clean)( .*)?$`, WIN ? 'i' : '');
}

function readStdin() {
  try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
}

function loadSession(root) {
  const file = path.join(root, '.agent-builder', 'session.json');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function sandboxPathOf(S, entry) {
  const p = String(entry.path).replace(/\\/g, '/');
  if (entry.scope === 'user' || p.startsWith('~/')) {
    return path.join(S, '.claude', p.replace(/^~\/\.claude\//, ''));
  }
  return path.join(S, p);
}

function isWriteTool(t) { return t === 'Write' || t === 'Edit'; }
function isShellTool(t) { return t === 'Bash' || t === 'PowerShell'; }

function main() {
  const raw = readStdin();
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    if (MODE === 'skill') { process.exitCode = 1; return; }
    deny(MSG.noSession);
    return;
  }

  try {
    const cwd = input.cwd || process.cwd();
    const root = process.env.CLAUDE_PROJECT_DIR || cwd;
    const tool = input.tool_name;
    const ti = input.tool_input || {};

    let session = null;
    let sessionError = false;
    try { session = loadSession(root); } catch { sessionError = true; }
    const active = !sessionError && session && session.active === true;

    if (MODE === 'generator' || MODE === 'verifier') {
      if (!active) { deny(MSG.noSession); return; }
    }

    const S = session && session.sandbox ? session.sandbox : null;

    // Every mode, Write/Edit: never edit blueprint.md (verifier fixtures under S/blueprints/9NN-*/ excepted).
    if (isWriteTool(tool)) {
      const p = path.resolve(cwd, String(ti.file_path || ''));
      if (path.basename(p).toLowerCase() === 'blueprint.md') {
        let excepted = false;
        if (MODE === 'verifier' && S) {
          const bdir = path.join(S, 'blueprints');
          if (inside(bdir, p)) {
            const first = path.relative(norm(bdir), norm(p)).split(/[\\/]/)[0];
            excepted = first.startsWith('9');
          }
        }
        if (!excepted) { deny(MSG.blueprint); return; }
      }
    }

    if (MODE === 'skill') {
      if (!active) { noOutput(); return; }
      const sid = String(session.session_id ?? '');
      if (!sid.includes('${') && sid !== String(input.session_id ?? '')) { noOutput(); return; }
      if (isWriteTool(tool)) {
        const p = path.resolve(cwd, String(ti.file_path || ''));
        const bdir = session.blueprint_dir ? path.resolve(root, session.blueprint_dir) : null;
        const ok = bdir && ['gap-report.md', 'build-report.md', 'manual-tests.md']
          .some((f) => samePath(p, path.join(bdir, f)));
        if (ok) { noOutput(); return; }
        deny(MSG.skillWrite);
        return;
      }
      if (isShellTool(tool)) {
        const cmd = String(ti.command || '').trim();
        if (BUILDER_RE.test(cmd) && !hasForbidden(cmd)) { allow(); return; }
        deny(MSG.skillShell);
        return;
      }
      noOutput();
      return;
    }

    if (MODE === 'generator') {
      if (isWriteTool(tool)) {
        const p = path.resolve(cwd, String(ti.file_path || ''));
        const approved = Array.isArray(session.approved) ? session.approved : [];
        if (S && approved.some((e) => samePath(p, sandboxPathOf(S, e)))) { noOutput(); return; }
        deny(MSG.genWrite);
        return;
      }
      deny(MSG.genWrite);
      return;
    }

    if (MODE === 'verifier') {
      if (isWriteTool(tool)) {
        const p = path.resolve(cwd, String(ti.file_path || ''));
        const approved = Array.isArray(session.approved) ? session.approved : [];
        if (S && inside(S, p) && !approved.some((e) => samePath(p, sandboxPathOf(S, e)))) { noOutput(); return; }
        deny(MSG.verWrite);
        return;
      }
      if (isShellTool(tool)) {
        const cmd = String(ti.command || '').trim();
        const okPattern = BUILDER_RE.test(cmd) || (S && gitRe(S).test(cmd));
        if (okPattern && !hasForbidden(cmd)) { allow(); return; }
        deny(MSG.verShell);
        return;
      }
      noOutput();
      return;
    }

    // Unknown mode: no decision.
    noOutput();
  } catch {
    if (MODE === 'skill') { process.exitCode = 1; return; }
    deny(MSG.noSession);
  }
}

main();
