import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  ValidationError,
  analyzeIssueRisk,
  buildReleaseChecklist,
  mapPrBlastRadius,
} from "../src/riskEngine.js";
import { ACTION_KEYS, run } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

// Parse the manifest's block-style YAML subset: two-space indentation, mappings,
// lists, plain/quoted scalars, and literal blocks. Reject unsupported syntax.
function parseManifestYaml(source) {
  const lines = source.split(/\r?\n/);
  const mappingEntry = /^([a-zA-Z0-9_-]+(?::[a-zA-Z0-9_-]+)*):(?: +(.*)|$)/;
  let cursor = 0;

  function peek() {
    while (cursor < lines.length && /^ *(#.*)?$/.test(lines[cursor])) cursor += 1;
    if (cursor === lines.length) return undefined;
    const indent = lines[cursor].match(/^ */)[0].length;
    assert.ok(indent % 2 === 0 && !lines[cursor].includes("\t"), `Invalid indentation on line ${cursor + 1}`);
    return { indent, text: lines[cursor].slice(indent).trimEnd() };
  }

  function readScalar(value) {
    if (value === "true") return true;
    if (value === "false") return false;
    if (value === "null" || value === "~") return null;
    if (/^-?(0|[1-9]\d*)$/.test(value)) return Number(value);
    if (value.startsWith('"')) {
      const parsed = JSON.parse(value);
      assert.equal(typeof parsed, "string");
      return parsed;
    }
    if (value.startsWith("'")) {
      assert.match(value, /^'(?:[^']|'')*'$/);
      return value.slice(1, -1).replace(/''/g, "'");
    }
    assert.ok(
      value && !/^[&*![\]{}>|%@#~]|^-(?:\s|$)|:\s|:$|\s#/.test(value),
      `Unsupported YAML scalar: ${value}`
    );
    return value;
  }

  function readValue(value, indent) {
    if (value === undefined) return readNode(indent + 2);
    if (value !== "|") return readScalar(value);

    const block = [];
    const padding = " ".repeat(indent + 2);
    while (cursor < lines.length) {
      const line = lines[cursor];
      if (line.trim() && !line.startsWith(padding)) break;
      block.push(line.slice(padding.length));
      cursor += 1;
    }
    assert.ok(block.some((line) => line.trim()), "Expected a literal block");
    return block.join("\n").replace(/\n*$/, "\n");
  }

  function readMap(indent, firstEntry) {
    const entries = Object.create(null);
    function addEntry(text) {
      const match = text.match(mappingEntry);
      assert.ok(match, `Expected a YAML mapping entry: ${text}`);
      const [, key, value] = match;
      assert.ok(!Object.hasOwn(entries, key), `Duplicate YAML key: ${key}`);
      entries[key] = readValue(value, indent);
    }

    if (firstEntry !== undefined) addEntry(firstEntry);
    while (peek()?.indent === indent) {
      const { text } = peek();
      cursor += 1;
      addEntry(text);
    }
    return entries;
  }

  function readNode(indent) {
    const line = peek();
    assert.equal(line?.indent, indent, "Expected an indented YAML value");
    if (!line.text.startsWith("- ")) return readMap(indent);

    const items = [];
    while (peek()?.indent === indent) {
      const { text } = peek();
      assert.ok(text.startsWith("- "), "Expected a YAML list item");
      cursor += 1;
      const value = text.slice(2);
      items.push(mappingEntry.test(value) ? readMap(indent + 2, value) : readScalar(value));
    }
    return items;
  }

  const result = readNode(0);
  assert.equal(peek(), undefined, "Unexpected content after the YAML document");
  return result;
}

const APP_ARI = /^ari:cloud:ecosystem::app\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
const FORGE_INPUT_TYPES = new Set(["string", "integer", "number", "boolean"]);

function assertDeployReady(manifest) {
  assertManifestContract(manifest);
  const id = manifest.app?.id;
  assert.match(id, APP_ARI, "Expected a Forge app ARI");
  const [, uuid] = APP_ARI.exec(id);
  assert.ok(!/^0+$/.test(uuid.replaceAll("-", "")), "Register the Forge app before deploying");
}

function indexModules(entries, type) {
  assert.ok(Array.isArray(entries) && entries.length > 0, `Expected ${type} modules`);
  const byKey = new Map();
  for (const entry of entries) {
    assert.match(entry.key, /^[a-zA-Z0-9_-]+$/);
    assert.ok(!byKey.has(entry.key), `Duplicate ${type} module key: ${entry.key}`);
    byKey.set(entry.key, entry);
  }
  return byKey;
}

function assertManifestContract(manifest) {
  assert.match(manifest.app?.id, APP_ARI);
  assert.equal(manifest.app.runtime?.name, "nodejs22.x");
  assert.ok(Array.isArray(manifest.permissions?.scopes));
  assert.ok(manifest.permissions?.scopes.includes("read:jira-work"));

  const { "rovo:mcp": mcpModules, "rovo:agent": agentModules, action, function: fn } = manifest.modules;
  assert.equal(indexModules(mcpModules, "rovo:mcp").size, 1);
  const [mcp] = mcpModules;
  assert.deepEqual(Object.keys(mcp).sort(), ["key", "name", "tools"]);
  assert.equal(typeof mcp.name, "string");
  assert.ok(mcp.name.length > 0 && mcp.name.length <= 30);
  assert.ok(Array.isArray(mcp.tools) && mcp.tools.length > 0 && mcp.tools.length <= 20);

  const actions = indexModules(action, "action");
  const functions = indexModules(fn, "function");
  for (const agent of indexModules(agentModules, "rovo:agent").values()) {
    assert.ok(typeof agent.name === "string" && agent.name.trim().length > 0);
    assert.ok(typeof agent.description === "string" && agent.description.trim().length > 0);
    assert.ok(
      typeof agent.prompt === "string" && agent.prompt.trim().length > 0,
      "rovo:agent requires a non-empty prompt"
    );
    assert.ok(Array.isArray(agent.actions) && agent.actions.length > 0);
    for (const key of agent.actions) assert.ok(actions.has(key), `Unknown agent action: ${key}`);
  }
  for (const tool of mcp.tools) assert.ok(actions.has(tool), `Unknown MCP tool: ${tool}`);
  for (const entry of functions.values()) {
    assert.ok(typeof entry.handler === "string" && entry.handler.trim().length > 0);
  }
  for (const entry of actions.values()) {
    assert.ok(functions.has(entry.function), `Unknown function: ${entry.function}`);
    assert.equal(entry.actionVerb, "GET");
    assert.ok(typeof entry.name === "string" && entry.name.trim().length > 0);
    assert.ok(typeof entry.description === "string" && entry.description.trim().length > 0);
    for (const [name, input] of Object.entries(entry.inputs)) {
      assert.ok(FORGE_INPUT_TYPES.has(input.type), `Unsupported input type for ${name}: ${input.type}`);
      assert.equal(typeof input.required, "boolean");
      assert.ok(typeof input.title === "string" && input.title.trim().length > 0);
      assert.ok(typeof input.description === "string" && input.description.trim().length > 0);
    }
  }
}

describe("Forge manifest and deployment", () => {
  const manifestText = fs.readFileSync(path.join(ROOT_DIR, "manifest.yml"), "utf8");

  it("validates the modules, tool input shapes, and references for both Forge versions", () => {
    const manifest = parseManifestYaml(manifestText);
    assertManifestContract(manifest);
    const tools = Object.values(ACTION_KEYS);
    assert.deepEqual(manifest.modules["rovo:mcp"][0].tools, tools);
    assert.deepEqual(manifest.modules["rovo:agent"][0].actions, tools);
    assert.equal(manifest.modules.function[0].handler, "index.run");

    const expectedTypes = [
      { labels: "string", criticalModules: "string", linkedPrCount: "integer", dependencyCount: "integer" },
      { changedFiles: "string", serviceBoundaries: "string", testCoveragePct: "number" },
      { issueAnalyses: "string", prBlastMaps: "string" },
    ];
    for (const [i, key] of tools.entries()) {
      const { inputs } = manifest.modules.action.find((entry) => entry.key === key);
      for (const [field, type] of Object.entries(expectedTypes[i])) assert.equal(inputs[field].type, type);
    }
  });

  it("rejects malformed YAML and manifest schema regressions", () => {
    assert.throws(() => parseManifestYaml("app:\n  id: first\n  id: second\n"), /Duplicate YAML key/);
    assert.throws(() => parseManifestYaml("app:\n   id: invalid\n"), /Invalid indentation/);
    assert.throws(() => parseManifestYaml("app: [invalid, flow]\n"), /Unsupported YAML scalar/);
    const mutations = [
      (manifest) => { manifest.modules["rovo:mcp"][0].description = "Unsupported"; },
      (manifest) => { manifest.modules["rovo:mcp"][0].name = "x".repeat(31); },
      (manifest) => { manifest.modules["rovo:mcp"][0].tools = Array(21).fill(ACTION_KEYS.ANALYZE_ISSUE_RISK); },
      (manifest) => { manifest.modules["rovo:mcp"][0].tools.push("unknown-tool"); },
      (manifest) => { manifest.modules["rovo:agent"][0].actions.push("unknown-action"); },
      (manifest) => { delete manifest.modules["rovo:agent"][0].prompt; },
      (manifest) => { manifest.modules["rovo:agent"][0].prompt = "   \n"; },
      (manifest) => { delete manifest.modules["rovo:agent"][0].name; },
      (manifest) => { manifest.modules.action[0].function = "unknown-function"; },
      (manifest) => { manifest.modules.action[0].inputs.labels.type = "array"; },
      (manifest) => { manifest.modules.action[1].inputs.serviceBoundaries.type = "object"; },
      (manifest) => { manifest.app.id = "ari:cloud:ecosystem::app/invalid"; },
    ];
    for (const mutate of mutations) {
      const manifest = parseManifestYaml(manifestText);
      mutate(manifest);
      assert.throws(() => assertManifestContract(manifest), assert.AssertionError);
    }
  });

  it("rejects a placeholder app ID at deployment and accepts a registered ID format", () => {
    const manifest = parseManifestYaml(manifestText);
    manifest.app.id = "ari:cloud:ecosystem::app/00000000-0000-0000-0000-000000000000";
    assertManifestContract(manifest);
    assert.throws(() => assertDeployReady(manifest), /Register the Forge app/);
    manifest.app.id = "ari:cloud:ecosystem::app/12345678-1234-4234-9234-123456789abc";
    assertManifestContract(manifest);
    assertDeployReady(manifest);
    delete manifest.modules["rovo:agent"][0].prompt;
    assert.throws(() => assertDeployReady(manifest), /non-empty prompt/);
  });

  if (process.env.RELEASEPULSE_REQUIRE_REGISTERED_APP === "1") {
    it("requires a registered app ID in the deployment manifest", () => {
      assertDeployReady(parseManifestYaml(manifestText));
    });
  }

  it("contains zero hardcoded secrets across project files", () => {
    const filesToScan = [
      "manifest.yml",
      "package.json",
      "src/riskEngine.js",
      "src/index.js",
      "test/riskEngine.test.js",
      "README.md",
      "SKILL.md",
    ];
    const secretPatterns = [
      /Bearer\s+[A-Za-z0-9._-]{12,}/,
      /ghp_[A-Za-z0-9]{20,}/,
      /xoxb-[A-Za-z0-9-]+/,
      /AIza[0-9A-Za-z_-]{20,}/,
      /AKIA[0-9A-Z]{16}/,
      /sk-[A-Za-z0-9]{20,}/,
    ];
    for (const relPath of filesToScan) {
      const content = fs.readFileSync(path.join(ROOT_DIR, relPath), "utf8");
      for (const pattern of secretPatterns) {
        assert.equal(pattern.test(content), false, `Potential secret matched ${pattern} in ${relPath}`);
      }
    }
  });
});

describe("analyzeIssueRisk", () => {
  it("scores a low-risk documentation/minor issue as LOW", () => {
    const res = analyzeIssueRisk({
      issueKey: "PROJ-101",
      summary: "Update onboarding typo in tooltip",
      priority: "Low",
      labels: ["copy"],
      linkedPrCount: 1,
      dependencyCount: 0,
      criticalModules: [],
    });
    assert.equal(res.issueKey, "PROJ-101");
    assert.equal(res.riskLevel, "LOW");
    assert.ok(res.riskScore >= 0 && res.riskScore < 25);
    assert.ok(res.mitigations.length >= 1);
  });

  it("scores a high-priority migration/auth issue with dependencies as CRITICAL", () => {
    const res = analyzeIssueRisk({
      issueKey: "PROJ-999",
      summary: "Hotfix auth schema migration after prod incident",
      description: "Requires breaking token validation update and rollback plan.",
      priority: "Highest",
      labels: ["security", "migration"],
      linkedPrCount: 3,
      dependencyCount: 2,
      criticalModules: ["auth", "billing"],
    });
    assert.equal(res.riskLevel, "CRITICAL");
    assert.ok(res.riskScore >= 75 && res.riskScore <= 100);
    assert.ok(res.drivers.includes("keyword:migration"));
    assert.ok(res.drivers.includes("keyword:auth"));
  });

  it("throws ValidationError on missing issueKey or invalid types", () => {
    assert.throws(() => analyzeIssueRisk({}), ValidationError);
    assert.throws(() => analyzeIssueRisk({ issueKey: "PROJ-1", linkedPrCount: -1 }), ValidationError);
    assert.throws(() => analyzeIssueRisk({ issueKey: "PROJ-1", priority: "UnknownPrio" }), ValidationError);
    assert.throws(() => analyzeIssueRisk(null), ValidationError);
  });

  it("requires safe integer counts and bounds issue arrays and text", () => {
    const issueKey = "PROJ-1";
    for (const field of ["linkedPrCount", "dependencyCount"]) {
      for (const count of [-1, 0.5, NaN, Infinity, "3", null, Number.MAX_SAFE_INTEGER + 1]) {
        assert.throws(() => analyzeIssueRisk({ issueKey, [field]: count }), ValidationError);
      }
      assert.doesNotThrow(() => analyzeIssueRisk({ issueKey, [field]: Number.MAX_SAFE_INTEGER }));
    }
    for (const input of [
      { issueKey: "not an issue key" },
      { issueKey: `P${"X".repeat(128)}-1` },
      { summary: " ".repeat(513) },
      { description: "x".repeat(10_001) },
      { labels: Array(51).fill("label") },
      { labels: ["x".repeat(129)] },
      { labels: '["migration"]' },
      { criticalModules: Array(51).fill("module") },
      { criticalModules: Array(1) },
    ]) {
      assert.throws(() => analyzeIssueRisk({ issueKey, ...input }), ValidationError);
    }
  });

  it("defaults missing, null, blank, and whitespace-only optional Jira fields", () => {
    // Jira often omits optional fields entirely, serializes them as null, or
    // carries a blank string; none of these may crash scoring or reject the call.
    for (const input of [
      { issueKey: "PROJ-1" },
      { issueKey: "PROJ-1", summary: null, description: null, priority: null },
      { issueKey: "PROJ-1", summary: "", description: "", priority: "" },
      { issueKey: "PROJ-1", priority: "   " },
    ]) {
      const res = analyzeIssueRisk(input);
      assert.equal(res.riskLevel, "MEDIUM");
      assert.equal(res.riskScore, 25);
      assert.deepEqual(res.drivers, ["priority:Medium"]);
    }
    const res = analyzeIssueRisk({ issueKey: "PROJ-1", summary: null, priority: "High" });
    assert.equal(res.drivers[0], "priority:High");
  });

  it("still rejects non-string and unknown non-blank priorities", () => {
    for (const priority of [42, true, {}, [], "UnknownPrio", " medium-high "]) {
      assert.throws(() => analyzeIssueRisk({ issueKey: "PROJ-1", priority }), ValidationError);
    }
  });
});

describe("mapPrBlastRadius", () => {
  it("detects core, migration, permission flags and low coverage", () => {
    const res = mapPrBlastRadius({
      changedFiles: [
        "src/core/engine.js",
        "migrations/0042_add_roles.sql",
        "src/auth/rbac/policy.js",
      ],
      testCoveragePct: 55,
    });
    assert.equal(res.fileCount, 3);
    assert.equal(res.flags.touchesCorePath, true);
    assert.equal(res.flags.touchesMigration, true);
    assert.equal(res.flags.touchesPermissions, true);
    assert.equal(res.flags.lowTestCoverage, true);
    assert.equal(res.blastLevel, "CRITICAL");
    assert.ok(res.subsystems.length >= 1);
  });

  it("handles empty changedFiles gracefully as LOW blast radius", () => {
    const res = mapPrBlastRadius({ changedFiles: [] });
    assert.equal(res.fileCount, 0);
    assert.equal(res.blastScore, 0);
    assert.equal(res.blastLevel, "LOW");
    assert.deepEqual(res.subsystems, []);
  });

  it("throws ValidationError when changedFiles is missing or invalid", () => {
    assert.throws(() => mapPrBlastRadius({}), ValidationError);
    assert.throws(() => mapPrBlastRadius({ changedFiles: [""] }), ValidationError);
    assert.throws(() => mapPrBlastRadius({ changedFiles: ["a.js"], testCoveragePct: 120 }), ValidationError);
  });

  it("bounds paths, boundaries, and prefixes and retains numeric coverage", () => {
    const changedFiles = ["svc/core.js"];
    for (const input of [
      { changedFiles: Array(501).fill("a.js") },
      { changedFiles: ["x".repeat(513)] },
      { changedFiles: '["svc/core.js"]' },
      { serviceBoundaries: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [i, ["svc/"]])) },
      { serviceBoundaries: { ["x".repeat(129)]: ["svc/"] } },
      { serviceBoundaries: { " ": ["svc/"] } },
      { serviceBoundaries: { svc: Array(33).fill("svc/") } },
      { serviceBoundaries: { svc: ["x".repeat(513)] } },
      { serviceBoundaries: { svc: null } },
      { serviceBoundaries: new Date() },
      { testCoveragePct: "69.5" },
      { testCoveragePct: NaN },
    ]) {
      assert.throws(() => mapPrBlastRadius({ changedFiles, ...input }), ValidationError);
    }
    assert.equal(mapPrBlastRadius({ changedFiles, testCoveragePct: 69.5 }).flags.lowTestCoverage, true);
    assert.equal(mapPrBlastRadius({ changedFiles, testCoveragePct: 70 }).flags.lowTestCoverage, false);
  });

  it("canonicalizes separators, leading ./ and /, and dedupes repeated paths", () => {
    const res = mapPrBlastRadius({
      changedFiles: [
        "ui/widget.jsx",
        "./ui/widget.jsx",
        "/ui/widget.jsx",
        "ui\\widget.jsx",
        ".//ui\\widget.jsx",
        "./docs/readme.md",
      ],
      testCoveragePct: 90,
    });
    assert.equal(res.fileCount, 2);
    assert.deepEqual(res.subsystems, ["docs", "ui"]);
    // 2 files -> 2*3 = 6 blast base points, not 6*3.
    assert.equal(res.blastScore, 6 + 12);
  });

  it("rejects paths and prefixes that normalize to empty strings", () => {
    assert.throws(() => mapPrBlastRadius({ changedFiles: ["/"] }), ValidationError);
    assert.throws(() => mapPrBlastRadius({ changedFiles: ["./"] }), ValidationError);
    assert.throws(() => mapPrBlastRadius({ changedFiles: [".\\"] }), ValidationError);
    assert.throws(
      () => mapPrBlastRadius({ changedFiles: ["a.js"], serviceBoundaries: { svc: ["/"] } }),
      ValidationError
    );
    assert.throws(
      () => mapPrBlastRadius({ changedFiles: ["a.js"], serviceBoundaries: { svc: ["./"] } }),
      ValidationError
    );
  });

  it("treats ./ and / boundary prefixes identically to canonical prefixes and dedupes them", () => {
    const serviceBoundaries = JSON.parse('{"svc":["./api/","api/","\\\\api\\\\"]}');
    const res = mapPrBlastRadius({ changedFiles: ["api/server.js"], serviceBoundaries });
    assert.deepEqual(res.subsystems, ["svc"]);
  });

  it("treats prototype-polluting keys in inputs as inert ordinary data", () => {
    // __proto__/constructor/prototype must never reach Object prototype mutation
    // paths: custom boundaries are stored in a Map and lookups use own-property checks.
    const before = {}.polluted;
    const res = mapPrBlastRadius({
      changedFiles: ["proto/file.js"],
      serviceBoundaries: JSON.parse('{"__proto__":["proto/"],"prototype":["proto2/"],"constructor":["proto3/"]}'),
    });
    assert.deepEqual(res.subsystems, ["__proto__"]);
    assert.equal({}.polluted, before);
    assert.equal(Object.getPrototypeOf({}), Object.prototype);
  });

  it("does not confuse absolute-looking and dot-prefixed paths with different files", () => {
    const res = mapPrBlastRadius({ changedFiles: ["./core/engine.js", "core/engine.js"] });
    assert.equal(res.fileCount, 1);
    assert.equal(res.flags.touchesCorePath, true);
  });

  it("matches custom boundaries named __proto__ and constructor as ordinary data", () => {
    const serviceBoundaries = JSON.parse('{"__proto__":["alpha/"],"constructor":["./beta/"]}');
    const result = mapPrBlastRadius({ changedFiles: ["alpha/a.js", "beta\\b.js"], serviceBoundaries });
    assert.deepEqual(result.subsystems, ["__proto__", "constructor"]);
    assert.equal(Object.getPrototypeOf(serviceBoundaries), Object.prototype);
    assert.equal(Object.getPrototypeOf({}), Object.prototype);
  });

  it("groups unmatched paths by top-level directory or repository root", () => {
    const result = mapPrBlastRadius({ changedFiles: ["CHANGELOG.md", "unmapped/docs.md"] });
    assert.deepEqual(result.subsystems, ["root", "unmapped"]);
  });
});

describe("buildReleaseChecklist", () => {
  it("returns READY when no issues or PRs have elevated risk", () => {
    const lowIssue = analyzeIssueRisk({ issueKey: "PROJ-10", priority: "Low" });
    const lowPr = mapPrBlastRadius({ changedFiles: ["ui/button.js"], testCoveragePct: 92 });
    const checklist = buildReleaseChecklist({
      releaseTag: "v1.2.0",
      issueAnalyses: [lowIssue],
      prBlastMaps: [lowPr],
    });
    assert.equal(checklist.releaseTag, "v1.2.0");
    assert.equal(checklist.overallReadiness, "READY");
    assert.equal(checklist.blockers.length, 0);
    assert.equal(checklist.summary.totalIssues, 1);
    assert.equal(checklist.summary.totalPrs, 1);
  });

  it("returns BLOCKED with migration & permission gates when critical items exist", () => {
    const critIssue = analyzeIssueRisk({
      issueKey: "PROJ-500",
      summary: "Breaking auth migration hotfix",
      priority: "Critical",
      criticalModules: ["auth"],
    });
    const critPr = mapPrBlastRadius({
      changedFiles: ["migrations/001.sql", "auth/scopes.js"],
      testCoveragePct: 40,
    });
    const checklist = buildReleaseChecklist({
      releaseTag: "v2.0.0-rc1",
      issueAnalyses: [critIssue],
      prBlastMaps: [critPr],
    });
    assert.equal(checklist.overallReadiness, "BLOCKED");
    assert.ok(checklist.blockers.length >= 2);
    assert.ok(checklist.canaryMetrics.some((m) => m.metric === "auth_401_403_spike"));
    assert.ok(checklist.canaryMetrics.some((m) => m.metric === "db_query_error_and_lock_wait"));
  });

  it("throws ValidationError on non-array issueAnalyses", () => {
    assert.throws(() => buildReleaseChecklist({ issueAnalyses: "bad" }), ValidationError);
  });

  it("defaults missing, null, blank, and whitespace-only releaseTag to untagged", () => {
    for (const releaseTag of [undefined, null, "", "   "]) {
      const checklist = buildReleaseChecklist({ releaseTag });
      assert.equal(checklist.releaseTag, "untagged");
    }
    assert.equal(buildReleaseChecklist({}).releaseTag, "untagged");
    assert.equal(buildReleaseChecklist({ releaseTag: " v1.0.0 " }).releaseTag, "v1.0.0");
    assert.throws(() => buildReleaseChecklist({ releaseTag: 42 }), ValidationError);
  });

  it("derives issue and PR levels and rejects contradictory caller levels", () => {
    const issue = { issueKey: "PROJ-7", riskScore: 95 };
    const { flags } = mapPrBlastRadius({ changedFiles: [] });
    const pr = { blastScore: 75, flags };
    const result = buildReleaseChecklist({ issueAnalyses: [issue], prBlastMaps: [pr] });
    assert.equal(result.overallReadiness, "BLOCKED");
    assert.deepEqual(result.summary, {
      totalIssues: 1,
      totalPrs: 1,
      maxRiskScore: 95,
      maxBlastScore: 75,
      blockerCount: 2,
    });
    assert.throws(() => buildReleaseChecklist({
      issueAnalyses: [{ ...issue, riskLevel: "LOW" }],
    }), /riskLevel must be CRITICAL/);
    assert.throws(() => buildReleaseChecklist({
      prBlastMaps: [{ ...pr, blastLevel: "LOW" }],
    }), /blastLevel must be CRITICAL/);
  });

  it("rejects invalid issue and PR records, scores, flags, and response envelopes", () => {
    const issue = analyzeIssueRisk({ issueKey: "PROJ-5" });
    const pr = mapPrBlastRadius({ changedFiles: [] });
    for (const [field, scoreField, data] of [
      ["issueAnalyses", "riskScore", issue],
      ["prBlastMaps", "blastScore", pr],
    ]) {
      for (const invalid of [
        {},
        null,
        { ok: true, data, meta: { deterministic: true } },
        ...[NaN, Infinity, -1, 101, 0.5, "50", undefined].map((score) => ({ ...data, [scoreField]: score })),
      ]) {
        assert.throws(() => buildReleaseChecklist({ [field]: [data, invalid] }), ValidationError);
      }
      assert.throws(() => buildReleaseChecklist({ [field]: Array(1) }), ValidationError);
      assert.throws(() => buildReleaseChecklist({ [field]: Array(101).fill(data) }), ValidationError);
      assert.doesNotThrow(() => buildReleaseChecklist({ [field]: Array(100).fill(data) }));
    }
    for (const flags of [
      null,
      [],
      {},
      { ...pr.flags, touchesMigration: "false" },
      { ...pr.flags, touchesPermissions: 1 },
      { ...pr.flags, unexpected: false },
    ]) {
      assert.throws(() => buildReleaseChecklist({ prBlastMaps: [{ ...pr, flags }] }), ValidationError);
    }
    assert.throws(() => buildReleaseChecklist({ issueAnalyses: [{ ...issue, issueKey: "broken" }] }), ValidationError);
    assert.throws(() => buildReleaseChecklist({ issueAnalyses: [{ ...issue, drivers: "priority" }] }), ValidationError);
    assert.throws(() => buildReleaseChecklist({ prBlastMaps: [{ ...pr, fileCount: 0.5 }] }), ValidationError);
    assert.throws(() => buildReleaseChecklist({ releaseTag: "x".repeat(129) }), ValidationError);
  });

  it("returns CAUTION for one medium or high item and blocks a release with multiple high items", () => {
    const issue = { issueKey: "PROJ-8", riskScore: 50 };
    const pr = { ...mapPrBlastRadius({ changedFiles: [] }), blastScore: 74, blastLevel: "HIGH" };
    assert.equal(buildReleaseChecklist({ issueAnalyses: [issue] }).overallReadiness, "CAUTION");
    assert.equal(buildReleaseChecklist({
      prBlastMaps: [{ ...pr, blastScore: 25, blastLevel: "MEDIUM" }],
    }).overallReadiness, "CAUTION");
    const result = buildReleaseChecklist({ issueAnalyses: [issue], prBlastMaps: [pr] });
    assert.equal(result.overallReadiness, "BLOCKED");
    assert.deepEqual(result.blockers, ["Multiple HIGH risk items (2) queued in a single release."]);
  });
});

describe("Forge action router (src/index.js)", () => {
  it("runs all three tools via official Forge events and chains their data", async () => {
    const r1 = await run({
      context: { moduleKey: ACTION_KEYS.ANALYZE_ISSUE_RISK },
      issueKey: "PROJ-42",
      priority: "High",
      labels: '["migration"]',
      criticalModules: '["auth"]',
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.data.issueKey, "PROJ-42");
    assert.ok(r1.data.drivers.includes("keyword:migration"));
    assert.ok(r1.data.drivers.includes("criticalModules:auth"));

    const r2 = await run({
      context: { moduleKey: ACTION_KEYS.MAP_PR_BLAST_RADIUS },
      changedFiles: '["api/health.js"]',
      serviceBoundaries: '{"health":["api/"]}',
      testCoveragePct: 90,
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.data.fileCount, 1);
    assert.deepEqual(r2.data.subsystems, ["health"]);

    const r3 = await run({
      context: { moduleKey: ACTION_KEYS.BUILD_RELEASE_CHECKLIST },
      releaseTag: "v0.1.0",
      issueAnalyses: JSON.stringify([r1.data]),
      prBlastMaps: JSON.stringify([r2.data]),
    });
    assert.equal(r3.ok, true);
    assert.equal(r3.data.releaseTag, "v0.1.0");
    assert.equal(r3.data.overallReadiness, "CAUTION");
    assert.equal(r3.data.summary.maxRiskScore, r1.data.riskScore);
    assert.equal(r3.data.summary.maxBlastScore, r2.data.blastScore);
  });

  it("uses trusted context only and ignores spoofed business action keys", async () => {
    const moduleKey = ACTION_KEYS.ANALYZE_ISSUE_RISK;
    const actionKey = ACTION_KEYS.MAP_PR_BLAST_RADIUS;
    for (const [payload, context] of [
      [{ issueKey: "PROJ-1", actionKey, context: { moduleKey } }, undefined],
      [{ inputs: { issueKey: "PROJ-1", action: actionKey, context: { moduleKey: actionKey } } }, { moduleKey }],
      [{ issueKey: "PROJ-1", action: actionKey }, { extension: { key: moduleKey } }],
      [{ issueKey: "PROJ-1", context: { moduleKey } }, { moduleKey, extension: { key: moduleKey } }],
    ]) {
      const result = await run(payload, context);
      assert.equal(result.ok, true);
      assert.equal(result.actionKey, moduleKey);
      assert.equal(result.data.issueKey, "PROJ-1");
    }
  });

  it("rejects missing, conflicting, unknown, inherited, and non-string module keys", async () => {
    const moduleKey = ACTION_KEYS.ANALYZE_ISSUE_RISK;
    const otherKey = ACTION_KEYS.MAP_PR_BLAST_RADIUS;
    const missingOrConflicting = [
      [{}, undefined],
      [{ actionKey: moduleKey, action: moduleKey, issueKey: "PROJ-1" }, undefined],
      [{ inputs: { context: { moduleKey } } }, undefined],
      [{ context: { moduleKey } }, { moduleKey: otherKey }],
      [{ context: { moduleKey } }, { extension: { key: otherKey } }],
      [{}, { moduleKey, extension: { key: otherKey } }],
      [{ context: { moduleKey } }, { moduleKey: null }],
      [{}, Object.create({ moduleKey: ACTION_KEYS.BUILD_RELEASE_CHECKLIST })],
      [{ context: Object.create({ moduleKey: ACTION_KEYS.BUILD_RELEASE_CHECKLIST }) }, undefined],
      [Object.create({ context: { moduleKey: ACTION_KEYS.BUILD_RELEASE_CHECKLIST } }), undefined],
      [{}, { extension: Object.create({ key: ACTION_KEYS.BUILD_RELEASE_CHECKLIST }) }],
      [{}, Object.create({ extension: { key: ACTION_KEYS.BUILD_RELEASE_CHECKLIST } })],
    ];
    for (const key of ["nonexistent-action", "constructor", "__proto__", "toString", [moduleKey], 42, null]) {
      missingOrConflicting.push([{ context: { moduleKey: key } }, undefined]);
    }
    for (const [payload, context] of missingOrConflicting) {
      const result = await run(payload, context);
      assert.equal(result.ok, false);
      assert.equal(result.error.code, "UNKNOWN_ACTION");
    }
  });

  it("validates every JSON string field and rejects native or double-encoded wire values", async () => {
    for (const [moduleKey, fields, base] of [
      [ACTION_KEYS.ANALYZE_ISSUE_RISK, ["labels", "criticalModules"], { issueKey: "PROJ-1" }],
      [ACTION_KEYS.MAP_PR_BLAST_RADIUS, ["changedFiles", "serviceBoundaries"], { changedFiles: "[]" }],
      [ACTION_KEYS.BUILD_RELEASE_CHECKLIST, ["issueAnalyses", "prBlastMaps"], {}],
    ]) {
      for (const field of fields) {
        const native = field === "serviceBoundaries" ? {} : [];
        const wrongContainer = field === "serviceBoundaries" ? "[]" : "{}";
        for (const input of [native, null, "[", wrongContainer, "null", JSON.stringify(JSON.stringify(native))]) {
          const result = await run({ context: { moduleKey }, ...base, [field]: input });
          assert.equal(result.ok, false);
          assert.equal(result.error.code, "VALIDATION_ERROR");
          assert.ok(result.error.message.startsWith(field));
        }
      }
    }
  });

  it("enforces the JSON size limit in UTF-8 bytes before parsing", async () => {
    const event = { context: { moduleKey: ACTION_KEYS.MAP_PR_BLAST_RADIUS } };
    const sizeLimit = 256 * 1024;
    const atLimit = "[" + " ".repeat(sizeLimit - 2) + "]";
    const overByBytes = JSON.stringify(["界".repeat(Math.ceil(sizeLimit / 3))]);
    assert.ok(overByBytes.length < sizeLimit);
    assert.ok(Buffer.byteLength(overByBytes, "utf8") > sizeLimit);
    assert.equal((await run({ ...event, changedFiles: atLimit })).ok, true);
    for (const changedFiles of ["[".repeat(sizeLimit + 1), overByBytes]) {
      const result = await run({ ...event, changedFiles });
      assert.equal(result.error.code, "VALIDATION_ERROR");
      assert.match(result.error.message, /262144 UTF-8 bytes/);
    }
  });

  it("returns structured errors for invalid scalar and checklist data", async () => {
    const issueEvent = { context: { moduleKey: ACTION_KEYS.ANALYZE_ISSUE_RISK } };
    for (const input of [{}, { issueKey: "PROJ-1", linkedPrCount: 0.5 }]) {
      const result = await run({ ...issueEvent, ...input });
      assert.equal(result.ok, false);
      assert.equal(result.error.code, "VALIDATION_ERROR");
    }
    const issue = await run({ ...issueEvent, issueKey: "PROJ-1" });
    for (const record of [{}, issue, { issueKey: "PROJ-1", riskScore: 95, riskLevel: "LOW" }]) {
      const result = await run({
        context: { moduleKey: ACTION_KEYS.BUILD_RELEASE_CHECKLIST },
        issueAnalyses: JSON.stringify([record]),
      });
      assert.equal(result.ok, false);
      assert.equal(result.error.code, "VALIDATION_ERROR");
    }
  });

  it("returns sanitized errors for invalid payload types and unexpected failures", async () => {
    const context = { moduleKey: ACTION_KEYS.ANALYZE_ISSUE_RISK };
    const invalid = await run(null, context);
    assert.equal(invalid.ok, false);
    assert.equal(invalid.error.code, "VALIDATION_ERROR");

    const payload = {
      get issueKey() {
        throw new Error("Unexpected test exception");
      },
    };
    assert.deepEqual(await run(payload, context), {
      ok: false,
      actionKey: context.moduleKey,
      error: {
        code: "INTERNAL_ERROR",
        message: "Unexpected error while executing ReleasePulse action.",
      },
    });
  });

  it("replays the MCP documentation example and validates the chained outputs", async () => {
    const skill = fs.readFileSync(path.join(ROOT_DIR, "SKILL.md"), "utf8");
    const example = skill.match(/^```json\r?\n([\s\S]*?)^```\r?$/m);
    assert.ok(example, "Expected a JSON example in SKILL.md");
    const [issueCall, prCall, checklistCall] = JSON.parse(example[1]);
    const invoke = (call) => run({ ...call.arguments, context: { moduleKey: call.name } });
    const issue = await invoke(issueCall);
    const pr = await invoke(prCall);
    assert.equal(issue.ok, true);
    assert.equal(pr.ok, true);
    assert.deepEqual(JSON.parse(checklistCall.arguments.issueAnalyses), [issue.data]);
    assert.deepEqual(JSON.parse(checklistCall.arguments.prBlastMaps), [pr.data]);

    const checklist = await invoke(checklistCall);
    assert.equal(checklist.ok, true);
    assert.equal(checklist.data.overallReadiness, "BLOCKED");
    assert.equal(checklist.data.summary.blockerCount, 2);
    assert.equal(checklist.data.canaryMetrics.length, 4);
  });
});
