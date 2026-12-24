#!/usr/bin/env node
// Flags a failed or missing read that silently becomes empty, zero or done
// (BIV-1722): a missing field read as zero use, a missing hasNextPage read as
// the last page, a read error returned as "found nothing". Fix the read. A
// hit that has to stay needs an `allow-default: <reason>` comment on its line
// or the line above that names its proof (BIV-2273): `(test: <path>)`, a test
// that makes the read fail, or `(decided: <issue>)`, where the owner decided
// the behavior. A comment that names neither passes only while it is in
// tools/check-silent-defaults.unproven.txt, the suppressions a repository
// had when it took this rule. Lines leave that file and none are added: the
// lint cannot see a line arrive, so review holds that part of the rule.
// This is a source-pattern lint, not proof that every read fails loudly.
//
// braininavatgroup/repo-template owns this file. Another repository runs a
// copy that tools/silent-defaults-export.mjs writes there beside
// check-silent-defaults.source.json (BIV-2243). Change the lint in
// repo-template and write the copy again; a copy is never edited in place.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const LINT = 'tools/check-silent-defaults.mjs';
export const MANIFEST = 'tools/check-silent-defaults.source.json';
export const LIST = 'tools/check-silent-defaults.unproven.txt';
const SELF = new Set([LINT, 'tools/check-silent-defaults.test.mjs']);
const SCRIPT = /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/;
const SHELL = /\.(?:sh|bash)$/;
const WORKFLOW = /(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$|(?:^|\/)action\.ya?ml$/;
const SHEBANG = /^#!.*\b(?:ba|da|k|z)?sh\b/;
// Test doubles produce defaults on purpose; fixtures hold deliberate hits;
// node_modules/ and vendor/ hold third-party code copied in unchanged, which
// the repository cannot annotate without editing someone else's file.
const TEST = /(?:^|\/)(?:test|tests|__tests__|fixtures|node_modules|vendor)\/|[._-](?:test|spec)\.[^/]+$/;
const ALLOW = /allow-default:\s*\S/;
// The proof a suppression names, after its reason on the same comment line.
// An issue is checked for its shape only: this lint cannot read the issue,
// so the reviewer does.
const PROOF = /\((?:test:\s*(\S+)|decided:\s*([A-Z][A-Z0-9]*-\d+))\)/;
// What `(test: <path>)` may name: a file a test runner would pick up. Code,
// by its extension, or with no extension when the checkout shows it starts
// with `#!`, that is a test by its name or sits under a test directory; never
// a fixture, snapshot or data file, wherever it sits or whatever it is called,
// and never the source file itself.
const TEST_CODE = /\.(?:[cm]?[jt]sx?|py|sh|bash|zsh|ksh|bats|swift|rb|go|rs|php|exs?)$/;
const NO_EXTENSION = /(?:^|\/)[^/.]+$/;
const TEST_NAME = /[._-](?:test|spec)\.[^/.]+$|(?:^|\/)test[_-][^/]+$|Tests?\.swift$|\.bats$/;
const TEST_DIRECTORY = /(?:^|\/)(?:[Tt]ests?|__tests__)\/[^/]/;
const NOT_A_TEST = /(?:^|\/)(?:fixtures?|__fixtures__|testdata|snapshots?|__snapshots__|mocks?|__mocks__)\//;
const isTestFile = name => (TEST_CODE.test(name) || NO_EXTENSION.test(name)) && !NOT_A_TEST.test(name) && (TEST_NAME.test(name) || TEST_DIRECTORY.test(name));

export const ADVICE = [
  'Fix the read instead of marking it: let the failure throw with its cause, catch only the one error you expect and rethrow the rest, or return an explicit unknown that the caller must handle. A read that decides money, a message or a deletion refuses when it fails.',
  'A default that has to stay needs proof in its comment: `allow-default: <reason> (test: <path of a test that makes the read fail>)` or `allow-default: <reason> (decided: <issue where the owner decided it>)`. A comment that names no proof does not pass.',
].join('\n');

export const MESSAGES = {
  'catch-default': 'a catch returns an empty, zero, null or false value, so a failed read looks like "nothing found"',
  'jq-default': 'jq `// []`, `// 0` or `[]?` turns a missing or failed field into empty or zero',
  'has-next-page': 'hasNextPage read other than `=== true` or a typeof guard, so a missing field can end or extend paging silently',
  'amount-zero': '`?? 0` or `|| 0` on an amount, count, cost or sum makes an unknown value zero',
};

const DEFAULT_VALUE = String.raw`\[\s*\]|\{\s*\}|''|""|\x60\x60|0(?![\w.])|null\b|false\b`;
const ASSERTED = String.raw`(?:\s+(?:as|satisfies)\s+[^;(){}\n]+?)?`; // TypeScript `[] as Item[]`
const GROUPED_DEFAULT = String.raw`(?:${DEFAULT_VALUE}|\(\s*(?:${DEFAULT_VALUE})${ASSERTED}\s*\))${ASSERTED}`;
// `[ \t]*`: a line break after `return` returns undefined (automatic semicolon insertion).
const RETURN_DEFAULT = new RegExp(String.raw`\breturn[ \t]*${GROUPED_DEFAULT}\s*(?=[;}\n]|$)`, 'g');
const ARROW_DEFAULT = new RegExp(String.raw`^\s*${GROUPED_DEFAULT}\s*\)`);
const CATCH_BLOCK = /\bcatch\s*(?:\([^)]*\))?\s*\{/g;
const PROMISE_CATCH = /\.catch\s*\(\s*(?:async\s+)?(?:function\b[^(]*\([^)]*\)\s*\{|(?:\([^)]*\)|[\w$]+)\s*=>\s*)/g;
const NESTED_FUNCTION = /(?:\bfunction\b[^{;]*|=>\s*|\b(?!(?:if|for|while|switch|catch|with)\b)[\w$]+\s*\([^()]*\)\s*)\{/g;
const JQ_DEFAULT = /\/\/\s*(?:\[\s*\]|0(?![\w.]))|\[\]\?/g;
const AMOUNT_WORDS = new Set(['amount', 'amounts', 'count', 'counts', 'cost', 'costs', 'sum', 'sums']);

function lineAt(text, index) {
  let line = 1;
  for (let i = text.indexOf('\n'); i !== -1 && i < index; i = text.indexOf('\n', i + 1)) line += 1;
  return line;
}

// Blank out comments, and with `strings` the contents of string and template
// and regular-expression literals (quotes stay, so `''` is still an empty
// string), keeping every offset and newline. A template's `${...}` stays code.
function mask(text, { strings = false, templates = strings }) {
  const out = text.split('');
  const interpolations = []; // brace depth inside each open `${`
  const blank = (from, to) => { for (let k = from; k < to; k += 1) if (out[k] !== '\n') out[k] = ' '; };
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
      const close = text[i + 1] === '/' ? text.indexOf('\n', i) : text.indexOf('*/', i + 2);
      const stop = close === -1 ? text.length : text[i + 1] === '/' ? close : close + 2;
      blank(i, stop);
      i = stop - 1;
    } else if (c === '/' && regexStarts(out, i)) {
      let j = i + 1;
      for (let inClass = false; j < text.length && text[j] !== '\n' && (inClass || text[j] !== '/'); j += 1) {
        if (text[j] === '\\') j += 1;
        else if (text[j] === '[') inClass = true;
        else if (text[j] === ']') inClass = false;
      }
      if (text[j] !== '/') continue; // not a regex after all: division or a stray slash
      if (strings) blank(i + 1, j);
      i = j;
    } else if (c === '`' || (c === '}' && interpolations.at(-1) === 0)) {
      if (c === '}') interpolations.pop();
      let j = i + 1;
      while (j < text.length && text[j] !== '`' && !(text[j] === '$' && text[j + 1] === '{')) j += text[j] === '\\' ? 2 : 1;
      if (templates) blank(i + 1, Math.min(j, text.length));
      if (text[j] === '$') interpolations.push(0);
      i = text[j] === '$' ? j + 1 : j;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== c && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1;
      if (strings) blank(i + 1, Math.min(j, text.length));
      i = j;
    } else if (interpolations.length && (c === '{' || c === '}')) {
      interpolations[interpolations.length - 1] += c === '{' ? 1 : -1;
    }
  }
  return out.join('');
}

// A `/` opens a regex, not a division, after an operator, an opening bracket,
// the start of the text, or a keyword such as `return`.
function regexStarts(out, i) {
  let k = i - 1;
  while (k >= 0 && /\s/.test(out[k])) k -= 1;
  if (k < 0 || /[(,=:[!&|?{};+\-*%<>~^]/.test(out[k])) return true;
  let w = k;
  while (w >= 0 && /[\w$]/.test(out[w])) w -= 1;
  return /^(?:return|typeof|case|in|of|delete|void|throw|new|yield|await|else|do)$/.test(out.slice(w + 1, k + 1).join(''));
}

// Index just past the brace that closes the block opened at `open`, in text
// whose comments and strings are already masked.
function blockEnd(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}' && --depth === 0) return i + 1;
  }
  return text.length;
}

function catchHits(text) {
  const hits = [];
  // A function declared inside the block returns for itself, not the catch.
  const scanBlock = open => {
    const close = blockEnd(text, open);
    const body = text.slice(open + 1, close);
    const nested = [];
    for (const match of body.matchAll(NESTED_FUNCTION)) {
      const brace = open + 1 + match.index + match[0].length - 1;
      if (!nested.some(([from, to]) => brace >= from && brace < to)) nested.push([brace, blockEnd(text, brace)]);
    }
    for (const match of body.matchAll(RETURN_DEFAULT)) {
      const at = open + 1 + match.index;
      if (!nested.some(([from, to]) => at >= from && at < to)) hits.push(at);
    }
  };
  for (const match of text.matchAll(CATCH_BLOCK)) scanBlock(match.index + match[0].length - 1);
  for (const match of text.matchAll(PROMISE_CATCH)) {
    const after = match.index + match[0].length;
    if (match[0].endsWith('{')) scanBlock(after - 1);
    else if (text[after] === '{') scanBlock(after);
    else if (ARROW_DEFAULT.test(text.slice(after, after + 40))) hits.push(after);
  }
  return hits;
}

function words(name) {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

// The operand left of `?? 0` / `|| 0`: a name, a quoted key, or a call or
// parenthesised expression, taken back to its opening bracket.
function operandBefore(line, end) {
  let i = end;
  for (;;) { // step over TypeScript `as T`, `satisfies T` and a non-null `!`
    while (i > 0 && /\s/.test(line[i - 1])) i -= 1;
    const cast = /\s(?:as|satisfies)\s+[\w$.]+(?:<[^<>]*>)?(?:\[\])*$/.exec(line.slice(Math.max(0, i - 120), i));
    if (cast) i -= cast[0].length;
    else if (line[i - 1] === '!' && /[\w$)\]]/.test(line[i - 2] ?? '')) i -= 1;
    else break;
  }
  const stop = i;
  let depth = 0;
  while (i > 0) {
    const c = line[i - 1];
    if (c === ')' || c === ']') depth += 1;
    else if (c === '(' || c === '[') { if (depth === 0) break; depth -= 1; }
    else if (depth === 0 && !/[\w$.?'"]/.test(c)) break;
    i -= 1;
  }
  return line.slice(i, stop);
}

function amountHits(code, bare) {
  return [...bare.matchAll(/(?:\?\?|\|\|)\s*0(?![\w.])/g)]
    .filter(match => words(operandBefore(code, match.index)).some(word => AMOUNT_WORDS.has(word)))
    .map(match => match.index);
}

// True when `index` sits inside a '...' or "..." literal on this line. Template
// literals are left out: `${page.hasNextPage}` is a real read.
function inQuotes(line, index) {
  let quote = null;
  for (let i = 0; i < index; i += 1) {
    if (line[i] === '\\') i += 1;
    else if (quote ? line[i] === quote : line[i] === "'" || line[i] === '"') quote = quote ? null : line[i];
  }
  return quote !== null;
}

function hasNextPageHits(code) {
  const selections = [...code.matchAll(/\bpageInfo\s*\{[^{}]*\}/g)].map(m => [m.index, m.index + m[0].length]);
  const hits = [];
  for (const match of code.matchAll(/\bhasNextPage\b/g)) {
    const at = match.index;
    const end = at + match[0].length;
    if (selections.some(([start, stop]) => at >= start && at < stop)) continue; // GraphQL `pageInfo { ... }`
    const lineStart = code.lastIndexOf('\n', at) + 1;
    const bracketKey = /(?:[\w$)\]]|\?\.)\s*\[\s*['"]$/.test(code.slice(lineStart, at)) && /^['"]\s*\]/.test(code.slice(end));
    if (inQuotes(code.slice(lineStart, at), at - lineStart) && !bracketKey) continue;
    const before = code.slice(Math.max(0, at - 200), at);
    const after = code.slice(end, end + 200);
    if (inDestructuring(code, at)) { hits.push(at); continue; } // `{ hasNextPage: more = false } = pageInfo`
    // An object key, type field (`hasNextPage?: boolean`) or method signature.
    if (/^(?:['"]?\s*\??\s*:|\s*\??\s*\([^()]*\)\s*:)/.test(after) && !/(?:\.|\?\.)\s*$/.test(before)) continue;
    if (/\btypeof\s*(?:\(\s*)*[\w$?.\[\]'"]*$/.test(before)) continue;
    if (/^\s*(?:=(?![=>])|=>)/.test(after) || /\b(?:let|const|var)\s+$/.test(before)) continue; // assigned or declared
    if (/\b(?:import|export)\s+(?:type\s+)?\{[^}]*$/.test(before) || isParameter(code, at)) continue;
    const compared = /^['"]?\]?((?:\s*\))*)\s*===\s*true\b/.exec(after);
    if (compared && (compared[1].match(/\)/g) ?? []).length <= groupingOpens(before)) continue;
    if (/\btrue\s*===\s*(?:\(\s*)*[\w$?.\[\]'"]*$/.test(before)) continue;
    hits.push(at);
  }
  return hits;
}

// How many `(` directly before the read only group it, so `(page.hasNextPage) === true`
// is guarded but `check(page.hasNextPage) === true` compares the call's result.
function groupingOpens(before) {
  const run = /((?:\(\s*)*)[\w$?.\[\]'"]*$/.exec(before);
  let opens = (run[1].match(/\(/g) ?? []).length;
  const prefix = before.slice(0, run.index);
  const word = /([\w$]+)$/.exec(prefix)?.[1];
  if (opens && /[\w$)\]]$/.test(prefix) && !/^(?:if|while|for|switch|return|typeof|await|case|in|of|void)$/.test(word ?? '')) opens -= 1;
  return opens;
}

// True when the name at `at` sits in an object pattern being destructured,
// possibly nested: `const { pageInfo: { hasNextPage } } = data`.
function inDestructuring(code, at) {
  for (let from = at, level = 0; level < 4; level += 1) {
    let open = from;
    for (let depth = 0; open > 0; open -= 1) {
      const c = code[open - 1];
      if (c === '}' || c === ')' || c === ']') depth += 1;
      else if (c === '{' || c === '(' || c === '[') { if (depth === 0) break; depth -= 1; }
      else if (depth === 0 && c === ';') return false;
    }
    if (open === 0 || code[open - 1] !== '{') return false;
    const rest = code.slice(blockEnd(code, open - 1), blockEnd(code, open - 1) + 200);
    if (/^\s*(?::[^=;{}]+)?=(?![=>])|^\s+(?:of|in)\b/.test(rest)) return true;
    if (!/^\s*[,}]/.test(rest)) return false;
    from = open - 1;
  }
  return false;
}

// True when the name at `at` sits in a function's or arrow's parameter list.
function isParameter(code, at) {
  let open = at;
  for (let depth = 0; open > 0; open -= 1) {
    const c = code[open - 1];
    if (c === ')' || c === ']') depth += 1;
    else if (c === '(' || c === '[') { if (depth === 0) break; depth -= 1; }
    else if (depth === 0 && /[;{}]/.test(c)) return false;
  }
  if (open === 0 || code[open - 1] !== '(') return false;
  let close = open;
  for (let depth = 0; close < code.length; close += 1) {
    if (code[close] === '(') depth += 1;
    else if (code[close] === ')' && --depth < 0) break;
  }
  const after = code.slice(close + 1, close + 200);
  if (/^\s*(?::[^=;{)]*)?=>/.test(after)) return true;
  const callee = /(?:\bfunction\b\s*\*?\s*)?([\w$]*)\s*$/.exec(code.slice(Math.max(0, open - 1 - 80), open - 1));
  return /^\s*(?::[^;{)]*)?\{/.test(after) && Boolean(callee[0].trim()) &&
    !/^(?:if|for|while|switch|catch|with|return)$/.test(callee[1]);
}

// jq programs: the first non-option argument of `jq`, or the value of `--jq`.
// Each `// []`, `// 0` or `[]?` inside one is a hit; text outside jq is not.
function jqHits(text, notes) {
  const hits = [];
  const token = i => {
    const q = text[i];
    if (q === "'" || q === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== q) j += q === '"' && text[j] === '\\' ? 2 : 1;
      return [i + 1, j, j + 1];
    }
    let j = i;
    while (j < text.length && !/[\s|;&)]/.test(text[j])) j += 1;
    return [i, j, j];
  };
  calls: for (const call of text.matchAll(/(?<=^|[\s|;&(`'"/])(--jq|jq)(?=["']?[\s=])/gm)) {
    if (notes[call.index] !== ' ' && notes[call.index] !== undefined) continue; // inside a comment
    let i = call.index + call[0].length;
    if (text[i] === '"' || text[i] === "'") i += 1; // the closing quote of "$DIR/jq"
    for (;;) {
      while (/[\s=\\]/.test(text[i] ?? '') && (text[i] !== '\n' || text[i - 1] === '\\')) i += 1;
      if (call[0] === 'jq' && text[i] === '-') {
        const [, end] = token(i);
        const option = text.slice(i, end);
        i = end;
        if (/^(?:-f|--from-file)$/.test(option)) continue calls; // the program is in a file
        const values = /^--(?:arg|argjson|slurpfile|rawfile)$/.test(option) ? 2 : /^(?:--indent|-L|--library-path)$/.test(option) ? 1 : 0;
        for (let skip = values; skip > 0; skip -= 1) {
          while (/[ \t\\]/.test(text[i] ?? '') || (text[i] === '\n' && text[i - 1] === '\\')) i += 1;
          i = token(i)[2];
        }
        continue;
      }
      break;
    }
    const [from, to] = token(i);
    for (const match of text.slice(from, to).matchAll(JQ_DEFAULT)) hits.push(from + match.index);
  }
  return hits;
}

// YAML folds a `>` block scalar's line breaks into spaces between lines at the
// block's own indentation, so `run: >` can split one jq command across lines.
// The breaks become spaces in place, keeping every offset.
function foldYaml(text) {
  const out = text.split('');
  const lines = text.split('\n');
  const starts = [0];
  for (const line of lines) starts.push(starts.at(-1) + line.length + 1);
  const indent = line => /^ */.exec(line)[0].length;
  for (let i = 0; i < lines.length; i += 1) {
    if (!/:\s*>[-+0-9]*\s*(?:#.*)?$/.test(lines[i])) continue;
    let j = i + 1;
    while (j < lines.length && (!lines[j].trim() || indent(lines[j]) > indent(lines[i]))) j += 1;
    const block = lines.slice(i + 1, j);
    const own = Math.min(...block.filter(line => line.trim()).map(indent));
    for (let k = i + 1; k < j - 1; k += 1) {
      const folds = [lines[k], lines[k + 1]].every(line => line.trim() && indent(line) === own);
      if (folds) out[starts[k] + lines[k].length] = ' ';
    }
    i = j - 1;
  }
  return out.join('');
}

export function kind(name, text = '') {
  if (SELF.has(name) || TEST.test(name)) return null;
  if (SCRIPT.test(name)) return 'script';
  if (SHELL.test(name) || WORKFLOW.test(name)) return 'shell';
  if (!path.posix.basename(name).includes('.') && SHEBANG.test(text.slice(0, text.indexOf('\n') >>> 0))) return 'shell';
  return null;
}

// Every hit as { line, rule, allow }. `allow` is null without an
// `allow-default: <reason>` comment on the hit's line or the line above
// (a comment line, or the first line of an expression the hit continues).
// Otherwise it holds the proof that comment names, if any (`test`, a path, or
// `decided`, an issue), `at`, the comment's line, and `entry`, the text that
// identifies the suppression in the list of unproven ones: the comment line,
// then the hit's own line when the comment sits above it.
export function scan(name, text) {
  const type = kind(name, text);
  if (!type) return [];
  const raw = [];
  // `notes` keeps only comment text, so a string cannot carry allow-default.
  let notes;
  if (type === 'shell') {
    notes = text.split('\n').map(line => {
      const hash = [...line.matchAll(/(?:^|\s)#/g)].map(m => m.index + m[0].length - 1).find(at => !inQuotes(line, at));
      return hash === undefined ? ' '.repeat(line.length) : ' '.repeat(hash) + line.slice(hash);
    }).join('\n');
    const scan = WORKFLOW.test(name) ? foldYaml(text) : text;
    for (const index of jqHits(scan, notes)) raw.push({ line: lineAt(text, index), rule: 'jq-default' });
  } else {
    // `code` keeps quoted strings (bracket keys) but not template text.
    const code = mask(text, { templates: true });
    const bare = mask(text, { strings: true });
    const comments = mask(text, {});
    notes = text.split('').map((c, k) => (c === comments[k] && c !== '\n' ? ' ' : c)).join('');
    for (const index of catchHits(bare)) raw.push({ line: lineAt(text, index), rule: 'catch-default' });
    for (const index of hasNextPageHits(code)) raw.push({ line: lineAt(text, index), rule: 'has-next-page' });
    for (const index of amountHits(code, bare)) raw.push({ line: lineAt(text, index), rule: 'amount-zero' });
  }
  const lines = notes.split('\n');
  const source = text.split('\n');
  const squash = n => (source[n - 1] ?? '').trim().replace(/\s+/g, ' ');
  // A comment trailing a line that has a hit of its own belongs to that hit,
  // so the line below does not pass on its proof.
  const hitLines = new Set(raw.map(hit => hit.line));
  const allowAt = n => {
    const at = [n, n - 1].find(k => ALLOW.test(lines[k - 1] ?? '') && (k === n || !hitLines.has(k)));
    if (at === undefined) return null;
    const note = lines[at - 1].slice(lines[at - 1].search(ALLOW) + 'allow-default:'.length);
    const proof = PROOF.exec(note);
    // The proof does not stand in for the reason.
    if (!/\w/.test(proof ? note.slice(0, proof.index) : note)) return null;
    return { test: proof?.[1] ?? null, decided: proof?.[2] ?? null, at, entry: at === n ? squash(n) : `${squash(at)} | ${squash(n)}` };
  };
  const seen = new Set();
  return raw
    .filter(hit => !seen.has(`${hit.line}:${hit.rule}`) && seen.add(`${hit.line}:${hit.rule}`))
    .sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule))
    .map(hit => ({ ...hit, allow: allowAt(hit.line) }));
}

// Which of one file's hits fail, as { failed, used, stale }. `listed` holds
// this file's lines in the list of unproven suppressions and `isTest(path)`
// says whether the checkout has that test file. One listed line admits one
// suppression, so the same comment on the same code twice needs two lines:
// `used` are the lines that admitted one and `stale` those that matched none.
// One spelling per path, so `a//b.mjs` and `a/./b.mjs` are `a/b.mjs`.
const plain = name => path.posix.normalize(name);
function judge(hits, listed, isTest, name) {
  const left = new Map();
  for (const entry of listed) left.set(entry, (left.get(entry) ?? 0) + 1);
  const used = [];
  const verdicts = new Map();
  const failed = [];
  for (const hit of hits) {
    let why = null;
    if (!hit.allow) why = 'bare';
    // A file is not its own proof, however test-like its name.
    else if (hit.allow.test) why = isTestFile(hit.allow.test) && plain(hit.allow.test) !== plain(name) && isTest(hit.allow.test) ? null : 'no-test';
    else if (!hit.allow.decided) {
      // Two rules hitting one line under one comment are one suppression.
      const unit = `${hit.allow.at}:${hit.line}`;
      if (!verdicts.has(unit)) {
        const count = left.get(hit.allow.entry) ?? 0;
        if (count) { left.set(hit.allow.entry, count - 1); used.push(hit.allow.entry); }
        verdicts.set(unit, count ? null : 'unproven');
      }
      why = verdicts.get(unit);
    }
    if (why) failed.push({ ...hit, problem: why });
  }
  return { failed, used, stale: [...left].flatMap(([entry, count]) => Array(count).fill(entry)) };
}

const explain = hit => ({
  bare: MESSAGES[hit.rule],
  unproven: 'its `allow-default` comment names no proof, so nothing shows what a failed read does here',
  'no-test': `its \`allow-default\` comment names ${hit.allow?.test} as proof, which is not a test file in this checkout`,
}[hit.problem]);

// The hits that fail, each { line, rule, problem }. With no context, a
// suppression passes on the form of its proof alone; inventory() also checks
// that a named test file exists and admits the listed unproven ones.
export function findings(name, text, { listed = [], isTest = () => true } = {}) {
  return judge(scan(name, text), listed, isTest, name).failed.map(({ line, rule, problem }) => ({ line, rule, problem }));
}

// The list of unproven suppressions: one `<file><tab><entry>` per line, where
// the entry is the comment and the line it covers as scan() writes them.
const LIST_HEADER = `# Suppressions of the silent-default lint that name no proof (BIV-2273).
# Each line is a file, a tab, then its allow-default comment and the line it covers.
# These were here when the repository took the rule. Lines only leave this file:
# fix the read, or add (test: <path>) or (decided: <issue>) to the comment, then
# run \`node tools/check-silent-defaults.mjs --prune\`. Adding a line loosens the
# check and needs the reviewer's sign-off.
`;

export function parseList(text) {
  const entries = [];
  for (const [index, line] of text.split('\n').entries()) {
    if (!line.trim() || line.startsWith('#')) continue;
    const tab = line.indexOf('\t');
    if (tab < 1 || tab === line.length - 1) throw new Error(`${LIST} line ${index + 1} is not a file, a tab and a suppression`);
    entries.push([line.slice(0, tab), line.slice(tab + 1)]);
  }
  return entries;
}

export function formatList(entries) {
  return LIST_HEADER + entries.map(([file, entry]) => `${file}\t${entry}\n`).sort().join('');
}


// Every file git would check in under `root`, as { file, hits } with scan()'s
// hits. A file git lists but the work tree no longer has is not part of the
// tree being checked; any other read failure stops the lint rather than
// counting as clean.
function tree(root) {
  const listed = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root })
    .toString().split('\0').filter(Boolean);
  const files = [];
  for (const name of [...new Set(listed)].sort()) {
    if (SELF.has(name) || TEST.test(name)) continue;
    let stat;
    try {
      stat = fs.lstatSync(path.join(root, name));
    } catch (error) {
      // outcome: notice. git still lists a file deleted from the working tree;
      // there is nothing to lint. Any other error is the run's and is rethrown.
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    if (!stat.isFile()) continue;
    const extensionless = !path.posix.basename(name).includes('.');
    if (!SCRIPT.test(name) && !SHELL.test(name) && !WORKFLOW.test(name) && !extensionless) continue;
    files.push({ file: name, hits: scan(name, fs.readFileSync(path.join(root, name), 'utf8')) });
  }
  return files;
}

// Every suppression in the tree that names no proof, as [file, entry] pairs:
// what a repository's list holds on the day it takes the rule.
export function unproven(root) {
  return tree(root).flatMap(({ file, hits }) => {
    const units = new Map();
    for (const hit of hits) if (hit.allow && !hit.allow.test && !hit.allow.decided) units.set(`${hit.allow.at}:${hit.line}`, hit.allow.entry);
    return [...units.values()].map(entry => [file, entry]);
  });
}

// The checkout's result: `found`, the hits that fail; `stale`, list lines
// that admit no unproven suppression any more; `kept`, the lines that do.
// No list file is an empty list.
export function inventory(root) {
  const listFile = path.join(root, LIST);
  const entries = fs.statSync(listFile, { throwIfNoEntry: false }) ? parseList(fs.readFileSync(listFile, 'utf8')) : [];
  const byFile = new Map();
  for (const [file, entry] of entries) byFile.set(file, [...(byFile.get(file) ?? []), entry]);
  // A named test is a file in this checkout. With no extension to show it is
  // code, it must start with `#!`: a data file named like a test is not proof.
  const isTest = name => {
    if (path.isAbsolute(name) || name.split('/').includes('..')) return false;
    const file = path.join(root, name);
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return false;
    return TEST_CODE.test(name) || fs.readFileSync(file).subarray(0, 2).toString('latin1') === '#!';
  };
  const found = [];
  const kept = [];
  const stale = [];
  for (const { file, hits } of tree(root)) {
    const result = judge(hits, byFile.get(file) ?? [], isTest, file);
    byFile.delete(file);
    for (const hit of result.failed) found.push({ file, ...hit });
    for (const entry of result.used) kept.push([file, entry]);
    for (const entry of result.stale) stale.push([file, entry]);
  }
  // Lines for a file the tree no longer has, or the lint no longer reads.
  for (const [file, listed] of byFile) for (const entry of listed) stale.push([file, entry]);
  return { found, stale, kept };
}

// Why the copy at `file` must not run, or null. A generated copy sits beside
// a manifest recording the repo-template commit and SHA-256 it was written
// from; one that no longer matches was edited in place, and the fix belongs in
// repo-template. The source itself has no manifest and is not a copy.
export function copyDefect(file) {
  const manifest = path.join(path.dirname(file), path.basename(MANIFEST));
  if (!fs.existsSync(manifest)) return null;
  const recorded = JSON.parse(fs.readFileSync(manifest, 'utf8')).files?.[LINT];
  const digest = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  if (recorded === digest) return null;
  return `${LINT} is not the file ${MANIFEST} records. It is generated from braininavatgroup/repo-template and is never edited in place: change the lint there and write this copy again with its tools/silent-defaults-export.mjs`;
}

// Node resolves symbolic links in the main module's URL but not in argv, so
// compare real paths: run by a path through a link, the lint must still check
// the tree, not exit 0 having checked nothing.
export function isMain(url, entry = process.argv[1]) {
  return Boolean(entry) && fs.existsSync(entry) && fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(url));
}

if (isMain(import.meta.url)) {
  let defect;
  try {
    defect = copyDefect(fileURLToPath(import.meta.url));
  } catch (error) {
    // outcome: fault. A copy whose record cannot be read must not lint anything.
    console.error(`silent defaults: could not read ${MANIFEST}: ${error.message}`);
    process.exit(2);
  }
  if (defect) {
    console.error(`silent defaults: ${defect}`);
    process.exit(2);
  }
  const args = process.argv.slice(2);
  const report = args.includes('--report');
  const prune = args.includes('--prune');
  const rootFlag = args.indexOf('--root');
  const root = rootFlag === -1 ? path.dirname(path.dirname(fileURLToPath(import.meta.url))) : path.resolve(args[rootFlag + 1] ?? '');
  if (rootFlag !== -1 && !args[rootFlag + 1]) {
    console.error('usage: check-silent-defaults.mjs [--report] [--prune] [--root <git checkout>]');
    process.exit(2);
  }
  let result;
  try {
    result = inventory(root);
    if (prune && result.stale.length) {
      fs.writeFileSync(path.join(root, LIST), formatList(result.kept));
      // outcome: notice. These lines were just removed, which is what --prune is for; the run goes on to judge the tree.
      console.log(`silent defaults: removed ${result.stale.length} line${result.stale.length === 1 ? '' : 's'} from ${LIST} that no unproven suppression matches any more`);
      result.stale = [];
    }
  } catch (error) {
    // outcome: fault. A tree or a list that cannot be read is not a clean tree.
    console.error(`silent defaults: could not read ${root}: ${error.message}`);
    process.exit(2);
  }
  const { found, stale, kept } = result;
  for (const hit of found) console.log(`${hit.file}:${hit.line}: ${hit.rule}: ${explain(hit)}`);
  for (const [file, entry] of stale) console.log(`${LIST}: lists a suppression that ${file} no longer has; delete its line or run this lint with --prune: ${entry}`);
  const owed = kept.length ? ` ${kept.length} unproven suppression${kept.length === 1 ? ' is' : 's are'} still listed in ${LIST}, each to be fixed or proven.` : '';
  const count = found.length + stale.length;
  const summary = `silent defaults: ${found.length} hit${found.length === 1 ? '' : 's'}${stale.length ? ` and ${stale.length} stale list line${stale.length === 1 ? '' : 's'}` : ''}.${owed}\n${ADVICE}`;
  if (report) console.log(`${summary}\n(report mode)`);
  else if (count) {
    console.error(summary);
    process.exit(1);
  } else console.log(`silent defaults: no unproven catch, jq, hasNextPage or amount default.${owed}`);
}
