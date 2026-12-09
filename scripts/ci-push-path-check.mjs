#!/usr/bin/env node
// Proves that a change to the CI workflows leaves the push-to-main path alone.
//
// Usage: node scripts/ci-push-path-check.mjs [base-ref] [head-ref]
//   base-ref defaults to origin/main; without head-ref it reads the working tree.
//
// It starts from ci.yml and follows every job that calls a local reusable
// workflow (`uses: ./.github/workflows/<file>.yml`) on a push to main, and the
// calls inside those workflows in turn. For each workflow on that path it reads
// the version at <base-ref> and the one at the head, and partially evaluates
// every job and step `if`, and every `cancel-in-progress`, in the context of a
// push to main: github.event_name, github.ref and github.repository are known.
// A called workflow's inputs take the literal values its caller passes in
// `with:`, or the workflow_call defaults when the caller passes none; an input
// passed as a non-literal expression, vars, needs outputs and
// success()/failure() stay symbolic. A job whose `if` reduces to false never
// runs on a push to main. Every other job must be identical in both versions
// once its conditions are reduced, and none may need, directly or not, a job
// that never runs on a push (a skipped job skips every job after it in the
// chain). Exits 1 on any difference and lists each one as
// caller → callee → job.

import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const require = createRequire(new URL("../apps/admin/package.json", import.meta.url));
const { parse } = require("yaml");

const ROOT = ".github/workflows/ci.yml";
const LOCAL_WORKFLOW = "./.github/workflows/";
// GitHub allows ten levels of nested reusable workflows.
const MAX_DEPTH = 10;
const PUSH = {
  "github.event_name": "push",
  "github.ref": "refs/heads/main",
  "github.repository": "lobbystack/lobbystack",
};

// ---- expression partial evaluation -------------------------------------------

function tokenize(src) {
  const tokens = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === " " || c === "\n" || c === "\t" || c === "\r") {
      i += 1;
    } else if (c === "'") {
      let value = "";
      i += 1;
      for (;;) {
        if (i >= src.length) throw new Error(`Unterminated string in: ${src}`);
        if (src[i] === "'") {
          if (src[i + 1] === "'") {
            value += "'";
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        value += src[i];
        i += 1;
      }
      tokens.push({ type: "str", value });
    } else if (src.startsWith("&&", i) || src.startsWith("||", i) || src.startsWith("==", i) || src.startsWith("!=", i)) {
      tokens.push({ type: "op", value: src.slice(i, i + 2) });
      i += 2;
    } else if (c === "!" || c === "(" || c === ")" || c === ",") {
      tokens.push({ type: "op", value: c });
      i += 1;
    } else {
      let j = i;
      while (j < src.length && /[A-Za-z0-9_.\-*]/.test(src[j])) j += 1;
      if (j === i) throw new Error(`Unexpected "${c}" in: ${src}`);
      const word = src.slice(i, j);
      if (word === "true" || word === "false") tokens.push({ type: "bool", value: word === "true" });
      else if (word === "null") tokens.push({ type: "null" });
      else if (/^\d/.test(word)) tokens.push({ type: "num", value: Number(word) });
      else tokens.push({ type: "id", value: word });
      i = j;
    }
  }
  return tokens;
}

// A reduced value is { known: true, value } or { known: false, text, truth }.
// `truth` is true or false when the value is unknown but its truthiness is not
// (`x || 'a'` is truthy whatever x is), and undefined otherwise.
const known = (value) => ({ known: true, value });
const symbolic = (text, truth) => ({ known: false, text, truth });
// GitHub's falsy values: false, 0, -0, '', null.
const truthy = (v) => v !== null && v !== false && v !== "" && v !== 0 && !Number.isNaN(v);
const truthOf = (r) => (r.known ? truthy(r.value) : r.truth);
const show = (r) => (r.known ? JSON.stringify(r.value) : r.text);

// True when `s` is a number in JSON syntax: -?(0|[1-9][0-9]*)(.[0-9]+)?([eE][+-]?[0-9]+)?
function isJsonNumber(s) {
  let i = 0;
  const digits = () => {
    const start = i;
    while (i < s.length && s[i] >= "0" && s[i] <= "9") i += 1;
    return i > start;
  };
  if (s[i] === "-") i += 1;
  if (s[i] === "0") i += 1;
  else if (!digits()) return false;
  if (s[i] === ".") {
    i += 1;
    if (!digits()) return false;
  }
  if (s[i] === "e" || s[i] === "E") {
    i += 1;
    if (s[i] === "+" || s[i] === "-") i += 1;
    if (!digits()) return false;
  }
  return i === s.length;
}

// The number GitHub casts a value to when == compares different types: null is
// 0, booleans 1 or 0, a string its JSON number value, '' 0, anything else NaN.
// Undefined for a string that is not a JSON number but that a looser parser
// would read as one (such as '0x10' or '+1'), since the docs leave it open.
function toNumber(v) {
  if (v === null) return 0;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number") return v;
  if (typeof v !== "string") return Number.NaN;
  const s = v.trim();
  if (s === "") return 0;
  if (isJsonNumber(s)) return Number(s);
  return Number.isFinite(Number(s)) ? undefined : Number.NaN;
}

// GitHub's loose ==: strings compare ignoring case, values of different types
// compare as numbers, and NaN equals nothing. Undefined when it can't tell.
function looseEqual(a, b) {
  if (typeof a === typeof b) return typeof a === "string" ? a.toLowerCase() === b.toLowerCase() : a === b;
  const x = toNumber(a);
  const y = toNumber(b);
  return x === undefined || y === undefined ? undefined : x === y;
}

function reduce(src, context) {
  const tokens = tokenize(src);
  let pos = 0;
  const peek = () => tokens[pos];
  const take = (value) => {
    const t = tokens[pos];
    if (!t || t.type !== "op" || t.value !== value) throw new Error(`Expected "${value}" in: ${src}`);
    pos += 1;
  };
  const isOp = (value) => peek()?.type === "op" && peek().value === value;

  function primary() {
    const t = tokens[pos];
    pos += 1;
    if (!t) throw new Error(`Unexpected end of: ${src}`);
    if (t.type === "str" || t.type === "bool" || t.type === "num") return known(t.value);
    if (t.type === "null") return known(null);
    if (t.type === "op" && t.value === "(") {
      const inner = or();
      take(")");
      return inner;
    }
    if (t.type === "id") {
      if (isOp("(")) {
        take("(");
        const args = [];
        while (!isOp(")")) {
          args.push(or());
          if (isOp(",")) take(",");
        }
        take(")");
        if (t.value === "always") return known(true);
        if (t.value === "cancelled") return known(false);
        return symbolic(`${t.value}(${args.map(show).join(", ")})`);
      }
      if (t.value in context) return known(context[t.value]);
      return symbolic(t.value);
    }
    throw new Error(`Unexpected token in: ${src}`);
  }

  function not() {
    if (isOp("!")) {
      take("!");
      const r = not();
      if (r.known) return known(!truthy(r.value));
      return symbolic(`!${r.text}`, r.truth === undefined ? undefined : !r.truth);
    }
    return primary();
  }

  function compare() {
    let left = not();
    while (isOp("==") || isOp("!=")) {
      const op = tokens[pos].value;
      pos += 1;
      const right = not();
      const equal = left.known && right.known ? looseEqual(left.value, right.value) : undefined;
      if (equal !== undefined) {
        left = known(op === "==" ? equal : !equal);
      } else {
        left = symbolic(`(${show(left)} ${op} ${show(right)})`);
      }
    }
    return left;
  }

  // `a && b` and `a || b` return an operand's value, not a boolean: && returns
  // a when it is falsy and b otherwise, || returns a when it is truthy and b
  // otherwise. So `cond && 'x' || 'y'` picks 'x' or 'y'.
  function and() {
    let left = compare();
    while (isOp("&&")) {
      take("&&");
      const right = compare();
      const truth = truthOf(left);
      if (truth === true) left = right;
      else if (truth === undefined) left = symbolic(`(${show(left)} && ${show(right)})`, truthOf(right) === false ? false : undefined);
    }
    return left;
  }

  function or() {
    let left = and();
    while (isOp("||")) {
      take("||");
      const right = and();
      const truth = truthOf(left);
      if (truth === false) left = right;
      else if (truth === undefined) left = symbolic(`(${show(left)} || ${show(right)})`, truthOf(right) === true ? true : undefined);
    }
    return left;
  }

  const result = or();
  if (pos !== tokens.length) throw new Error(`Trailing tokens in: ${src}`);
  return result;
}

export { reduce as reduceExpression };

// The expression inside a value that is exactly one `${{ ... }}`, or null.
function wholeExpression(text) {
  if (!text.startsWith("${{") || !text.endsWith("}}")) return null;
  const inner = text.slice(3, -2);
  return inner.includes("${{") || inner.includes("}}") ? null : inner;
}

function reduceCondition(raw, context) {
  if (raw === undefined) return "true";
  if (typeof raw === "boolean") return String(raw);
  const text = String(raw).trim();
  const inner = text.startsWith("${{") && text.endsWith("}}") ? text.slice(3, -2) : text;
  const r = reduce(inner, context);
  const truth = truthOf(r);
  return truth === undefined ? r.text : String(truth);
}

// The value a `with:` entry passes: known when it is a literal, or an expression
// that reduces to one in the caller's context; symbolic otherwise.
function reduceInput(raw, context) {
  if (typeof raw !== "string") return known(raw ?? null);
  const text = raw.trim();
  const inner = wholeExpression(text);
  if (inner !== null) return reduce(inner, context);
  return raw.includes("${{") ? symbolic(raw) : known(raw);
}

// ---- workflow comparison ------------------------------------------------------

function baseContext(workflow) {
  const context = { ...PUSH };
  for (const name of Object.keys(workflow.on?.workflow_dispatch?.inputs ?? {})) context[`inputs.${name}`] = null;
  for (const [name, spec] of Object.entries(workflow.on?.workflow_call?.inputs ?? {})) {
    context[`inputs.${name}`] = spec?.default ?? (spec?.type === "boolean" ? false : spec?.type === "number" ? 0 : "");
  }
  return context;
}

// The context a called workflow sees: the caller's `with:` values over the
// workflow_call defaults. An input passed as a non-literal stays symbolic.
function calleeContext(workflow, callerJob, callerContext) {
  const context = baseContext(workflow);
  for (const [name, raw] of Object.entries(callerJob.with ?? {})) {
    const r = reduceInput(raw, callerContext);
    if (r.known) context[`inputs.${name}`] = r.value;
    else delete context[`inputs.${name}`];
  }
  return context;
}

function normalizeConcurrency(concurrency, context) {
  if (!concurrency || typeof concurrency !== "object") return concurrency;
  return { ...concurrency, "cancel-in-progress": reduceCondition(concurrency["cancel-in-progress"] ?? false, context) };
}

function normalizeJob(job, context) {
  const out = { ...job, if: reduceCondition(job.if, context) };
  if (job.concurrency) out.concurrency = normalizeConcurrency(job.concurrency, context);
  if (Array.isArray(job.steps)) {
    out.steps = job.steps.map((step) => ({ ...step, if: reduceCondition(step.if, context) }));
  }
  return out;
}

function needsList(job) {
  if (!job.needs) return [];
  return Array.isArray(job.needs) ? job.needs : [job.needs];
}

function localCall(job) {
  const uses = typeof job?.uses === "string" ? job.uses.trim() : "";
  return uses.startsWith(LOCAL_WORKFLOW) ? uses.slice(2) : null;
}

const fileName = (path) => path.slice(path.lastIndexOf("/") + 1);

/**
 * Compares the push-to-main path of two versions of the workflows.
 *
 * @param {(side: "base" | "head", path: string) => object | null} load
 *   Returns the parsed workflow at `path` in that version, or null when the
 *   file does not exist there.
 * @param {{ log?: (line: string) => void, title?: string }} [options]
 * @returns {{ failures: number, differences: string[], followed: string[] }}
 *   `differences` names each one as caller → callee → job; `followed` lists the
 *   called workflows it compared.
 */
export function checkPushPath(load, { log = () => {}, title = "base vs head" } = {}) {
  const differences = [];
  const followed = [];
  const report = (chain, what) => differences.push([...chain, what].join(" → "));

  // `base` and `head` are { workflow, context } or null when the workflow is
  // not on that version's push path.
  function check(chain, base, head) {
    const label = chain.join(" → ");
    const root = chain.length === 1;
    const empty = { workflow: { jobs: {} }, context: { ...PUSH } };
    const a = base ?? empty;
    const b = head ?? empty;
    const baseJobs = a.workflow.jobs ?? {};
    const headJobs = b.workflow.jobs ?? {};

    log(`\n${label} (push to main, ${title})`);
    if (!base || !head) {
      log(`  DIFFERENT  workflow: called only in the ${base ? "base" : "head"} version`);
      report(chain, "(workflow call)");
    }

    const top = ({ workflow, context }) => ({
      on: (root ? workflow.on?.push : workflow.on?.workflow_call) ?? null,
      permissions: workflow.permissions ?? null,
      env: workflow.env ?? null,
      defaults: workflow.defaults ?? null,
      concurrency: normalizeConcurrency(workflow.concurrency, context) ?? null,
    });
    const topSame = isDeepStrictEqual(top(a), top(b));
    const trigger = root ? "on.push" : "on.workflow_call";
    log(`  ${topSame ? "same" : "DIFFERENT"}  workflow ${trigger}, permissions, env, defaults, concurrency`);
    if (!topSame) report(chain, `(workflow ${trigger}, permissions, env, defaults, concurrency)`);

    const runsOnPush = (jobs, context, name) => Boolean(jobs[name]) && reduceCondition(jobs[name].if, context) !== "false";
    const names = [...new Set([...Object.keys(baseJobs), ...Object.keys(headJobs)])];
    const calls = [];

    for (const name of names) {
      const inBase = runsOnPush(baseJobs, a.context, name);
      const inHead = runsOnPush(headJobs, b.context, name);
      if (!inBase && !inHead) {
        const where = baseJobs[name] ? "" : " (new)";
        log(`  skip  ${name}${where}: never runs on a push to main`);
        continue;
      }
      const x = baseJobs[name] && normalizeJob(baseJobs[name], a.context);
      const y = headJobs[name] && normalizeJob(headJobs[name], b.context);
      const same = isDeepStrictEqual(x, y);
      const raw = isDeepStrictEqual(baseJobs[name], headJobs[name]);
      const detail = raw ? "byte-identical" : "identical once conditions are reduced for a push";
      log(`  ${same ? "same" : "DIFFERENT"}  ${name}: ${same ? detail : "changed on the push path"}  [if: ${y?.if ?? "(removed)"}]`);
      if (!same) report(chain, name);
      calls.push({ name, base: inBase ? localCall(baseJobs[name]) : null, head: inHead ? localCall(headJobs[name]) : null });
    }

    // No push-path job may need, directly or not, a job that never runs on a push.
    for (const name of Object.keys(headJobs)) {
      if (!runsOnPush(headJobs, b.context, name)) continue;
      const seen = new Set();
      const stack = [...needsList(headJobs[name])];
      while (stack.length > 0) {
        const dep = stack.pop();
        if (seen.has(dep)) continue;
        seen.add(dep);
        if (!runsOnPush(headJobs, b.context, dep)) {
          log(`  BROKEN  ${name} needs ${dep}, which never runs on a push to main`);
          report(chain, `${name} needs ${dep}`);
        }
        stack.push(...needsList(headJobs[dep] ?? {}));
      }
    }

    // Follow each push-path job that calls a local reusable workflow.
    for (const call of calls) {
      for (const callee of new Set([call.base, call.head].filter(Boolean))) {
        const next = [...chain, call.name, fileName(callee)];
        if ((next.length - 1) / 2 > MAX_DEPTH) throw new Error(`Reusable workflows nest deeper than ${MAX_DEPTH} levels at ${label}`);
        const side = (version, called, jobs, context) => {
          if (called !== callee) return null;
          const workflow = load(version, callee);
          return workflow ? { workflow, context: calleeContext(workflow, jobs[call.name], context) } : null;
        };
        followed.push(next.join(" → "));
        check(next, side("base", call.base, baseJobs, a.context), side("head", call.head, headJobs, b.context));
      }
    }
  }

  const root = (version) => {
    const workflow = load(version, ROOT);
    if (!workflow) throw new Error(`Could not read ${ROOT} from the ${version} version`);
    return { workflow, context: baseContext(workflow) };
  };
  check([fileName(ROOT)], root("base"), root("head"));
  return { failures: differences.length, differences, followed };
}

/**
 * Reads workflows from this repository: the base version at `baseRef`, and the
 * head version at `headRef`, or from the working tree when it is undefined.
 *
 * @param {string | undefined} baseRef
 * @param {string | undefined} headRef
 * @returns {(side: "base" | "head", path: string) => object | null}
 */
export function gitWorkflows(baseRef, headRef) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const read = (ref, path) => {
    try {
      if (!ref) return readFileSync(join(root, path), "utf8");
      return execFileSync("git", ["-C", root, "show", `${ref}:${path}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      return null;
    }
  };
  return (side, path) => {
    const text = read(side === "base" ? baseRef : headRef, path);
    return text === null ? null : parse(text);
  };
}

function main() {
  const [baseRef = "origin/main", headRef] = process.argv.slice(2);
  const load = gitWorkflows(baseRef, headRef);
  const { failures, differences } = checkPushPath(load, { log: console.log, title: `${baseRef} vs ${headRef ?? "working tree"}` });
  if (failures === 0) {
    console.log("\nPush path unchanged.");
  } else {
    console.log(`\n${failures} difference(s) on the push path:`);
    for (const difference of differences) console.log(`  ${difference}`);
  }
  process.exit(failures === 0 ? 0 : 1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main();
