/**
 * Tests for @puddleworks/extension-pack-inspect.
 *
 * Run with the "Test it" command in README.md.
 *
 * @module
 */
import { assertEquals } from "jsr:@std/assert@1.0.19";
import { assertSpyCallArgs, stub } from "jsr:@std/testing@1.0.21/mock";
import {
  behaviour,
  type GlobalArgs,
  model,
  ResultSchema,
  RunArgsSchema,
} from "./extension_pack_inspect.ts";

/** Values for the required inputs. */
const REQUIRED = { extension: "example" };

/**
 * Placeholders that only need to pass the schema: these tests stub `run`.
 * Tests of the real behaviour call `run` with working settings of their own.
 */
const SETTINGS: GlobalArgs = {};

Deno.test("model type matches the app spec", () => {
  assertEquals(model.type, "@puddleworks/extension-pack-inspect");
});

Deno.test("run arguments are exactly the specification inputs", () => {
  assertEquals(Object.keys(RunArgsSchema.shape).sort(), [
    "extension",
    "version",
  ]);
});

Deno.test("run arguments apply the specification defaults", () => {
  assertEquals(RunArgsSchema.parse(REQUIRED), { ...REQUIRED, version: "" });
});

Deno.test("run arguments require extension", () => {
  assertEquals(
    RunArgsSchema.safeParse({ ...REQUIRED, extension: undefined }).success,
    false,
  );
});

Deno.test("run arguments reject values of the wrong type", () => {
  const wrong: Array<[string, unknown]> = [
    ["extension", 1],
    ["version", 1],
  ];
  for (const [name, value] of wrong) {
    assertEquals(
      RunArgsSchema.safeParse({ ...REQUIRED, [name]: value }).success,
      false,
      name,
    );
  }
});

Deno.test("run writes one result resource with the arguments it ran with", async () => {
  using runStub = stub(behaviour, "run", () => Promise.resolve([]));
  const args = RunArgsSchema.parse(REQUIRED);
  const writes: Array<{ specName: string; data: Record<string, unknown> }> = [];
  const out = await model.methods.run.execute(args, {
    globalArgs: SETTINGS,
    writeResource: (specName, name, data) => {
      writes.push({ specName, data });
      return Promise.resolve({ name });
    },
  });
  assertEquals(out.dataHandles.length, 1);
  assertSpyCallArgs(runStub, 0, [args, SETTINGS]);
  assertEquals(writes.length, 1);
  assertEquals(writes[0].specName, "result");
  assertEquals(writes[0].data.args, args);
  assertEquals(ResultSchema.safeParse(writes[0].data).success, true);
});

Deno.test("run logs at info on entry and on completion, with placeholders", async () => {
  using _runStub = stub(behaviour, "run", () => Promise.resolve([]));
  const args = RunArgsSchema.parse(REQUIRED);
  const lines: Array<{ msg: string; props: Record<string, unknown> }> = [];
  await model.methods.run.execute(args, {
    globalArgs: SETTINGS,
    writeResource: (_specName, name) => Promise.resolve({ name }),
    logger: {
      info: (msg: string, props: Record<string, unknown>) => {
        lines.push({ msg, props });
      },
    },
  });
  assertEquals(lines.length, 2);
  for (const l of lines) assert(!l.msg.includes(args.extension), l.msg);
  assertEquals(lines[0].props.extension, args.extension);
  assertEquals(lines[1].props.items, 0);
});

// ---------------------------------------------------------------------------
// The behaviour. Each test calls `run` with a fake swamp and gh, so nothing
// leaves this machine. The fake writes a pulled extension the way swamp does.
// ---------------------------------------------------------------------------

import {
  assert,
  assertMatch,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.19";
import { parse as parseYaml } from "jsr:@std/yaml@1.0.10";
import {
  type Answer,
  blobHash,
  type CommandResult,
  type Deps,
  normaliseName,
  repoPaths,
  run,
} from "./extension_pack_inspect.ts";

const enc = new TextEncoder();

/** A file the fake pull writes: its path under the pulled folder and its text. */
type Tree = Record<string, string>;

async function gitBlob(text: string): Promise<string> {
  return await blobHash(enc.encode(text));
}

interface Call {
  cmd: string;
  args: string[];
  timeoutMs: number;
}

interface FakeOptions {
  /** Files under .swamp/pulled-extensions/NAME/. */
  pulled?: Tree;
  /** Skill name to files under .claude/skills/NAME/. */
  skills?: Record<string, Tree>;
  /** The version the pull reports. */
  version?: string;
  /** What pull answers instead of success. */
  pullFails?: CommandResult;
  /** What `extension info` answers. */
  info?: CommandResult;
  /** gh's answer to the tree read, keyed by "OWNER/REPO". */
  trees?: Record<string, CommandResult>;
  /** gh's answer to `repos/OWNER/REPO`. */
  repos?: Record<string, CommandResult>;
  /** What init answers; by default it registers the folder as `epi-test`. */
  init?: (tmp: string) => CommandResult;
  /** Throw from this command instead of answering. */
  throwOn?: string;
  /** The registered workspaces `workspace list` shows. */
  workspaces?: (tmp: string) => Array<{ name: string; path: string }>;
}

const ok = (stdout: string): CommandResult => ({
  code: 0,
  stdout,
  stderr: "",
  timedOut: false,
});
const fail = (stdout: string, stderr = ""): CommandResult => ({
  code: 1,
  stdout,
  stderr,
  timedOut: false,
});

const MANIFEST = (name: string, version: string, extra = "") =>
  `# Read-only; regenerate via 'swamp extension pull'
manifestVersion: 1
name: '${name}'
version: ${version}
description: test
license: MIT
repository: 'https://github.com/puddle-works/puddleworks-capture'
models:
  - capture.ts
${extra}`;

const CAPTURE: Tree = {
  "manifest.yaml": MANIFEST("@puddleworks/capture", "2026.12.18.4"),
  "dependency-audit.json": "{}\n",
  "models/capture.ts": "export const a = 1;\n",
  "models/_lib/domain/index.ts": "export const b = 2;\n",
  "workflows/workflow-capture-latest-requests.yaml": "id: x\n",
  "files/README.md": "# Capture\n",
  "files/LICENSE": "MIT\n",
  "apps/capture/app.yaml": "name: capture\n",
  "apps/capture/dist/index.html": "<html></html>\n",
};

async function captureTree(changed: string[] = []): Promise<CommandResult> {
  const repoFiles: Record<string, string> = {
    "manifest.yaml": "name: '@puddleworks/capture'\n",
    "extensions/models/capture.ts": "export const a = 1;\n",
    "extensions/models/_lib/domain/index.ts": "export const b = 2;\n",
    "workflows/workflow-capture-latest-requests.yaml": "id: x\n",
    "README.md": "# Capture\n",
    "LICENSE": "MIT\n",
    "extensions/apps/capture/app.yaml": "name: capture\n",
  };
  const tree = [];
  for (const [path, text] of Object.entries(repoFiles)) {
    const sha = changed.includes(path)
      ? await gitBlob(text + "changed\n")
      : await gitBlob(text);
    tree.push({ path, type: "blob", sha });
  }
  tree.push({ path: "extensions", type: "tree", sha: "0".repeat(40) });
  return ok(JSON.stringify({ sha: "1".repeat(40), tree, truncated: false }));
}

function fake(options: FakeOptions = {}) {
  const calls: Call[] = [];
  const made: string[] = [];
  let tmpDir = "";
  const deps: Deps = {
    makeTempDir: async () => {
      tmpDir = await Deno.realPath(
        await Deno.makeTempDir({ prefix: "extension-pack-inspect-test-" }),
      );
      made.push(tmpDir);
      return tmpDir;
    },
    run: async (cmd, args, opts) => {
      calls.push({ cmd, args, timeoutMs: opts.timeoutMs });
      const key = `${cmd} ${args.slice(0, 2).join(" ")}`;
      if (options.throwOn && key.startsWith(options.throwOn)) {
        throw new Error(`${options.throwOn} blew up`);
      }
      if (cmd === "swamp" && args[0] === "repo" && args[1] === "init") {
        return options.init?.(args[2]) ?? ok(JSON.stringify({
          path: args[2],
          workspace: {
            registered: true,
            name: "epi-test",
            alreadyRegistered: false,
          },
        }));
      }
      if (cmd === "swamp" && args[0] === "extension" && args[1] === "pull") {
        if (options.pullFails) return options.pullFails;
        const ref = args[2];
        const name = ref.replace(/(?<=.)@.*$/, "");
        const dir = `${tmpDir}/.swamp/pulled-extensions/${name}`;
        for (const [path, text] of Object.entries(options.pulled ?? CAPTURE)) {
          await Deno.mkdir(`${dir}/${path}`.replace(/\/[^/]+$/, ""), {
            recursive: true,
          });
          await Deno.writeTextFile(`${dir}/${path}`, text);
        }
        for (const [skill, files] of Object.entries(options.skills ?? {})) {
          for (const [path, text] of Object.entries(files)) {
            const at = `${tmpDir}/.claude/skills/${skill}/${path}`;
            await Deno.mkdir(at.replace(/\/[^/]+$/, ""), { recursive: true });
            await Deno.writeTextFile(at, text);
          }
        }
        // Swamp's own skill that init copies in: never part of the answer.
        await Deno.mkdir(`${tmpDir}/.claude/skills/swamp`, { recursive: true });
        await Deno.writeTextFile(
          `${tmpDir}/.claude/skills/swamp/SKILL.md`,
          "x",
        );
        const version = options.version ??
          (ref.includes("@", 1) ? ref.split("@")[2] : "2026.12.18.4");
        return ok(
          JSON.stringify({ name, version, channel: "stable" }) + "\n" +
            JSON.stringify({ integrity: "verified", name, version }) + "\n" +
            JSON.stringify({ name, version, extractedFiles: [] }),
        );
      }
      if (cmd === "swamp" && args[0] === "extension" && args[1] === "info") {
        return options.info ?? ok(JSON.stringify({ name: args[2] }));
      }
      if (cmd === "swamp" && args[0] === "workspace" && args[1] === "list") {
        return ok(JSON.stringify({
          workspaces: options.workspaces?.(tmpDir) ?? [],
        }));
      }
      if (cmd === "swamp" && args[0] === "workspace" && args[1] === "remove") {
        return ok(JSON.stringify({ name: args[2] }));
      }
      if (cmd === "gh" && args[0] === "api") {
        const m = args[1].match(/^repos\/([^/]+\/[^/]+)(\/git\/trees\/main)?/);
        if (m && m[2]) {
          return options.trees?.[m[1]] ?? await captureTree();
        }
        if (m) return options.repos?.[m[1]] ?? ok(m[1]);
      }
      throw new Error(`unexpected command: ${cmd} ${args.join(" ")}`);
    },
  };
  return { deps, calls, made, tmp: () => tmpDir };
}

async function gone(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return false;
  } catch (e) {
    return e instanceof Deno.errors.NotFound;
  }
}

function only(items: Answer[]): Answer {
  assertEquals(items.length, 1);
  return items[0];
}

function fileStatus(answer: Answer, path: string): string | undefined {
  return answer.files.find((f) => f.path === path)?.status;
}

Deno.test("AC1: latest by default lists each shipped file with its size and the manifest version", async () => {
  const f = fake();
  const answer = only(
    await run({ extension: "@puddleworks/capture", version: "" }, {}, f.deps),
  );
  const pull = f.calls.find((c) => c.args[1] === "pull")!;
  assertEquals(pull.args, [
    "extension",
    "pull",
    "@puddleworks/capture",
    "--repo-dir",
    f.tmp(),
    "--json",
  ]);
  assertEquals(answer.found, true);
  assertEquals(answer.version, "2026.12.18.4");
  assertEquals(answer.manifest?.name, "@puddleworks/capture");
  assertEquals(answer.manifest?.version, "2026.12.18.4");
  assertEquals(answer.files.length, Object.keys(CAPTURE).length);
  assertEquals(
    answer.files.find((f) => f.path === "models/capture.ts")?.size,
    enc.encode(CAPTURE["models/capture.ts"]).length,
  );
  assertStringIncludes(answer.text, "@puddleworks/capture 2026.12.18.4");
  assertStringIncludes(
    answer.text,
    "manifest @puddleworks/capture 2026.12.18.4",
  );
  assertStringIncludes(answer.text, "models/capture.ts  20 B  same");
});

Deno.test("AC1: the manifest's top-level keys are reported in order", async () => {
  const f = fake();
  const answer = only(
    await run({ extension: "puddleworks/capture", version: "" }, {}, f.deps),
  );
  assertEquals(answer.manifest?.keys, [
    "manifestVersion",
    "name",
    "version",
    "description",
    "license",
    "repository",
    "models",
  ]);
  assertStringIncludes(answer.text, "keys: manifestVersion, name, version");
});

Deno.test("AC1: puddleworks/capture and @puddleworks/capture pull the same extension", () => {
  assertEquals(normaliseName("puddleworks/capture"), "@puddleworks/capture");
  assertEquals(normaliseName(" @puddleworks/capture "), "@puddleworks/capture");
  for (
    const bad of ["capture", "@puddleworks/", "--repo-dir", "a/b/c", "@A/B"]
  ) {
    let threw = false;
    try {
      normaliseName(bad);
    } catch {
      threw = true;
    }
    assert(threw, bad);
  }
});

Deno.test("AC1: a malformed name is refused before anything runs", async () => {
  const f = fake();
  await assertRejects(
    () => run({ extension: "--help", version: "" }, {}, f.deps),
    Error,
    "is not an extension name",
  );
  assertEquals(f.calls.length, 0);
  assertEquals(f.made.length, 0);
});

Deno.test("AC2: a version given is pulled and reported instead of the latest", async () => {
  const f = fake();
  const answer = only(
    await run(
      { extension: "puddleworks/capture", version: "2026.12.18.3" },
      {},
      f.deps,
    ),
  );
  const pull = f.calls.find((c) => c.args[1] === "pull")!;
  assertEquals(pull.args[2], "@puddleworks/capture@2026.12.18.3");
  assertEquals(answer.version, "2026.12.18.3");
  assertStringIncludes(answer.text, "@puddleworks/capture 2026.12.18.3");
});

Deno.test("AC2: a version that isn't a plain version is refused", async () => {
  const f = fake();
  await assertRejects(
    () => run({ extension: "puddleworks/capture", version: "-x" }, {}, f.deps),
    Error,
    "is not a version",
  );
  assertEquals(f.calls.length, 0);
});

Deno.test("AC3: each shipped file is marked same, changed or not in main by swamp's layout", async () => {
  const f = fake({
    trees: {
      "puddle-works/puddleworks-capture": await captureTree([
        "extensions/models/capture.ts",
      ]),
    },
  });
  const answer = only(
    await run({ extension: "puddleworks/capture", version: "" }, {}, f.deps),
  );
  assertEquals(fileStatus(answer, "models/capture.ts"), "changed");
  assertEquals(fileStatus(answer, "models/_lib/domain/index.ts"), "same");
  assertEquals(
    fileStatus(answer, "workflows/workflow-capture-latest-requests.yaml"),
    "same",
  );
  assertEquals(fileStatus(answer, "files/README.md"), "same");
  assertEquals(fileStatus(answer, "files/LICENSE"), "same");
  assertEquals(fileStatus(answer, "apps/capture/app.yaml"), "same");
  assertEquals(
    fileStatus(answer, "apps/capture/dist/index.html"),
    "not in main",
  );
  assertEquals(
    answer.files.find((x) => x.path === "files/README.md")?.repoPath,
    "README.md",
  );
  assertEquals(answer.counts, {
    same: 5,
    changed: 1,
    notInMain: 1,
    madeBySwamp: 2,
    notCompared: 0,
  });
  assertStringIncludes(
    answer.text,
    "against puddle-works/puddleworks-capture main: 5 same, 1 changed, 1 not in main, 2 made by swamp",
  );
  assertStringIncludes(answer.text, "models/capture.ts  20 B  changed");
  // One tree read covers every file.
  assertEquals(f.calls.filter((c) => c.cmd === "gh").length, 1);
  assertEquals(f.calls.find((c) => c.cmd === "gh")!.args, [
    "api",
    "repos/puddle-works/puddleworks-capture/git/trees/main?recursive=1",
  ]);
});

Deno.test("AC3: the manifest and dependency audit swamp writes are made by swamp, not compared", async () => {
  const f = fake();
  const answer = only(
    await run({ extension: "puddleworks/capture", version: "" }, {}, f.deps),
  );
  assertEquals(fileStatus(answer, "manifest.yaml"), "made by swamp");
  assertEquals(fileStatus(answer, "dependency-audit.json"), "made by swamp");
  assertStringIncludes(answer.text, "manifest.yaml  ");
});

Deno.test("AC3: swamp's layout maps every top-level folder to the source repo", () => {
  assertEquals(repoPaths("files/README.md"), ["README.md"]);
  assertEquals(repoPaths("files/docs/a.yaml"), ["docs/a.yaml"]);
  assertEquals(repoPaths("workflows/w.yaml"), [
    "workflows/w.yaml",
    "extensions/workflows/w.yaml",
  ]);
  assertEquals(repoPaths("models/m.ts"), [
    "extensions/models/m.ts",
    "models/m.ts",
  ]);
  assertEquals(repoPaths("lib/x.ts"), ["extensions/lib/x.ts", "lib/x.ts"]);
  assertEquals(repoPaths("contracts/c.ts"), [
    "extensions/contracts/c.ts",
    "contracts/c.ts",
  ]);
  assertEquals(repoPaths("webhooks/h.ts"), [
    "extensions/webhooks/h.ts",
    "webhooks/h.ts",
  ]);
  assertEquals(repoPaths("apps/a/app.yaml"), [
    "extensions/apps/a/app.yaml",
    "apps/a/app.yaml",
  ]);
  assertEquals(repoPaths("skills/factory-build/SKILL.md"), [
    ".claude/skills/factory-build/SKILL.md",
  ]);
});

Deno.test("AC3: a factory-shaped extension maps lib, contracts, webhooks and its skill", async () => {
  const pulled: Tree = {
    "manifest.yaml": MANIFEST(
      "@puddleworks/puddleworks-factory",
      "2026.12.09.1",
      "skills:\n  - factory-build\n",
    )
      .replace("puddleworks-capture", "puddleworks-factory"),
    "models/factory.ts": "m\n",
    "lib/render.ts": "r\n",
    "contracts/app_spec.ts": "c\n",
    "webhooks/hook.ts": "h\n",
    "workflows/workflow-build.yaml": "w\n",
  };
  const repo: Record<string, string> = {
    "extensions/models/factory.ts": "m\n",
    "extensions/lib/render.ts": "r\n",
    "extensions/contracts/app_spec.ts": "c\n",
    "extensions/webhooks/hook.ts": "h\n",
    "extensions/workflows/workflow-build.yaml": "w\n",
    ".claude/skills/factory-build/SKILL.md": "skill\n",
  };
  const tree = [];
  for (const [path, text] of Object.entries(repo)) {
    tree.push({ path, type: "blob", sha: await gitBlob(text) });
  }
  const f = fake({
    pulled,
    skills: { "factory-build": { "SKILL.md": "skill\n" } },
    version: "2026.12.09.1",
    trees: {
      "puddle-works/puddleworks-factory": ok(
        JSON.stringify({ tree, truncated: false }),
      ),
    },
  });
  const answer = only(
    await run(
      { extension: "puddleworks/puddleworks-factory", version: "" },
      {},
      f.deps,
    ),
  );
  for (
    const p of [
      "models/factory.ts",
      "lib/render.ts",
      "contracts/app_spec.ts",
      "webhooks/hook.ts",
      "workflows/workflow-build.yaml",
      "skills/factory-build/SKILL.md",
    ]
  ) {
    assertEquals(fileStatus(answer, p), "same", p);
  }
  assertEquals(
    answer.files.find((x) => x.path === "workflows/workflow-build.yaml")
      ?.repoPath,
    "extensions/workflows/workflow-build.yaml",
  );
  // swamp's own skills, which init copies in, are not shipped files.
  assertEquals(
    answer.files.some((x) => x.path.includes("skills/swamp")),
    false,
  );
});

Deno.test("AC3: a repository not on GitHub leaves every file not compared, with the reason", async () => {
  const pulled = {
    ...CAPTURE,
    "manifest.yaml": MANIFEST("@puddleworks/capture", "2026.12.18.4").replace(
      "https://github.com/puddle-works/puddleworks-capture",
      "https://gitlab.example/acme/capture",
    ),
  };
  const f = fake({ pulled });
  const answer = only(
    await run({ extension: "puddleworks/capture", version: "" }, {}, f.deps),
  );
  assertEquals(f.calls.filter((c) => c.cmd === "gh").length, 0);
  assertEquals(fileStatus(answer, "models/capture.ts"), "not compared");
  assertEquals(fileStatus(answer, "manifest.yaml"), "made by swamp");
  assertEquals(answer.counts.notCompared, Object.keys(CAPTURE).length - 2);
  assertStringIncludes(
    answer.text,
    "Not compared: the repository https://gitlab.example/acme/capture is not on GitHub.",
  );
});

Deno.test("AC3: a manifest with no repository leaves every file not compared", async () => {
  const pulled = {
    ...CAPTURE,
    "manifest.yaml": MANIFEST("@puddleworks/capture", "2026.12.18.4").replace(
      /repository: .*\n/,
      "",
    ),
  };
  const f = fake({ pulled });
  const answer = only(
    await run({ extension: "puddleworks/capture", version: "" }, {}, f.deps),
  );
  assertEquals(answer.repository, null);
  assertStringIncludes(
    answer.text,
    "Not compared: the manifest names no repository.",
  );
});

Deno.test("AC3: a GitHub repository with no main branch is said so, and the run succeeds", async () => {
  const f = fake({
    trees: {
      "puddle-works/puddleworks-capture": fail(
        "",
        "gh: Not Found (HTTP 404)",
      ),
    },
  });
  const answer = only(
    await run({ extension: "puddleworks/capture", version: "" }, {}, f.deps),
  );
  assertEquals(fileStatus(answer, "models/capture.ts"), "not compared");
  assertStringIncludes(
    answer.text,
    "Not compared: puddle-works/puddleworks-capture has no main branch.",
  );
  assertEquals(f.calls.filter((c) => c.cmd === "gh")[1].args, [
    "api",
    "repos/puddle-works/puddleworks-capture",
    "--jq",
    ".full_name",
  ]);
});

Deno.test("AC3: a tree read that fails for another reason is not called a missing main branch", async () => {
  const f = fake({
    trees: {
      "puddle-works/puddleworks-capture": fail(
        "",
        "gh: Server Error (HTTP 502)",
      ),
    },
  });
  const answer = only(
    await run({ extension: "puddleworks/capture", version: "" }, {}, f.deps),
  );
  assertEquals(fileStatus(answer, "models/capture.ts"), "not compared");
  assert(!answer.text.includes("has no main branch"), answer.text);
  assertStringIncludes(
    answer.text,
    "Not compared: gh could not read the files in puddle-works/puddleworks-capture main: gh: Server Error (HTTP 502)",
  );
});

Deno.test("AC3: a GitHub repository gh can't read is said so, with gh's message", async () => {
  const f = fake({
    trees: {
      "puddle-works/puddleworks-capture": fail("", "gh: Not Found (HTTP 404)"),
    },
    repos: {
      "puddle-works/puddleworks-capture": fail("", "gh: Not Found (HTTP 404)"),
    },
  });
  const answer = only(
    await run({ extension: "puddleworks/capture", version: "" }, {}, f.deps),
  );
  assertStringIncludes(
    answer.text,
    "Not compared: gh could not read puddle-works/puddleworks-capture (it is not there, or this sign-in can't see it): gh: Not Found (HTTP 404)",
  );
});

Deno.test("AC3: a truncated tree leaves every file not compared", async () => {
  const f = fake({
    trees: {
      "puddle-works/puddleworks-capture": ok(
        JSON.stringify({ tree: [], truncated: true }),
      ),
    },
  });
  const answer = only(
    await run({ extension: "puddleworks/capture", version: "" }, {}, f.deps),
  );
  assertEquals(fileStatus(answer, "models/capture.ts"), "not compared");
  assertStringIncludes(answer.text, "too many files for one read");
});

Deno.test("AC4: an extension that is not in the registry gives no items, so the answer is the agreed one", async () => {
  const f = fake({
    pullFails: fail(JSON.stringify({
      error:
        "Extension @puddleworks/no-such-thing-xyz not found in the registry.",
    })),
  });
  const items = await run(
    { extension: "puddleworks/no-such-thing-xyz", version: "" },
    {},
    f.deps,
  );
  assertEquals(items, []);
  const wf = parseYaml(
    await Deno.readTextFile(
      new URL(
        "../../workflows/workflow-extension-pack-inspect-recipe.yaml",
        import.meta.url,
      ),
    ),
  ) as { tags: Record<string, string> };
  const tag = JSON.parse(wf.tags.puddlerouterRecipe);
  assertEquals(tag.empty, "No such extension in the registry.");
});

Deno.test("AC4: swamp's not-found error on stderr, as real swamp writes it, is read too", async () => {
  const f = fake({
    pullFails: fail(
      "",
      JSON.stringify(
        {
          error:
            "Extension @puddleworks/no-such-thing not found in the registry.",
        },
        null,
        2,
      ) + "\n",
    ),
  });
  assertEquals(
    await run(
      { extension: "puddleworks/no-such-thing", version: "" },
      {},
      f.deps,
    ),
    [],
  );
});

Deno.test("AC4: a version of an extension that exists, missing from the registry, is said so", async () => {
  const f = fake({
    pullFails: fail(JSON.stringify({
      error:
        "Extension @puddleworks/capture@1999.01.01.1 not found in the registry.",
    })),
  });
  const answer = only(
    await run(
      { extension: "puddleworks/capture", version: "1999.01.01.1" },
      {},
      f.deps,
    ),
  );
  assertEquals(answer.found, false);
  assertEquals(
    answer.text,
    "No such version of @puddleworks/capture in the registry.",
  );
  assertEquals(f.calls.find((c) => c.args[1] === "info")!.args, [
    "extension",
    "info",
    "@puddleworks/capture",
    "--json",
  ]);
});

Deno.test("AC4: a missing version of a missing extension is the missing extension", async () => {
  const f = fake({
    pullFails: fail(JSON.stringify({
      error: "Extension @puddleworks/nope@1.0.0 not found in the registry.",
    })),
    info: fail(JSON.stringify({
      error: "Extension @puddleworks/nope not found in the registry.",
    })),
  });
  assertEquals(
    await run({ extension: "puddleworks/nope", version: "1.0.0" }, {}, f.deps),
    [],
  );
});

Deno.test("AC4: another extension's 'not found' (a dependency) is an error, not the agreed answer", async () => {
  const f = fake({
    pullFails: fail(JSON.stringify({
      error: "Extension @someone/gone not found in the registry.",
    })),
  });
  await assertRejects(
    () => run({ extension: "puddleworks/capture", version: "" }, {}, f.deps),
    Error,
    "@someone/gone not found",
  );
});

Deno.test("AC5: the temp repo and its workspace entry are removed after a run that succeeded", async () => {
  const f = fake();
  await run({ extension: "puddleworks/capture", version: "" }, {}, f.deps);
  assertEquals(f.made.length, 1);
  assert(await gone(f.made[0]));
  const init = f.calls.find((c) => c.args[1] === "init")!;
  assertEquals(init.args, ["repo", "init", f.made[0], "--json", "--no-vault"]);
  const remove = f.calls.filter((c) => c.args[0] === "workspace");
  assertEquals(remove.map((c) => c.args), [[
    "workspace",
    "remove",
    "epi-test",
    "--json",
  ]]);
});

Deno.test("AC5: the temp repo and its workspace entry are removed after a not-found run", async () => {
  const f = fake({
    pullFails: fail(JSON.stringify({
      error: "Extension @puddleworks/nope not found in the registry.",
    })),
  });
  await run({ extension: "puddleworks/nope", version: "" }, {}, f.deps);
  assert(await gone(f.made[0]));
  assert(f.calls.some((c) => c.args[1] === "remove"));
});

Deno.test("AC5: the temp repo and its workspace entry are removed when pull fails", async () => {
  const f = fake({ pullFails: fail("", "registry unreachable") });
  await assertRejects(
    () => run({ extension: "puddleworks/capture", version: "" }, {}, f.deps),
    Error,
    "registry unreachable",
  );
  assert(await gone(f.made[0]));
  assert(f.calls.some((c) => c.args[1] === "remove"));
});

Deno.test("AC5: the temp repo and its workspace entry are removed when gh throws", async () => {
  const f = fake({ throwOn: "gh api" });
  await assertRejects(
    () => run({ extension: "puddleworks/capture", version: "" }, {}, f.deps),
    Error,
    "gh api blew up",
  );
  assert(await gone(f.made[0]));
  assert(f.calls.some((c) => c.args[1] === "remove"));
});

Deno.test("AC5: a command that hangs is stopped at its limit and the temp repo is still removed", async () => {
  const f = fake({
    pullFails: { code: null, stdout: "", stderr: "", timedOut: true },
  });
  await assertRejects(
    () => run({ extension: "puddleworks/capture", version: "" }, {}, f.deps),
    Error,
    "did not finish in time",
  );
  assert(await gone(f.made[0]));
  assert(f.calls.some((c) => c.args[1] === "remove"));
});

Deno.test("AC5: every command has a time limit, and all of them fit inside the recipe's limit", async () => {
  const f = fake();
  await run({ extension: "puddleworks/capture", version: "" }, {}, f.deps);
  for (const c of f.calls) {
    assert(c.timeoutMs > 0 && c.timeoutMs <= 40_000, `${c.args.join(" ")}`);
  }
  const work = f.calls.filter((c) => c.args[0] !== "workspace");
  const clean = f.calls.filter((c) => c.args[0] === "workspace");
  assert(Math.max(...work.map((c) => c.timeoutMs)) <= 40_000);
  assert(clean.every((c) => c.timeoutMs <= 10_000));
});

Deno.test("AC5: when init gives no workspace name, the entry is found by the temp folder's path and removed", async () => {
  const f = fake({
    init: () => fail("not json", "init fell over"),
    workspaces: (tmp) => [
      { name: "someone-else", path: "/elsewhere" },
      { name: "epi-found", path: tmp },
    ],
  });
  await assertRejects(
    () => run({ extension: "puddleworks/capture", version: "" }, {}, f.deps),
    Error,
    "init fell over",
  );
  assert(await gone(f.made[0]));
  const removes = f.calls.filter((c) => c.args[1] === "remove");
  assertEquals(removes.map((c) => c.args[2]), ["epi-found"]);
});

Deno.test("AC5: a workspace that was already registered is left alone", async () => {
  const f = fake({
    init: (tmp) =>
      ok(JSON.stringify({
        path: tmp,
        workspace: { registered: true, name: "kept", alreadyRegistered: true },
      })),
  });
  await run({ extension: "puddleworks/capture", version: "" }, {}, f.deps);
  assertEquals(f.calls.filter((c) => c.args[0] === "workspace").length, 0);
});

Deno.test("AC5: a workspace entry that can't be removed is reported, not hidden", async () => {
  const base = fake();
  const deps: Deps = {
    ...base.deps,
    run: (cmd, args, opts) =>
      args[0] === "workspace" && args[1] === "remove"
        ? Promise.resolve(fail("", "workspace is locked"))
        : base.deps.run(cmd, args, opts),
  };
  const answer = only(
    await run({ extension: "puddleworks/capture", version: "" }, {}, deps),
  );
  assertStringIncludes(answer.text, "workspace is locked");
  assert(await gone(base.made[0]));
});

Deno.test("blob hashes match git hash-object", async () => {
  assertEquals(
    await blobHash(enc.encode("hello\n")),
    "ce013625030ba8dba906f756967f9e9ca394464a",
  );
  assertEquals(
    await blobHash(new Uint8Array()),
    "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391",
  );
});

// ---------------------------------------------------------------------------
// The recipe.
// ---------------------------------------------------------------------------

async function recipeTag() {
  const wf = parseYaml(
    await Deno.readTextFile(
      new URL(
        "../../workflows/workflow-extension-pack-inspect-recipe.yaml",
        import.meta.url,
      ),
    ),
  ) as { tags: Record<string, string> };
  return JSON.parse(wf.tags.puddlerouterRecipe) as {
    pattern: string;
    each: { path: string; line: string };
    template: string;
    empty: string;
  };
}

/** Renders a result the way @puddleworks/recipes does: 20 items of each at most. */
function render(
  tag: Awaited<ReturnType<typeof recipeTag>>,
  attrs: Record<string, unknown>,
): string {
  const fill = (t: string, v: Record<string, unknown>) =>
    t.replace(/\{(\w+)\}/g, (_m, k: string) => String(v[k] ?? ""));
  const list = (attrs[tag.each.path] as Record<string, unknown>[]) ?? [];
  if (list.length === 0) return tag.empty;
  const lines = list.slice(0, 20).map((i) => fill(tag.each.line, i))
    .concat(list.length > 20 ? [`… and ${list.length - 20} more`] : [])
    .join("\n");
  return fill(tag.template, { ...attrs, count: list.length, lines });
}

Deno.test("recipe: both agreed phrases match and pass the extension", async () => {
  const tag = await recipeTag();
  const re = new RegExp(tag.pattern, "i");
  assertEquals(
    "what does puddleworks/capture ship".match(re)?.[1],
    "puddleworks/capture",
  );
  assertEquals(
    "inspect puddleworks/recipes".match(re)?.[1],
    "puddleworks/recipes",
  );
  assert(!tag.each.line.includes("TODO"));
});

Deno.test("recipe: closing punctuation is not taken as part of the name", async () => {
  const tag = await recipeTag();
  const re = new RegExp(tag.pattern, "i");
  const cases: Array<[string, string]> = [
    ["inspect puddleworks/recipes.", "puddleworks/recipes"],
    ["what does puddleworks/capture ship?", "puddleworks/capture"],
    ["inspect puddleworks/recipes?!", "puddleworks/recipes"],
    ["inspect puddleworks/extension-pack-inspect.", "puddleworks/extension-pack-inspect"],
    ["inspect puddleworks/std.yaml", "puddleworks/std.yaml"],
  ];
  for (const [phrase, want] of cases) {
    assertEquals(phrase.match(re)?.[1], want, phrase);
  }
});

Deno.test("recipe: a 67-file answer is shown whole, not cut at 20 items", async () => {
  const pulled: Tree = { "manifest.yaml": CAPTURE["manifest.yaml"] };
  for (let i = 0; i < 66; i++) pulled[`models/_lib/f${i}.ts`] = `x${i}\n`;
  const f = fake({ pulled });
  const items = await run(
    { extension: "puddleworks/capture", version: "" },
    {},
    f.deps,
  );
  const text = render(await recipeTag(), { items });
  assertEquals(text.includes("more"), false);
  for (let i = 0; i < 66; i++) {
    assertStringIncludes(text, `models/_lib/f${i}.ts`);
  }
  assertStringIncludes(text, "67 files");
  assertMatch(text, /^@puddleworks\/capture 2026\.12\.18\.4/);
});

Deno.test("recipe: a missing extension renders the agreed answer", async () => {
  assertEquals(
    render(await recipeTag(), { items: [] }),
    "No such extension in the registry.",
  );
});
