#!/usr/bin/env node
// Proves that a change to the CI workflows leaves the push-to-main path alone.
//
// Usage: node scripts/ci-push-path-check.mjs [base-ref]   (default: origin/main)
//
// For each workflow file, it reads the version at <base-ref> and the one in the
// working tree, and partially evaluates every job and step `if`, and every
// `cancel-in-progress`, in the context of a push to main: github.event_name,
// github.ref and github.repository are known, inputs take their workflow_call
// defaults, and vars, needs outputs and success()/failure() stay symbolic. A job
// whose `if` reduces to false never runs on a push to main. Every other job must
// be identical in both versions once its conditions are reduced, and none may
// need, directly or not, a job that never runs on a push (a skipped job skips
// every job after it in the chain). Exits 1 on any difference.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isDeepStrictEqual } from "node:util";

const require = createRequire(new URL("../apps/admin/package.json", import.meta.url));
const { parse } = require("yaml");

const WORKFLOWS = [".github/workflows/ci.yml", ".github/workflows/replacement-platform.yml"];
const PUSH = {
  "github.event_name": "push",
  "github.ref": "refs/heads/main",
  "github.repository": "lobbystack/lobbystack",
};

const baseRef = process.argv[2] ?? "origin/main";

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

// A reduced value is { known: true, value } or { known: false, text }.
const known = (value) => ({ known: true, value });
const symbolic = (text) => ({ known: false, text });
const truthy = (v) => v !== null && v !== false && v !== "" && v !== 0;
const show = (r) => (r.known ? JSON.stringify(r.value) : r.text);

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
      return r.known ? known(!truthy(r.value)) : symbolic(`!${r.text}`);
    }
    return primary();
  }

  function compare() {
    let left = not();
    while (isOp("==") || isOp("!=")) {
      const op = tokens[pos].value;
      pos += 1;
      const right = not();
      if (left.known && right.known) {
        const norm = (v) => (typeof v === "string" ? v.toLowerCase() : v);
        const equal = norm(left.value) === norm(right.value);
        left = known(op === "==" ? equal : !equal);
      } else {
        left = symbolic(`(${show(left)} ${op} ${show(right)})`);
      }
    }
    return left;
  }

  function and() {
    let left = compare();
    while (isOp("&&")) {
      take("&&");
      const right = compare();
      if (left.known) left = truthy(left.value) ? right : left;
      else if (right.known) left = truthy(right.value) ? left : known(false);
      else left = symbolic(`(${left.text} && ${right.text})`);
    }
    return left;
  }

  function or() {
    let left = and();
    while (isOp("||")) {
      take("||");
      const right = and();
      if (left.known) left = truthy(left.value) ? known(true) : right;
      else if (right.known) left = truthy(right.value) ? known(true) : left;
      else left = symbolic(`(${left.text} || ${right.text})`);
    }
    return left;
  }

  const result = or();
  if (pos !== tokens.length) throw new Error(`Trailing tokens in: ${src}`);
  return result;
}

function reduceCondition(raw, context) {
  if (raw === undefined) return "true";
  if (typeof raw === "boolean") return String(raw);
  const text = String(raw).trim();
  const inner = text.startsWith("${{") && text.endsWith("}}") ? text.slice(3, -2) : text;
  const r = reduce(inner, context);
  return r.known ? String(truthy(r.value)) : r.text;
}

// ---- workflow comparison ------------------------------------------------------

function pushContext(workflow) {
  const context = { ...PUSH };
  const callInputs = workflow.on?.workflow_call?.inputs ?? {};
  for (const name of Object.keys(workflow.on?.workflow_dispatch?.inputs ?? {})) context[`inputs.${name}`] = null;
  for (const [name, spec] of Object.entries(callInputs)) {
    context[`inputs.${name}`] = spec.default ?? (spec.type === "boolean" ? false : spec.type === "number" ? 0 : "");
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

function check(path) {
  const base = parse(execFileSync("git", ["show", `${baseRef}:${path}`], { encoding: "utf8" }));
  const head = parse(readFileSync(path, "utf8"));
  const baseContext = pushContext(base);
  const headContext = pushContext(head);
  let failures = 0;

  console.log(`\n${path} (push to main, ${baseRef} vs working tree)`);

  const top = (wf, context) => ({
    on: wf.on?.push ?? null,
    permissions: wf.permissions ?? null,
    env: wf.env ?? null,
    concurrency: normalizeConcurrency(wf.concurrency, context) ?? null,
  });
  const topSame = isDeepStrictEqual(top(base, baseContext), top(head, headContext));
  console.log(`  ${topSame ? "same" : "DIFFERENT"}  workflow on.push, permissions, env, concurrency`);
  if (!topSame) failures += 1;

  const names = [...new Set([...Object.keys(base.jobs), ...Object.keys(head.jobs)])];
  const runsOnPush = (jobs, context, name) => jobs[name] && reduceCondition(jobs[name].if, context) !== "false";

  for (const name of names) {
    const inBase = runsOnPush(base.jobs, baseContext, name);
    const inHead = runsOnPush(head.jobs, headContext, name);
    if (!inBase && !inHead) {
      const where = base.jobs[name] ? "" : " (new)";
      console.log(`  skip  ${name}${where}: never runs on a push to main`);
      continue;
    }
    const a = base.jobs[name] && normalizeJob(base.jobs[name], baseContext);
    const b = head.jobs[name] && normalizeJob(head.jobs[name], headContext);
    const same = isDeepStrictEqual(a, b);
    const raw = isDeepStrictEqual(base.jobs[name], head.jobs[name]);
    const detail = raw ? "byte-identical" : "identical once conditions are reduced for a push";
    console.log(`  ${same ? "same" : "DIFFERENT"}  ${name}: ${same ? detail : "changed on the push path"}  [if: ${b?.if ?? "(removed)"}]`);
    if (!same) failures += 1;
  }

  // No push-path job may need, directly or not, a job that never runs on a push.
  for (const name of Object.keys(head.jobs)) {
    if (!runsOnPush(head.jobs, headContext, name)) continue;
    const seen = new Set();
    const stack = [...needsList(head.jobs[name])];
    while (stack.length > 0) {
      const dep = stack.pop();
      if (seen.has(dep)) continue;
      seen.add(dep);
      if (!runsOnPush(head.jobs, headContext, dep)) {
        console.log(`  BROKEN  ${name} needs ${dep}, which never runs on a push to main`);
        failures += 1;
      }
      stack.push(...needsList(head.jobs[dep] ?? {}));
    }
  }

  return failures;
}

let failures = 0;
for (const path of WORKFLOWS) failures += check(path);
console.log(failures === 0 ? "\nPush path unchanged." : `\n${failures} difference(s) on the push path.`);
process.exit(failures === 0 ? 0 : 1);
