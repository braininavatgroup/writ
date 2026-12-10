// Flags an entry-point handler that treats a failure as success.
// notice: one item, recorded, the run continues.
// fault: the run exits non-zero or rethrows.
// unknown: must fail the run, not exit 0 or only log.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const FIX = 'Classify this failure on the line with "outcome: notice" when one item is recorded and the run continues, or "outcome: fault" together with a non-zero exit or a rethrow so the run fails. Unknown must fail the run, not exit 0 or only log.';
const BUCKET = 'stale|errors|failures|failed|faults|unavailable';
const SKIP_DIR = new Set(['node_modules', '.git', 'dist', 'build', 'vendor', 'coverage', '.next', 'DerivedData', 'fixtures', 'Pods', '.build']);

export function finding(file, line, what) {
  return { file, line, message: `${what} ${FIX}` };
}

function extname(file) {
  return path.extname(file).toLowerCase();
}

function isTestPath(file) {
  const base = path.basename(file);
  return /\.(test|spec)\.(js|mjs|cjs|ts|tsx|mts|cts)$/.test(base)
    || /^test_.*\.py$/.test(base) || /_test\.py$/.test(base)
    || /Tests\.swift$/.test(base) || /Test\.swift$/.test(base);
}

export function isEntry(file, source) {
  if (isTestPath(file)) return false;
  if (source.startsWith('#!')) return true;
  const ext = extname(file);
  if (ext === '.py' && /__name__\s*==\s*['"]__main__['"]/.test(source)) return true;
  if (['.js', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts'].includes(ext)) {
    if (/require\.main\s*===/.test(source) || /import\.meta\.url/.test(source)) return true;
    if (/export\s+default\b/.test(source) && /\b(fetch|scheduled|queue)\b/.test(source)) return true;
  }
  return false;
}

function language(file) {
  const ext = extname(file);
  if (['.js', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts'].includes(ext)) return 'js';
  if (ext === '.py') return 'py';
  if (ext === '.sh' || ext === '.bash' || ext === '.zsh') return 'sh';
  if (ext === '.swift') return 'swift';
  if (file.endsWith('.command')) return 'sh';
  return null;
}

// Drop comments and string contents. Newlines stay so later scans can still
// see structure; brace matching uses the original text, not this.
function codeText(source) {
  let out = '';
  let mode = 'code';
  let end = '';
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    const n = source[i + 1];
    if (mode === 'line') {
      out += c === '\n' ? '\n' : ' ';
      if (c === '\n') mode = 'code';
      continue;
    }
    if (mode === 'block') {
      if (c === '*' && n === '/') { out += '  '; i++; mode = 'code'; continue; }
      out += c === '\n' ? '\n' : ' ';
      continue;
    }
    if (mode === 'str') {
      if (c === '\\') { out += '  '; i++; continue; }
      if (c === end) mode = 'code';
      out += c === '\n' ? '\n' : ' ';
      continue;
    }
    if (c === '/' && n === '/') { mode = 'line'; out += '  '; i++; continue; }
    if (c === '/' && n === '*') { mode = 'block'; out += '  '; i++; continue; }
    if (c === '#' && languageGuessHash(source)) { mode = 'line'; out += ' '; continue; }
    if (c === "'" || c === '"' || c === '`') { mode = 'str'; end = c; out += ' '; continue; }
    out += c;
  }
  return out;
}

function languageGuessHash(source) {
  return source.startsWith('#!') && /python|sh|bash/.test(source.slice(0, 80));
}

function matchingBrace(source, open) {
  let depth = 1;
  let mode = 'code';
  let end = '';
  for (let i = open + 1; i < source.length; i++) {
    const c = source[i];
    const n = source[i + 1];
    if (mode === 'line') { if (c === '\n') mode = 'code'; continue; }
    if (mode === 'block') { if (c === '*' && n === '/') { mode = 'code'; i++; } continue; }
    if (mode === 'str') {
      if (c === '\\') { i++; continue; }
      if (c === end) mode = 'code';
      continue;
    }
    if (c === '/' && n === '/') { mode = 'line'; i++; continue; }
    if (c === '/' && n === '*') { mode = 'block'; i++; continue; }
    if (c === "'" || c === '"' || c === '`') { mode = 'str'; end = c; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return i; }
  }
  return source.length;
}

function lineNumber(source, index) {
  let line = 1;
  for (let i = 0; i < index && i < source.length; i++) if (source[i] === '\n') line++;
  return line;
}

function previousLine(source, index) {
  const upto = source.slice(0, index);
  const lines = upto.split('\n');
  return lines.length >= 2 ? lines[lines.length - 2] : '';
}

function headerLine(source, index) {
  const start = source.lastIndexOf('\n', index - 1) + 1;
  const end = source.indexOf('\n', index);
  return source.slice(start, end === -1 ? source.length : end);
}

function markerIn(text) {
  const match = /outcome:\s*(notice|fault)\b/.exec(text);
  return match ? match[1] : null;
}

function failsRun(text, shell = false) {
  const code = codeText(text);
  if (/\bthrow\b/.test(code) || /\braise\b/.test(code)) return true;
  if (/process\.exitCode\s*=\s*[1-9]/.test(code)) return true;
  if (/process\.exit\s*\(\s*[1-9]/.test(code)) return true;
  if (/sys\.exit\s*\(\s*[1-9]/.test(code)) return true;
  if (/\bexit\s*\(\s*[1-9]/.test(code)) return true;
  if (/\bexit\s+[1-9]/.test(code)) return true;
  // In shell, return 1 fails the function the entry point called. In JS and
  // Python, return just finishes the handler.
  if (shell && /\breturn\s+[1-9]/.test(code)) return true;
  return false;
}

function pureClientRejection(body) {
  const code = codeText(body);
  if (/\bconsole\s*\./.test(code) || /\blogger\s*\./.test(code)) return false;
  return /status\s*:\s*4\d\d\b/.test(code) && !/status\s*:\s*[235]\d\d\b/.test(code);
}

function catchAt(source, index) {
  const before = index === 0 ? '' : source[index - 1];
  const after = source[index + 5] || '';
  if (/[\w$]/.test(before) || /[\w$]/.test(after)) return null;
  let j = index + 5;
  while (j < source.length && /\s/.test(source[j])) j++;
  if (source[j] === '(') {
    let depth = 1;
    j++;
    let mode = 'code';
    let end = '';
    for (; j < source.length && depth > 0; j++) {
      const c = source[j];
      const n = source[j + 1];
      if (mode === 'line') { if (c === '\n') mode = 'code'; continue; }
      if (mode === 'block') { if (c === '*' && n === '/') { mode = 'code'; j++; } continue; }
      if (mode === 'str') { if (c === '\\') { j++; continue; } if (c === end) mode = 'code'; continue; }
      if (c === '/' && n === '/') { mode = 'line'; j++; continue; }
      if (c === '/' && n === '*') { mode = 'block'; j++; continue; }
      if (c === "'" || c === '"' || c === '`') { mode = 'str'; end = c; continue; }
      if (c === '(') depth++;
      else if (c === ')') depth--;
    }
    while (j < source.length && /\s/.test(source[j])) j++;
    if (source.startsWith('=>', j)) {
      j += 2;
      while (j < source.length && /\s/.test(source[j])) j++;
    }
  } else {
    const limit = Math.min(source.length, j + 180);
    while (j < limit && source[j] !== '{' && source[j] !== '\n') j++;
  }
  if (source[j] !== '{') return null;
  const close = matchingBrace(source, j);
  const body = source.slice(j + 1, close);
  return { body, close };
}

function catchFindings(file, source) {
  const found = [];
  let mode = 'code';
  let end = '';
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    const n = source[i + 1];
    if (mode === 'line') { if (c === '\n') mode = 'code'; continue; }
    if (mode === 'block') { if (c === '*' && n === '/') { mode = 'code'; i++; } continue; }
    if (mode === 'str') { if (c === '\\') { i++; continue; } if (c === end) mode = 'code'; continue; }
    if (c === '/' && n === '/') { mode = 'line'; i++; continue; }
    if (c === '/' && n === '*') { mode = 'block'; i++; continue; }
    if (c === "'" || c === '"' || c === '`') { mode = 'str'; end = c; continue; }
    if (c !== 'c' || !source.startsWith('catch', i)) continue;
    const block = catchAt(source, i);
    if (!block) continue;
    const mark = markerIn(`${previousLine(source, i)}\n${headerLine(source, i)}\n${block.body}`);
    const line = lineNumber(source, i);
    if (mark === 'notice') { i = block.close; continue; }
    if (failsRun(block.body)) { i = block.close; continue; }
    if (mark === 'fault') {
      found.push(finding(file, line, 'This catch is marked outcome: fault but still finishes normally.'));
      i = block.close;
      continue;
    }
    if (!pureClientRejection(block.body)) {
      found.push(finding(file, line, 'This catch finishes the entry point normally (it exits 0, returns, or only logs).'));
    }
    i = block.close;
  }
  return found;
}

function bucketFindings(file, source) {
  const found = [];
  const lines = source.split('\n');
  const seen = new Set();
  for (let i = 0; i < lines.length; i++) {
    const props = [...lines[i].matchAll(new RegExp(`\\.(${BUCKET})\\b`, 'g'))].map(m => m[1]);
    if (!props.length || !/console\s*\.\s*(log|error|warn|info)\s*\(/.test(codeText(lines[i]))) continue;
    for (const prop of props) {
      if (seen.has(prop)) continue;
      if (bucketIsFatal(source, prop)) { seen.add(prop); continue; }
      if (enclosingFails(source, offsetOfLine(lines, i))) { seen.add(prop); continue; }
      const around = `${i > 0 ? lines[i - 1] : ''}\n${lines[i]}`;
      if (markerIn(around) === 'notice') { seen.add(prop); continue; }
      seen.add(prop);
      found.push(finding(file, i + 1, `The failure bucket ".${prop}" is logged here and no exit path reads it, so the run can still exit 0.`));
    }
  }
  return found;
}

function offsetOfLine(lines, index) {
  let offset = 0;
  for (let i = 0; i < index; i++) offset += lines[i].length + 1;
  return offset;
}

function bucketIsFatal(source, prop) {
  const code = codeText(source);
  const name = prop.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = [
    new RegExp(`if\\s*\\([^\\n]*\\.${name}\\b[^\\n]*\\)[^\\n;]*process\\.exit(?:Code)?\\s*(?:=\\s*[1-9]|\\(\\s*[1-9])`),
    new RegExp(`if\\s*\\([^\\n]*\\.${name}\\b[^\\n]*\\)\\s*\\{[\\s\\S]{0,500}?(?:process\\.exit(?:Code)?\\s*(?:=\\s*[1-9]|\\(\\s*[1-9])|\\bthrow\\b)`),
    new RegExp(`process\\.exitCode\\s*=\\s*[^;\\n]*\\.${name}\\b[^;\\n]*\\?\\s*[1-9]`),
  ];
  return patterns.some(pattern => pattern.test(code));
}

function enclosingFails(source, index) {
  const stack = [];
  let mode = 'code';
  let end = '';
  for (let i = 0; i < source.length && i <= index; i++) {
    const c = source[i];
    const n = source[i + 1];
    if (mode === 'line') { if (c === '\n') mode = 'code'; continue; }
    if (mode === 'block') { if (c === '*' && n === '/') { mode = 'code'; i++; } continue; }
    if (mode === 'str') { if (c === '\\') { i++; continue; } if (c === end) mode = 'code'; continue; }
    if (c === '/' && n === '/') { mode = 'line'; i++; continue; }
    if (c === '/' && n === '*') { mode = 'block'; i++; continue; }
    if (c === "'" || c === '"' || c === '`') { mode = 'str'; end = c; continue; }
    if (c === '{') stack.push(i);
    else if (c === '}') stack.pop();
  }
  if (!stack.length) return failsRun(source);
  const open = stack[stack.length - 1];
  const close = matchingBrace(source, open);
  return failsRun(source.slice(open + 1, close));
}

function pythonFindings(file, source) {
  const found = [];
  const lines = source.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const header = /^(\s*)except\b[^:\n]*:(.*)$/.exec(lines[i]);
    if (!header) continue;
    const indent = header[1].length;
    const body = [header[2]];
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j].trim() === '') { body.push(lines[j]); continue; }
      const width = /^ */.exec(lines[j])[0].length;
      if (width <= indent && !/^\s*#/.test(lines[j])) break;
      body.push(lines[j]);
    }
    const blob = `${i > 0 ? lines[i - 1] : ''}\n${lines[i]}\n${body.join('\n')}`;
    const mark = markerIn(blob);
    const statement = stripHashComments(body.join('\n'));
    if (mark === 'notice') continue;
    if (failsRun(statement)) continue;
    if (mark === 'fault') {
      found.push(finding(file, i + 1, 'This except is marked outcome: fault but still finishes normally.'));
      continue;
    }
    const code = codeText(statement);
    if (/return\b[\s\S]*\b4\d\d\b/.test(code) && !/\b(print|logger|logging|log)\s*\(/.test(code)) continue;
    found.push(finding(file, i + 1, 'This except finishes the entry point normally (it exits 0, returns, or only logs).'));
  }
  return found;
}

function stripHashComments(text) {
  return text.split('\n').map(line => {
    let out = '';
    let quote = '';
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (quote) {
        out += c;
        if (c === '\\') { out += line[++i] || ''; continue; }
        if (c === quote) quote = '';
        continue;
      }
      if (c === "'" || c === '"' || c === '`') { quote = c; out += c; continue; }
      if (c === '#') break;
      out += c;
    }
    return out;
  }).join('\n');
}

function stripQuotes(line) {
  let out = '';
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === '\\') { i++; continue; }
      if (c === quote) quote = '';
      continue;
    }
    if (c === "'" || c === '"') { quote = c; continue; }
    if (c === '#') break;
    out += c;
  }
  return out;
}

function visible(line) {
  let out = '';
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      out += c;
      if (c === '\\') { out += line[++i] || ''; continue; }
      if (c === quote) quote = '';
      continue;
    }
    if (c === "'" || c === '"') { quote = c; out += c; continue; }
    if (c === '#') break;
    out += c;
  }
  return out;
}

function failureSignal(line) {
  const text = visible(line);
  return /::(warning|error)::/.test(text) || /\b(unreadable|stale|handler error)\b/i.test(text) || /\b(failed|failure)\b/i.test(text);
}

function shellBlocks(lines) {
  const blocks = [];
  const stack = [];
  for (let i = 0; i < lines.length; i++) {
    const tokens = stripQuotes(lines[i]).match(/[A-Za-z_][A-Za-z0-9_]*/g) || [];
    const opens = tokens.filter(token => token === 'if' || token === 'case');
    const closes = tokens.filter(token => token === 'fi' || token === 'esac');
    for (const kind of opens) stack.push({ kind, start: i, lines: [] });
    for (const block of stack) block.lines.push(lines[i]);
    for (let n = 0; n < closes.length && stack.length; n++) blocks.push(stack.pop());
  }
  return blocks;
}

function caseArms(block) {
  const arms = [];
  let current = [];
  let start = block.start;
  for (let i = 0; i < block.lines.length; i++) {
    current.push(block.lines[i]);
    if (stripQuotes(block.lines[i]).includes(';;')) {
      arms.push({ kind: 'arm', start, lines: current });
      current = [];
      start = block.start + i + 1;
    }
  }
  if (current.length) arms.push({ kind: 'arm', start, lines: current });
  return arms;
}

function shellFindings(file, source) {
  const found = [];
  const lines = source.split('\n');
  const seen = new Set();
  const report = (index, what) => {
    const line = index + 1;
    if (seen.has(line)) return;
    seen.add(line);
    found.push(finding(file, line, what));
  };
  const blocks = [];
  for (const block of shellBlocks(lines)) {
    if (block.kind === 'case') blocks.push(...caseArms(block));
    else blocks.push(block);
  }
  const leaves = blocks.filter(block => !blocks.some(other => other !== block
    && other.start >= block.start
    && other.start + other.lines.length <= block.start + block.lines.length
    && other.lines.length < block.lines.length));
  for (const block of leaves) {
    const blob = `${block.start > 0 ? lines[block.start - 1] : ''}\n${block.lines.join('\n')}`;
    if (markerIn(blob) === 'notice') continue;
    const signal = block.lines.findIndex(line => failureSignal(line));
    if (signal < 0) continue;
    const exit0 = block.lines.findIndex(line => /\bexit\s+0\b/.test(stripQuotes(line)));
    const where = block.start + (exit0 >= 0 ? exit0 : signal);
    if (seen.has(where + 1)) continue;
    const structural = block.lines.map(stripQuotes).join('\n');
    if (markerIn(blob) === 'fault' && (exit0 >= 0 || !failsRun(structural, true))) {
      report(where, 'This error path is marked outcome: fault but still finishes normally.');
      continue;
    }
    if (exit0 >= 0) {
      report(block.start + exit0, 'This error path exits 0, so the failure is a success.');
      continue;
    }
    if (!failsRun(structural, true)) {
      report(block.start + signal, 'This error path only logs, so the run still succeeds.');
    }
  }
  lines.forEach((line, index) => {
    if (seen.has(index + 1)) return;
    if (markerIn(`${index > 0 ? lines[index - 1] : ''}\n${line}`) === 'notice') return;
    if (!/\|\|\s*(?:echo|printf)\b/.test(stripQuotes(line))) return;
    const tail = (stripQuotes(line).split('||').pop() || '').replace(/^\s*(?:echo|printf)\b/, '');
    if (/^[\s'"]*\d+[\s'"]*$/.test(tail)) return;
    if (!failureSignal(line)) return;
    report(index, 'This error handler only logs, so the command failure still succeeds.');
  });
  return found;
}

export function checkSource(file, source) {
  if (source.includes('\0') || source.length > 1_000_000) return [];
  const kind = language(file);
  if (kind === 'js') return [...catchFindings(file, source), ...bucketFindings(file, source)];
  if (kind === 'py') return pythonFindings(file, source);
  if (kind === 'sh') return shellFindings(file, source);
  if (kind === 'swift') return catchFindings(file, source);
  if (source.startsWith('#!')) {
    if (/python/.test(source.slice(0, 80))) return pythonFindings(file, source);
    if (/swift/.test(source.slice(0, 80))) return catchFindings(file, source);
    return shellFindings(file, source);
  }
  return [];
}

export function addedLines(diff) {
  const map = new Map();
  let file = null;
  let next = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ b/')) {
      file = line.slice(6);
      if (file === '/dev/null') file = null;
      else if (!map.has(file)) map.set(file, new Set());
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) { next = Number(hunk[1]); continue; }
    if (!file) continue;
    if (line.startsWith('+')) { map.get(file).add(next); next++; }
    else if (line.startsWith('-') || line.startsWith('\\')) continue;
    else if (line.startsWith('diff ') || line.startsWith('index ') || line.startsWith('--- ')) continue;
    else next++;
  }
  return map;
}

export function selectChanged(found, lines) {
  if (!lines) return found;
  return found.filter(item => lines.has(item.line));
}

function walk(dir, root, out) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIR.has(name)) continue;
    const full = path.join(dir, name);
    const rel = path.relative(root, full);
    let info;
    try { info = statSync(full); } catch { continue; }
    if (info.isDirectory()) walk(full, root, out);
    else if (info.isFile() && info.size <= 1_000_000) out.push(rel.split(path.sep).join('/'));
  }
  return out;
}

function changedMap() {
  let diff = '';
  try {
    diff = execFileSync('git', ['diff', '-U0', 'HEAD^1', 'HEAD'], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  } catch {
    console.error('outcome check: cannot diff HEAD^1 HEAD. The checkout needs fetch-depth: 2 or more so the pull request base is present.');
    process.exit(2);
  }
  return addedLines(diff);
}

function main() {
  const changed = process.argv.includes('--changed');
  const explicit = process.argv.slice(2).filter(arg => !arg.startsWith('--'));
  const lineMap = changed ? changedMap() : null;
  const root = process.cwd();
  const files = explicit.length ? explicit : walk(root, root, []);
  const found = [];
  for (const file of files) {
    if (!explicit.length && (isTestPath(file) || file.split('/').some(part => SKIP_DIR.has(part)))) continue;
    let source;
    try { source = readFileSync(file, 'utf8'); } catch { continue; }
    if (!explicit.length && !isEntry(file, source)) continue;
    let items = checkSource(file, source);
    if (lineMap) {
      const lines = lineMap.get(file.split(path.sep).join('/'));
      if (!lines) continue;
      items = selectChanged(items, lines);
    }
    found.push(...items);
  }
  for (const item of found) console.error(`::error file=${item.file},line=${item.line}::${item.message}`);
  if (found.length) {
    console.error(`outcome check: ${found.length} unclassified failure${found.length === 1 ? '' : 's'}`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
