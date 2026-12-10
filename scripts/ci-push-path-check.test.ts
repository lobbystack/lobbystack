import { describe, expect, it } from "vitest";

import { LINEAR_TIME_TEST_TIMEOUT_MS, expectLinearTime } from "../packages/shared/src/linearTime.testing";
import { checkPushPath, ExpressionError, gitWorkflows, reduceExpression, runCli } from "./ci-push-path-check.mjs";

type Workflow = Record<string, any>;
type Tree = Record<string, Workflow>;

const steps = (name: string) => [{ uses: "actions/checkout@v7" }, { name, run: `echo ${name}` }];

// A small model of the real layout: ci.yml calls reusable workflows from jobs
// that run on a push, from a job that runs only on pull requests, and with
// literal and non-literal inputs; one called workflow calls another.
function fixture(): Tree {
  return {
    ".github/workflows/ci.yml": {
      on: { pull_request: null, push: { branches: ["main"] } },
      permissions: { contents: "read" },
      jobs: {
        checks: { "runs-on": "ubuntu-latest", steps: steps("checks") },
        images: { uses: "./.github/workflows/images.yml" },
        "pr-only": {
          if: "github.event_name == 'pull_request'",
          uses: "./.github/workflows/platform.yml",
          with: { target: "validate" },
        },
        platform: {
          if: "github.event_name == 'push' && github.ref == 'refs/heads/main'",
          uses: "./.github/workflows/platform.yml",
        },
        release: {
          needs: ["checks", "images", "platform"],
          uses: "./.github/workflows/release.yml",
          with: { environment: "production", ref: "${{ github.sha }}" },
        },
      },
    },
    ".github/workflows/images.yml": {
      on: { workflow_call: null },
      jobs: { image: { "runs-on": "ubuntu-latest", steps: steps("scan") } },
    },
    ".github/workflows/platform.yml": {
      on: { workflow_call: { inputs: { target: { type: "string", required: false } } } },
      jobs: {
        nested: {
          if: "github.event_name == 'workflow_dispatch' && inputs.target == 'all'",
          uses: "./.github/workflows/nested.yml",
        },
        validate: { if: "github.event_name == 'push' || inputs.target == 'validate'", "runs-on": "ubuntu-latest", steps: steps("validate") },
        certify: { if: "inputs.target == 'certify'", "runs-on": "ubuntu-latest", steps: steps("certify") },
        build: { uses: "./.github/workflows/build.yml", with: { mode: "push" } },
      },
    },
    ".github/workflows/nested.yml": {
      on: { workflow_call: null },
      jobs: { never: { "runs-on": "ubuntu-latest", steps: steps("never") } },
    },
    ".github/workflows/build.yml": {
      on: { workflow_call: { inputs: { mode: { type: "string", default: "manual" } } } },
      jobs: {
        "on-push": { if: "inputs.mode == 'push'", "runs-on": "ubuntu-latest", steps: steps("on-push") },
        manual: { if: "inputs.mode == 'manual'", "runs-on": "ubuntu-latest", steps: steps("manual") },
      },
    },
    ".github/workflows/release.yml": {
      on: {
        workflow_call: {
          inputs: {
            environment: { type: "string", default: "staging" },
            ref: { type: "string", default: "" },
            "dry-run": { type: "boolean" },
          },
        },
      },
      jobs: {
        production: { if: "inputs.environment == 'production'", "runs-on": "ubuntu-latest", steps: steps("production") },
        staging: { if: "inputs.environment == 'staging'", "runs-on": "ubuntu-latest", steps: steps("staging") },
        pinned: { if: "inputs.ref != ''", "runs-on": "ubuntu-latest", steps: steps("pinned") },
        "dry-run": { if: "inputs.dry-run", "runs-on": "ubuntu-latest", steps: steps("dry-run") },
      },
    },
  };
}

// `setup` edits both versions; `edit` edits only the head.
function compare(edit: (head: Tree) => void, setup: (tree: Tree) => void = () => {}) {
  const base = fixture();
  const head = fixture();
  setup(base);
  setup(head);
  edit(head);
  const tree = { base, head };
  return checkPushPath((side, path) => structuredClone(tree[side][path] ?? null));
}

const job = (tree: Tree, file: string, name: string) => tree[`.github/workflows/${file}`]!.jobs[name];

describe("checkPushPath", () => {
  it("passes when nothing changed and follows every call on the push path", () => {
    const result = compare(() => {});

    expect(result.differences).toEqual([]);
    expect(result.followed).toEqual([
      "ci.yml → images → images.yml",
      "ci.yml → platform → platform.yml",
      "ci.yml → platform → platform.yml → build → build.yml",
      "ci.yml → release → release.yml",
    ]);
  });

  it("names the caller, the called workflow and the job when a called job changes", () => {
    const result = compare((head) => {
      job(head, "images.yml", "image").steps[1].with = { version: "v0.77.0" };
    });

    expect(result.differences).toEqual(["ci.yml → images → images.yml → image"]);
  });

  it("follows calls inside a called workflow", () => {
    const result = compare((head) => {
      job(head, "build.yml", "on-push").steps[1].run = "echo changed";
    });

    expect(result.differences).toEqual(["ci.yml → platform → platform.yml → build → build.yml → on-push"]);
  });

  it("ignores called workflows and jobs that never run on a push", () => {
    const result = compare((head) => {
      job(head, "platform.yml", "certify").steps[1].run = "echo changed";
      job(head, "nested.yml", "never").steps[1].run = "echo changed";
    });

    expect(result.differences).toEqual([]);
    expect(result.followed).not.toContain("ci.yml → platform → platform.yml → nested → nested.yml");
  });

  it("evaluates a called job's if with the literal inputs its caller passes", () => {
    const changed = compare((head) => {
      job(head, "release.yml", "production").steps[1].run = "echo changed";
      job(head, "build.yml", "on-push")["timeout-minutes"] = 5;
    });
    const unchanged = compare((head) => {
      job(head, "release.yml", "staging").steps[1].run = "echo changed";
      job(head, "build.yml", "manual").steps[1].run = "echo changed";
    });

    expect(changed.differences).toEqual([
      "ci.yml → platform → platform.yml → build → build.yml → on-push",
      "ci.yml → release → release.yml → production",
    ]);
    expect(unchanged.differences).toEqual([]);
  });

  it("uses the workflow_call defaults for inputs the caller does not pass", () => {
    const result = compare((head) => {
      job(head, "release.yml", "dry-run").steps[1].run = "echo changed";
    });

    expect(result.differences).toEqual([]);
  });

  it("keeps a job whose if depends on a non-literal input", () => {
    const result = compare((head) => {
      job(head, "release.yml", "pinned").steps[1].run = "echo changed";
    });

    expect(result.differences).toEqual(["ci.yml → release → release.yml → pinned"]);
  });

  it("reports a changed input on the calling job and on the called jobs it switches", () => {
    const result = compare((head) => {
      job(head, "ci.yml", "release").with.environment = "staging";
    });

    expect(result.differences).toEqual([
      "ci.yml → release",
      "ci.yml → release → release.yml → production",
      "ci.yml → release → release.yml → staging",
    ]);
  });

  it("reports a called job that needs a job that never runs on a push", () => {
    const result = compare((head) => {
      job(head, "release.yml", "production").needs = "staging";
    });

    expect(result.differences).toEqual([
      "ci.yml → release → release.yml → production",
      "ci.yml → release → release.yml → production needs staging",
    ]);
  });

  it("reports a called workflow that is new to the push path", () => {
    const result = compare((head) => {
      job(head, "ci.yml", "release").uses = "./.github/workflows/deploy.yml";
      head[".github/workflows/deploy.yml"] = fixture()[".github/workflows/images.yml"]!;
    });

    expect(result.differences).toContain("ci.yml → release");
    expect(result.differences).toContain("ci.yml → release → deploy.yml → (workflow call)");
    expect(result.differences).toContain("ci.yml → release → release.yml → (workflow call)");
  });

  it("passes the value a cond && a || b input picks to the called workflow", () => {
    const pickEnvironment = (tree: Tree) => {
      job(tree, "ci.yml", "release").with.environment = "${{ github.ref == 'refs/heads/main' && 'production' || 'staging' }}";
    };
    const changed = compare((head) => {
      job(head, "release.yml", "production").steps[1].run = "echo changed";
    }, pickEnvironment);
    const unchanged = compare((head) => {
      job(head, "release.yml", "staging").steps[1].run = "echo changed";
    }, pickEnvironment);

    expect(changed.differences).toEqual(["ci.yml → release → release.yml → production"]);
    expect(unchanged.differences).toEqual([]);
  });

  it("names the workflow, the job and the expression it can't evaluate", () => {
    const run = (edit: (head: Tree) => void) => {
      try {
        compare(edit);
      } catch (error) {
        if (error instanceof ExpressionError) return error;
        throw error;
      }
      throw new Error("expected an ExpressionError");
    };

    const condition = run((head) => {
      job(head, "release.yml", "staging").if = "inputs.attempt > 1";
    });
    const index = run((head) => {
      job(head, "release.yml", "production").steps[1].if = "github.event.inputs['target'] == 'all'";
    });
    const input = run((head) => {
      job(head, "ci.yml", "release").with.environment = "${{ github.run_attempt >= 2 && 'staging' || 'production' }}";
    });

    expect(condition).toBeInstanceOf(ExpressionError);
    expect(condition.message).toBe(
      '.github/workflows/release.yml (head version), job staging: cannot evaluate "inputs.attempt > 1": unsupported ">"',
    );
    expect(index.message).toBe(
      ".github/workflows/release.yml (head version), job production: cannot evaluate \"github.event.inputs['target'] == 'all'\": unsupported \"[\"",
    );
    expect(input.message).toBe(
      ".github/workflows/ci.yml (head version), job release: cannot evaluate \"github.run_attempt >= 2 && 'staging' || 'production'\": unsupported \">=\"",
    );
  });

  it("prints an expression it can't evaluate as one line and exits non-zero", () => {
    const base = fixture();
    const head = fixture();
    job(head, "release.yml", "staging").if = "inputs.attempt < 2";
    const tree = { base, head };
    const out: string[] = [];
    const err: string[] = [];

    const code = runCli((side, path) => structuredClone(tree[side][path] ?? null), {
      title: "base vs head",
      log: (line) => out.push(line),
      error: (line) => err.push(line),
    });

    expect(code).toBe(2);
    expect(err).toEqual([
      '.github/workflows/release.yml (head version), job staging: cannot evaluate "inputs.attempt < 2": unsupported "<"',
    ]);
  });

  it("prints any other error that stops the check as one line and exits non-zero", () => {
    const out: string[] = [];
    const err: string[] = [];
    const options = { log: (line: string) => out.push(line), error: (line: string) => err.push(line) };

    const missing = runCli(() => null, options);
    const unparsable = runCli(() => {
      throw new Error("Unexpected scalar at node end at line 3, column 9:\n\n    if: a b: c\n            ^\n");
    }, options);

    expect(missing).toBe(2);
    expect(unparsable).toBe(2);
    expect(err).toEqual([
      "Could not read .github/workflows/ci.yml from the base version",
      "Unexpected scalar at node end at line 3, column 9:",
    ]);
  });

  it("lists the workflows and actions on the push path it does not follow, without failing", () => {
    const result = compare(
      (head) => {
        job(head, "release.yml", "production").steps[1].run = "echo changed";
      },
      (tree) => {
        job(tree, "ci.yml", "images").uses = "lobbystack/shared/.github/workflows/scan.yml@v1";
        job(tree, "release.yml", "production").steps.push(
          { uses: "./.github/actions/deploy" },
          { if: "github.event_name == 'pull_request'", uses: "./.github/actions/preview" },
        );
        job(tree, "release.yml", "staging").steps.push({ uses: "./.github/actions/deploy" });
      },
    );

    expect(result.differences).toEqual(["ci.yml → release → release.yml → production"]);
    expect(result.notFollowed).toEqual([
      "ci.yml → images: lobbystack/shared/.github/workflows/scan.yml@v1 (reusable workflow in another repository)",
      "ci.yml → release → release.yml → production, step 3: ./.github/actions/deploy (local action)",
    ]);
    expect(result.followed).not.toContain("ci.yml → images → images.yml");
  });

  it("prints the calls it does not follow and still exits 0 when nothing changed", () => {
    const base = fixture();
    job(base, "release.yml", "production").steps.push({ uses: "./.github/actions/deploy" });
    const tree = { base, head: structuredClone(base) };
    const out: string[] = [];

    const code = runCli((side, path) => structuredClone(tree[side][path] ?? null), { log: (line) => out.push(line) });

    expect(code).toBe(0);
    expect(out).toContain("  not followed  production, step 3: ./.github/actions/deploy (local action)");
    expect(out.slice(-3)).toEqual([
      "\nNot followed, so check these by hand:",
      "  ci.yml → release → release.yml → production, step 3: ./.github/actions/deploy (local action)",
      "\nPush path unchanged.",
    ]);
  });

  it("passes on the repository's own workflows", () => {
    const load = gitWorkflows(undefined, undefined);
    const result = checkPushPath((_side, path) => load("head", path));

    expect(result.differences).toEqual([]);
    expect(result.followed.length).toBeGreaterThan(0);
  });
});

describe("reduceExpression", () => {
  const push = { "github.event_name": "push", "github.ref": "refs/heads/main" };
  const value = (src: string, context: Record<string, unknown> = push) => {
    const r = reduceExpression(src, context);
    return r.known ? r.value : { symbolic: r.text, truth: r.truth };
  };

  it("returns the operand && and || pick, as GitHub does", () => {
    expect(value("'a' && 'b'")).toBe("b");
    expect(value("'' && 'b'")).toBe("");
    expect(value("0 && 'b'")).toBe(0);
    expect(value("'a' || 'b'")).toBe("a");
    expect(value("'' || 'b'")).toBe("b");
    expect(value("null || 0")).toBe(0);
    expect(value("github.ref == 'refs/heads/main' && 'production' || 'staging'")).toBe("production");
    expect(value("github.ref == 'refs/heads/main' && 'production' || 'staging'", { "github.ref": "refs/heads/dev" })).toBe("staging");
  });

  it("keeps an unknown operand symbolic and tracks its truthiness when it can", () => {
    expect(value("inputs.x || 'b'")).toEqual({ symbolic: "(inputs.x || \"b\")", truth: true });
    expect(value("inputs.x && 'b'")).toEqual({ symbolic: "(inputs.x && \"b\")", truth: undefined });
    expect(value("inputs.x && false")).toEqual({ symbolic: "(inputs.x && false)", truth: false });
    expect(value("!(inputs.x && false)")).toEqual({ symbolic: "!(inputs.x && false)", truth: true });
    expect(value("'a' && inputs.x")).toEqual({ symbolic: "inputs.x", truth: undefined });
    expect(value("'' || inputs.x")).toEqual({ symbolic: "inputs.x", truth: undefined });
  });

  it("compares values of different types as numbers, as GitHub's == does", () => {
    expect(value("inputs.n == '2'", { "inputs.n": 2 })).toBe(true);
    expect(value("true == 1")).toBe(true);
    expect(value("null == 0")).toBe(true);
    expect(value("'' == 0")).toBe(true);
    expect(value("' 1.5e1 ' == 15")).toBe(true);
    expect(value("'abc' == 0")).toBe(false);
    expect(value("'true' == true")).toBe(false);
    expect(value("'PUSH' != 'push'")).toBe(false);
    expect(value("'0x10' == 16")).toEqual({ symbolic: '("0x10" == 16)', truth: undefined });
  });

  it("leaves a comparison unknown when GitHub's docs and runner read a string as different numbers", () => {
    // The docs call any string that isn't a JSON number NaN; the runner reads these as infinities.
    expect(value("'Infinity' == 0")).toEqual({ symbolic: '("Infinity" == 0)', truth: undefined });
    expect(value("'-Infinity' != 0")).toEqual({ symbolic: '("-Infinity" != 0)', truth: undefined });
    expect(value("inputs.n == ' infinity '", { "inputs.n": 1 })).toEqual({ symbolic: '(1 == " infinity ")', truth: undefined });
    expect(value("'∞' == true")).toEqual({ symbolic: '("∞" == true)', truth: undefined });
    // Both read 'NaN' as NaN, which equals nothing.
    expect(value("'NaN' == 0")).toBe(false);
  });

  it("reads a long string operand in linear time", () => {
    expectLinearTime({ input: (size) => `'${"1".repeat(size)}x' == 1`, run: (src) => reduceExpression(src, push) });
    expect(value(`'${"1".repeat(200_000)}x' == 1`)).toBe(false);
  }, LINEAR_TIME_TEST_TIMEOUT_MS);
});
