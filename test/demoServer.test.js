import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { ACTION_KEYS } from "../src/index.js";
import { DEMO_SCENARIOS, getScenarioById } from "../demo/scenarios.js";
import { DEFAULT_HOST, MAX_BODY_BYTES, createDemoServer } from "../demo/server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

describe("ReleasePulse MCP Demo & Judge Workbench", () => {
  let app;
  let baseUrl;

  before(async () => {
    app = createDemoServer({ host: DEFAULT_HOST, port: 0 });
    const started = await app.start();
    baseUrl = started.url;
  });

  after(async () => {
    if (app) {
      await app.close();
    }
  });

  it("enforces loopback-only 127.0.0.1 binding and validates port range", () => {
    assert.throws(() => createDemoServer({ host: "0.0.0.0", port: 0 }), /only allows loopback binding/);
    assert.throws(() => createDemoServer({ host: "localhost", port: 0 }), /only allows loopback binding/);
    assert.throws(() => createDemoServer({ host: "127.0.0.1", port: -1 }), /Invalid port/);
    assert.throws(() => createDemoServer({ host: "127.0.0.1", port: 70000 }), /Invalid port/);
  });

  it("serves GET / with safe HTML, security headers, and zero external CDN links or innerHTML sinks", async () => {
    const res = await fetch(`${baseUrl}/`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /^text\/html; charset=utf-8/i);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.ok(res.headers.get("content-security-policy")?.includes("default-src 'none'"));

    const html = await res.text();
    assert.ok(html.includes("ReleasePulse MCP"));

    const indexPath = path.join(ROOT_DIR, "demo", "public", "index.html");
    const diskHtml = fs.readFileSync(indexPath, "utf8");
    assert.equal(html, diskHtml);

    // Strictly verify zero unsafe DOM sinks or external CDN references.
    assert.equal(/innerHTML/i.test(diskHtml), false, "index.html must not contain innerHTML");
    assert.equal(/outerHTML/i.test(diskHtml), false, "index.html must not contain outerHTML");
    assert.equal(/insertAdjacentHTML/i.test(diskHtml), false, "index.html must not contain insertAdjacentHTML");
    assert.equal(/document\.write/i.test(diskHtml), false, "index.html must not contain document.write");
    assert.equal(/<(?:script|link)\b[^>]*(?:src|href)\s*=\s*["']https?:\/\//i.test(diskHtml), false);
    assert.equal(/https?:\/\//i.test(diskHtml), false, "index.html must not reference external URLs");
  });

  it("returns manifest-backed metadata on GET /api/health", async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /^application\/json; charset=utf-8/i);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");

    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.app, "ReleasePulse MCP");
    assert.equal(body.mcpKey, "releasepulse-mcp");
    assert.equal(body.runtime, "nodejs22.x");
    assert.deepEqual(body.scopes, ["read:jira-work"]);
    assert.deepEqual(body.tools, Object.values(ACTION_KEYS));
    assert.equal(body.toolDefinitions.length, 3);
    assert.equal(body.agent?.key, "releasepulse-agent");
    assert.equal(body.agent.conversationStarters.length, 3);
    assert.equal(body.externalPermissionsConfigured, false);
    assert.equal(body.remoteCount, 0);
  });

  it("returns all 3 deterministic scenarios on GET /api/scenarios", async () => {
    const res = await fetch(`${baseUrl}/api/scenarios`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");

    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.scenarios.length, 3);
    assert.deepEqual(
      body.scenarios.map((s) => s.id),
      ["safe-patch", "high-risk-migration", "blocked-auth-release"]
    );
    assert.equal(DEMO_SCENARIOS.length, 3);
    assert.ok(getScenarioById("safe-patch"));
  });

  it("supports tools/list via POST /api/mcp/call using both method and tool forms", async () => {
    for (const payload of [{ method: "tools/list" }, { tool: "tools/list" }]) {
      const res = await fetch(`${baseUrl}/api/mcp/call`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.method, "tools/list");
      assert.equal(body.server.name, "ReleasePulse MCP");
      assert.deepEqual(
        body.result.tools.map((t) => t.name),
        Object.values(ACTION_KEYS)
      );
      for (const tool of body.result.tools) {
        assert.equal(tool.annotations.readOnlyHint, true);
        assert.equal(tool.inputSchema.type, "object");
      }
    }
  });

  it("executes all 3 scenarios end-to-end through the real Forge handler with expected verdicts", async () => {
    const expectations = {
      "safe-patch": {
        riskLevel: "LOW",
        blastLevel: "LOW",
        readiness: "READY",
        blockerCount: 0,
        minCanaryMetrics: 2,
      },
      "high-risk-migration": {
        riskLevel: "HIGH",
        blastLevel: "MEDIUM",
        readiness: "CAUTION",
        blockerCount: 0,
        minCanaryMetrics: 3,
      },
      "blocked-auth-release": {
        riskLevel: "CRITICAL",
        blastLevel: "CRITICAL",
        readiness: "BLOCKED",
        blockerCount: 2,
        minCanaryMetrics: 4,
      },
    };

    for (const scenario of DEMO_SCENARIOS) {
      const expected = expectations[scenario.id];

      // 1. analyze-issue-risk via { tool, arguments }
      const issueRes = await fetch(`${baseUrl}/api/mcp/call`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tool: ACTION_KEYS.ANALYZE_ISSUE_RISK,
          arguments: scenario.mcpArguments[ACTION_KEYS.ANALYZE_ISSUE_RISK],
        }),
      });
      assert.equal(issueRes.status, 200);
      const issueBody = await issueRes.json();
      assert.equal(issueBody.ok, true);
      assert.equal(issueBody.forgeResponse.ok, true);
      assert.equal(issueBody.forgeResponse.meta.deterministic, true);
      assert.equal(issueBody.forgeResponse.data.riskLevel, expected.riskLevel);

      // 2. map-pr-blast-radius via { method: "tools/call", params: { name, arguments } }
      const prRes = await fetch(`${baseUrl}/api/mcp/call`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          method: "tools/call",
          params: {
            name: ACTION_KEYS.MAP_PR_BLAST_RADIUS,
            arguments: scenario.mcpArguments[ACTION_KEYS.MAP_PR_BLAST_RADIUS],
          },
        }),
      });
      assert.equal(prRes.status, 200);
      const prBody = await prRes.json();
      assert.equal(prBody.ok, true);
      assert.equal(prBody.forgeResponse.data.blastLevel, expected.blastLevel);

      if (scenario.id === "high-risk-migration") {
        assert.equal(prBody.forgeResponse.data.flags.touchesMigration, true);
        assert.ok(prBody.forgeResponse.data.subsystems.length >= 2);
      }
      if (scenario.id === "blocked-auth-release") {
        assert.deepEqual(prBody.forgeResponse.data.flags, {
          touchesCorePath: true,
          touchesMigration: true,
          touchesPermissions: true,
          lowTestCoverage: true,
        });
      }

      // 3. build-release-checklist chaining JSON-string-encoded data objects
      const gateRes = await fetch(`${baseUrl}/api/mcp/call`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tool: ACTION_KEYS.BUILD_RELEASE_CHECKLIST,
          arguments: {
            releaseTag: scenario.releaseTag,
            issueAnalyses: JSON.stringify([issueBody.forgeResponse.data]),
            prBlastMaps: JSON.stringify([prBody.forgeResponse.data]),
          },
        }),
      });
      assert.equal(gateRes.status, 200);
      const gateBody = await gateRes.json();
      assert.equal(gateBody.ok, true);
      assert.equal(gateBody.forgeResponse.data.overallReadiness, expected.readiness);
      assert.equal(gateBody.forgeResponse.data.summary.blockerCount, expected.blockerCount);
      assert.ok(gateBody.forgeResponse.data.canaryMetrics.length >= expected.minCanaryMetrics);
    }
  });

  it("enforces the real Forge JSON-string argument contract on POST /api/mcp/call", async () => {
    const res = await fetch(`${baseUrl}/api/mcp/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tool: ACTION_KEYS.ANALYZE_ISSUE_RISK,
        arguments: {
          issueKey: "REL-1",
          labels: ["native-array-should-fail"],
        },
      }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.error.code, "VALIDATION_ERROR");
    assert.match(body.error.message, /labels must be a JSON-encoded array string/);
  });

  it("handles blank optional Jira fields and empty-PR blast inputs with structured results", async () => {
    // analyze-issue-risk: blank/null optional Jira fields must never crash the pipeline;
    // blank priority falls back to Medium scoring.
    const issueRes = await fetch(`${baseUrl}/api/mcp/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tool: ACTION_KEYS.ANALYZE_ISSUE_RISK,
        arguments: {
          issueKey: "REL-777",
          summary: null,
          description: null,
          priority: "",
          labels: "[]",
          criticalModules: "[]",
        },
      }),
    });
    assert.equal(issueRes.status, 200);
    const issueBody = await issueRes.json();
    assert.equal(issueBody.ok, true);
    assert.equal(issueBody.forgeResponse.ok, true);
    assert.equal(issueBody.forgeResponse.data.riskScore, 25);
    assert.deepEqual(issueBody.forgeResponse.data.drivers, ["priority:Medium"]);

    // map-pr-blast-radius: an empty PR yields a deterministic LOW verdict with a
    // review checklist note instead of an exception.
    const emptyPrRes = await fetch(`${baseUrl}/api/mcp/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tool: ACTION_KEYS.MAP_PR_BLAST_RADIUS,
        arguments: { changedFiles: "[]" },
      }),
    });
    assert.equal(emptyPrRes.status, 200);
    const emptyPrBody = await emptyPrRes.json();
    assert.equal(emptyPrBody.ok, true);
    const emptyBlast = emptyPrBody.forgeResponse.data;
    assert.equal(emptyBlast.fileCount, 0);
    assert.equal(emptyBlast.blastScore, 0);
    assert.equal(emptyBlast.blastLevel, "LOW");
    assert.deepEqual(emptyBlast.subsystems, []);
    assert.ok(emptyBlast.reviewChecklist[0].includes("No changed files"));

    // map-pr-blast-radius: duplicate/separator-variant paths are deduped to one file.
    const dupRes = await fetch(`${baseUrl}/api/mcp/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tool: ACTION_KEYS.MAP_PR_BLAST_RADIUS,
        arguments: { changedFiles: JSON.stringify(["api/x.js", "./api/x.js", "/api\\x.js"]) },
      }),
    });
    assert.equal(dupRes.status, 200);
    assert.equal((await dupRes.json()).forgeResponse.data.fileCount, 1);

    // build-release-checklist: blank releaseTag falls back to "untagged".
    const gateRes = await fetch(`${baseUrl}/api/mcp/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tool: ACTION_KEYS.BUILD_RELEASE_CHECKLIST,
        arguments: {
          releaseTag: "",
          issueAnalyses: JSON.stringify([issueBody.forgeResponse.data]),
          prBlastMaps: JSON.stringify([emptyBlast]),
        },
      }),
    });
    assert.equal(gateRes.status, 200);
    const gateBody = await gateRes.json();
    assert.equal(gateBody.ok, true);
    assert.equal(gateBody.forgeResponse.data.releaseTag, "untagged");
    assert.equal(gateBody.forgeResponse.data.overallReadiness, "CAUTION");
  });

  it("rejects structurally empty normalized paths with structured 400 errors and no uncaught exceptions", async () => {
    for (const changedFiles of ["/", "./", ".\\"]) {
      const res = await fetch(`${baseUrl}/api/mcp/call`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tool: ACTION_KEYS.MAP_PR_BLAST_RADIUS,
          arguments: { changedFiles: JSON.stringify([changedFiles]) },
        }),
      });
      assert.equal(res.status, 400);
      const body = await res.json();
      assert.equal(body.ok, false);
      assert.equal(body.error.code, "VALIDATION_ERROR");
      assert.match(body.error.message, /must not normalize to an empty path/);
    }
  });

  it("rejects invalid JSON, non-object JSON, unknown tools, and unsupported methods/routes", async () => {
    // Malformed JSON
    const badJson = await fetch(`${baseUrl}/api/mcp/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not-valid-json",
    });
    assert.equal(badJson.status, 400);
    assert.equal(badJson.headers.get("x-content-type-options"), "nosniff");
    assert.equal((await badJson.json()).error.code, "INVALID_JSON");

    // Non-object JSON
    const arrayJson = await fetch(`${baseUrl}/api/mcp/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "[]",
    });
    assert.equal(arrayJson.status, 400);
    assert.equal((await arrayJson.json()).error.code, "VALIDATION_ERROR");

    // Unknown tools including prototype property names
    for (const tool of ["unknown-tool", "__proto__", "constructor", "toString"]) {
      const res = await fetch(`${baseUrl}/api/mcp/call`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tool, arguments: {} }),
      });
      assert.equal(res.status, 400);
      const body = await res.json();
      assert.equal(body.ok, false);
      assert.equal(body.error.code, "UNKNOWN_TOOL");
    }

    // Wrong HTTP method & unknown path
    const wrongMethod = await fetch(`${baseUrl}/api/mcp/call`, { method: "GET" });
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get("allow"), "POST");

    const notFound = await fetch(`${baseUrl}/api/does-not-exist`);
    assert.equal(notFound.status, 404);
    assert.equal((await notFound.json()).error.code, "NOT_FOUND");
  });

  it("rejects request bodies larger than 256 KiB with HTTP 413 (both Content-Length and chunked)", async () => {
    const oversizedPadding = "a".repeat(MAX_BODY_BYTES + 128);
    const payload = JSON.stringify({
      tool: ACTION_KEYS.ANALYZE_ISSUE_RISK,
      arguments: {
        issueKey: "REL-900",
        description: oversizedPadding,
      },
    });
    assert.ok(Buffer.byteLength(payload, "utf8") > MAX_BODY_BYTES);

    const res = await fetch(`${baseUrl}/api/mcp/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload,
    });
    assert.equal(res.status, 413);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.error.code, "PAYLOAD_TOO_LARGE");

    // Also test chunked transfer-encoding without Content-Length header
    const chunkedResult = await new Promise((resolve, reject) => {
      const target = new URL("/api/mcp/call", baseUrl);
      const req = http.request(
        {
          hostname: target.hostname,
          port: target.port,
          path: target.pathname,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Transfer-Encoding": "chunked",
          },
        },
        (resp) => {
          const chunks = [];
          resp.on("data", (chunk) => chunks.push(chunk));
          resp.on("end", () => {
            resolve({
              status: resp.statusCode,
              body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
            });
          });
        }
      );
      req.on("error", reject);
      req.write('{"tool":"analyze-issue-risk","arguments":{"issueKey":"REL-901","description":"');
      req.write("b".repeat(MAX_BODY_BYTES + 64));
      req.end('"}}');
    });
    assert.equal(chunkedResult.status, 413);
    assert.equal(chunkedResult.body.ok, false);
    assert.equal(chunkedResult.body.error.code, "PAYLOAD_TOO_LARGE");
  });

  it("rejects non-JSON Content-Type with HTTP 415 while accepting JSON media types", async () => {
    for (const contentType of [undefined, "text/plain", "application/problem+json", "application/json; charset=iso-8859-1"]) {
      const headers = contentType === undefined ? {} : { "Content-Type": contentType };
      const res = await fetch(`${baseUrl}/api/mcp/call`, {
        method: "POST",
        headers,
        body: JSON.stringify({ method: "tools/list" }),
      });
      assert.equal(res.status, 415);
      const body = await res.json();
      assert.equal(body.ok, false);
      assert.equal(body.error.code, "UNSUPPORTED_MEDIA_TYPE");
    }

    for (const contentType of ["application/json", "application/json; charset=utf-8", 'APPLICATION/JSON; charset="UTF-8"']) {
      const res = await fetch(`${baseUrl}/api/mcp/call`, {
        method: "POST",
        headers: { "Content-Type": contentType },
        body: JSON.stringify({ method: "tools/list" }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ok, true);
    }
  });

  it("enforces manifest tool inputSchema (required fields, scalar types, and additionalProperties: false)", async () => {
    // Missing required top-level fields or nested inputs wrapper must be rejected with 400
    for (const badArgs of [
      { inputs: { issueKey: "REL-1" } },
      {},
      { summary: "Missing issueKey" },
      { issueKey: "REL-1", extension: { key: "other" } },
      { issueKey: "REL-1", context: { moduleKey: "analyze-issue-risk" } },
      { issueKey: "REL-1", constructor: "bad" },
      { issueKey: "REL-1", toString: "bad" },
      { issueKey: "REL-1", summary: 123 },
      { issueKey: "REL-1", linkedPrCount: 1.5 },
    ]) {
      const res = await fetch(`${baseUrl}/api/mcp/call`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tool: ACTION_KEYS.ANALYZE_ISSUE_RISK,
          arguments: badArgs,
        }),
      });
      assert.equal(res.status, 400);
      const body = await res.json();
      assert.equal(body.ok, false);
      assert.equal(body.error.code, "VALIDATION_ERROR");
    }

    // Explicit own "__proto__" key in raw JSON body must be rejected as an extra property
    const protoRes = await fetch(`${baseUrl}/api/mcp/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: '{"tool":"analyze-issue-risk","arguments":{"issueKey":"REL-1","__proto__":{"polluted":true}}}',
    });
    assert.equal(protoRes.status, 400);
    assert.equal((await protoRes.json()).error.code, "VALIDATION_ERROR");

    // Required changedFiles & numeric testCoveragePct on map-pr-blast-radius
    const missingChangedFiles = await fetch(`${baseUrl}/api/mcp/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tool: ACTION_KEYS.MAP_PR_BLAST_RADIUS,
        arguments: { testCoveragePct: 80 },
      }),
    });
    assert.equal(missingChangedFiles.status, 400);
    assert.equal((await missingChangedFiles.json()).error.code, "VALIDATION_ERROR");

    const badCoverageType = await fetch(`${baseUrl}/api/mcp/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tool: ACTION_KEYS.MAP_PR_BLAST_RADIUS,
        arguments: { changedFiles: '["src/a.js"]', testCoveragePct: "50" },
      }),
    });
    assert.equal(badCoverageType.status, 400);
    assert.equal((await badCoverageType.json()).error.code, "VALIDATION_ERROR");
  });

  async function withWorkbenchVm(runAssertions) {
    const indexPath = path.join(ROOT_DIR, "demo", "public", "index.html");
    const html = fs.readFileSync(indexPath, "utf8");
    const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    assert.equal(scriptMatches.length, 1);

    function createClassList() {
      const classes = new Set();
      return {
        add(...names) {
          for (const n of names) classes.add(n);
        },
        remove(...names) {
          for (const n of names) classes.delete(n);
        },
        toggle(name, force) {
          if (force === undefined) {
            if (classes.has(name)) {
              classes.delete(name);
              return false;
            }
            classes.add(name);
            return true;
          }
          if (force) {
            classes.add(name);
            return true;
          }
          classes.delete(name);
          return false;
        },
        contains(name) {
          return classes.has(name);
        },
      };
    }

    function makeElement(tag, id = null) {
      const listeners = new Map();
      const children = [];
      let classNameValue = "";
      const classList = createClassList();
      const attributes = new Map();
      if (id) attributes.set("id", id);

      const node = {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        id,
        value: "",
        style: {},
        children,
        classList,
        set className(val) {
          classNameValue = String(val ?? "");
          for (const existing of ["active", "visible", "ready", "caution", "high", "blocked"]) {
            classList.remove(existing);
          }
          for (const token of classNameValue.split(/\s+/).filter(Boolean)) {
            classList.add(token);
          }
        },
        get className() {
          return classNameValue;
        },
        setAttribute(k, v) {
          attributes.set(k, String(v));
        },
        getAttribute(k) {
          return attributes.get(k) ?? null;
        },
        appendChild(child) {
          children.push(child);
          return child;
        },
        replaceChildren(...nodes) {
          children.length = 0;
          children.push(...nodes);
        },
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(fn);
        },
        async dispatch(type) {
          for (const fn of listeners.get(type) ?? []) {
            await fn({ type, target: node });
          }
        },
        get textContent() {
          if (this._text !== undefined) return this._text;
          return children.map((c) => c.textContent ?? "").join("");
        },
        set textContent(v) {
          this._text = String(v ?? "");
          children.length = 0;
        },
      };
      return node;
    }

    const elements = new Map();
    for (const match of html.matchAll(/\sid="([^"]+)"/g)) {
      elements.set(match[1], makeElement("div", match[1]));
    }

    const documentMock = {
      getElementById(id) {
        return elements.get(id) ?? null;
      },
      createElement(tag) {
        return makeElement(tag);
      },
      createTextNode(text) {
        return { nodeType: 3, textContent: String(text ?? "") };
      },
    };

    const liveFetch = (url, opts) => fetch(new URL(String(url), baseUrl).toString(), opts);
    let currentFetch = liveFetch;
    const clipboardWrites = [];
    const unhandledRejections = [];
    const onUnhandled = (reason) => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    const flush = async (predicate, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        if (predicate()) return;
      }
      throw new Error("Timed out waiting for workbench DOM condition.");
    };

    try {
      const context = vm.createContext({
        document: documentMock,
        navigator: { clipboard: { async writeText(text) { clipboardWrites.push(text); } } },
        fetch: (...args) => currentFetch(...args),
        console,
        Date,
        Promise,
        JSON,
        Number,
        String,
        Boolean,
        Array,
        Object,
        Math,
        URL,
      });

      vm.runInContext(scriptMatches[0][1], context);
      await flush(() => elements.get("badge-gate").textContent === "READY");

      await runAssertions({
        elements,
        clipboardWrites,
        flush,
        liveFetch,
        getUnhandledRejections: () => unhandledRejections,
        setFetch(fn) {
          currentFetch = fn;
        },
      });
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  }

  async function assertRovoStarterBriefs() {
    const { agent } = await (await fetch(`${baseUrl}/api/health`)).json();
    await withWorkbenchVm(async ({ elements, clipboardWrites, flush, liveFetch, setFetch }) => {
      const buttons = elements.get("rovo-starters").children;
      assert.deepEqual(buttons.map((button) => button.textContent), agent.conversationStarters);
      const requests = [];
      setFetch((url, options) => {
        requests.push(JSON.parse(options.body));
        return liveFetch(url, options);
      });
      const brief = elements.get("rovo-brief");
      for (const [index, button] of buttons.entries()) {
        await button.dispatch("click");
        await flush(() => brief.children.length === 2);
        assert.equal(elements.get("rovo-status").textContent, `${agent.conversationStarters[index]} · READY`);
        assert.deepEqual(requests.splice(0).map(({ params }) => params.name), Object.values(ACTION_KEYS));
        const markdown = brief.children[1].textContent;
        assert.ok(markdown.startsWith("# Release decision · v2.4.1-patch.1" + "\n"));
        assert.match(markdown, /\*\*READY\*\*/);
        assert.match(markdown, /REL-104 · LOW \(15\/100\)/);
        assert.match(markdown, /## Rollback gates/);
        assert.match(markdown, /http_5xx_error_rate/);
        await brief.children[0].children[0].dispatch("click");
        assert.equal(clipboardWrites.at(-1), markdown);
      }
      await elements.get("in-release-tag").dispatch("input");
      assert.equal(brief.children.length, 0);
    });
  }

  async function assertSprintBatchGate() {
    await withWorkbenchVm(async ({ elements, flush, liveFetch, setFetch }) => {
      await elements.get("scenario-grid").children[1].dispatch("click");
      await flush(() => elements.get("badge-gate").textContent === "CAUTION");
      assert.equal(elements.get("batch-control").hidden, false);
      assert.match(elements.get("batch-label").textContent, /REL-413/);

      const calls = [];
      setFetch((url, options) => {
        calls.push(JSON.parse(options.body).params);
        return liveFetch(url, options);
      });
      const queue = elements.get("in-batch");
      queue.checked = true;
      await queue.dispatch("change");
      await flush(() => elements.get("badge-gate").textContent === "BLOCKED");
      assert.deepEqual(calls.map(({ name }) => name), [ACTION_KEYS.ANALYZE_ISSUE_RISK, ACTION_KEYS.BUILD_RELEASE_CHECKLIST]);
      const analyses = JSON.parse(calls[1].arguments.issueAnalyses);
      assert.deepEqual(analyses.map(({ issueKey, riskLevel }) => [issueKey, riskLevel]), [["REL-412", "HIGH"], ["REL-413", "HIGH"]]);
      const gate = elements.get("gate-content").textContent;
      assert.match(gate, /Multiple HIGH risk items \(2\) queued in a single release/);
      assert.match(gate, /REL-412 HIGH \(65\/100\) \+ REL-413 HIGH \(53\/100\) → BLOCKED/);

      await elements.get("rovo-starters").children[2].dispatch("click");
      await flush(() => /\*\*BLOCKED\*\*/.test(elements.get("rovo-brief").textContent));
      assert.match(elements.get("rovo-brief").textContent, /REL-413 · HIGH \(53\/100\)/);

      queue.checked = false;
      await queue.dispatch("change");
      await flush(() => elements.get("badge-gate").textContent === "CAUTION");
      assert.equal(JSON.parse(calls.at(-1).arguments.issueAnalyses).length, 1);
      assert.equal(elements.get("rovo-brief").children.length, 0);
    });
  }

  async function assertMcpConfigInspector() {
    await withWorkbenchVm(async ({ elements, clipboardWrites }) => {
      await elements.get("tab-config").dispatch("click");
      const inspector = elements.get("inspector-body");
      assert.match(inspector.textContent, /Zero external egress declared in the Forge manifest/);
      assert.match(inspector.textContent, /GET \/api\/health\npermissions\.external: absent\nForge remotes: 0/);
      const config = JSON.parse(inspector.children.at(-1).textContent);
      assert.equal(config.mcpServers["releasepulse-mcp"].url, "<atlassian-mcp-host>/forge/<appId-UUID>");
      await inspector.children.at(-2).children[0].dispatch("click");
      assert.deepEqual(JSON.parse(clipboardWrites[0]), config);
    });
  }

  it("runs the Rovo starters, sprint batch and MCP inspector while guarding against stale verdicts and network failures", async () => {
    await assertRovoStarterBriefs();
    await assertSprintBatchGate();
    await assertMcpConfigInspector();
    await withWorkbenchVm(async ({ elements, flush, liveFetch, getUnhandledRejections, setFetch }) => {
      assert.equal(elements.get("badge-issue").textContent.startsWith("LOW"), true);
      assert.equal(elements.get("badge-pr").textContent.startsWith("LOW"), true);
      assert.equal(elements.get("badge-gate").textContent, "READY");

      // P1 (with input event): editing PR inputs invalidates cached PR & gate immediately and recomputes BLOCKED
      elements.get("in-changed-files").value = "src/auth/session.js\nbilling/charge.js\ndb/migrations/001.sql";
      await elements.get("in-changed-files").dispatch("input");
      elements.get("in-coverage").value = "42";
      await elements.get("in-coverage").dispatch("input");

      assert.equal(elements.get("badge-pr").textContent, "Pending");
      assert.equal(elements.get("badge-gate").textContent, "Pending");

      await elements.get("btn-step-gate").dispatch("click");
      await flush(() => elements.get("badge-gate").textContent === "BLOCKED");

      // Confirm Full Release Gate matches Step 3 for the exact same inputs
      await elements.get("btn-run-all").dispatch("click");
      await flush(() => elements.get("badge-gate").textContent === "BLOCKED");

      // P1 (without input event): reset to safe-patch (READY), overwrite PR DOM values directly, click Step 3
      await elements.get("btn-reset-scenario").dispatch("click");
      assert.equal(elements.get("badge-gate").textContent, "Pending");
      await elements.get("btn-run-all").dispatch("click");
      await flush(() => elements.get("badge-gate").textContent === "READY");

      elements.get("in-changed-files").value = "src/auth/session.js\nbilling/charge.js\ndb/migrations/001.sql";
      elements.get("in-coverage").value = "42";
      await elements.get("btn-step-gate").dispatch("click");
      await flush(() => elements.get("badge-gate").textContent === "BLOCKED");

      // P1 (error clears stale verdicts): invalid issueKey in Full Release Gate leaves panels Pending beside error banner
      elements.get("in-issue-key").value = "bad-key";
      await elements.get("in-issue-key").dispatch("input");
      await elements.get("btn-run-all").dispatch("click");
      await flush(() => elements.get("error-banner").classList.contains("visible"));

      assert.match(elements.get("error-banner").textContent, /analyze-issue-risk failed/);
      assert.equal(elements.get("badge-issue").textContent, "Pending");
      assert.equal(elements.get("badge-pr").textContent, "Pending");
      assert.equal(elements.get("badge-gate").textContent, "Pending");

      // P2 (network error): simulated fetch failure yields visible error, zero unhandledRejection, and clean retry
      setFetch(async () => {
        throw new TypeError("connect ECONNREFUSED");
      });
      await elements.get("btn-step-pr").dispatch("click");
      await flush(() => elements.get("error-banner").classList.contains("visible"));
      await new Promise((resolve) => setTimeout(resolve, 40));

      assert.equal(getUnhandledRejections().length, 0);
      assert.match(elements.get("error-banner").textContent, /network error.*ECONNREFUSED/i);
      assert.equal(elements.get("badge-pr").textContent, "Pending");
      assert.equal(elements.get("badge-gate").textContent, "Pending");

      setFetch(liveFetch);
      await elements.get("btn-step-pr").dispatch("click");
      await flush(() => elements.get("badge-pr").textContent !== "Pending");
      assert.equal(elements.get("error-banner").classList.contains("visible"), false);
      assert.equal(getUnhandledRejections().length, 0);
    });
  });

  it("ignores stale delayed responses from earlier generations instead of overwriting newer UI state", async () => {
    await withWorkbenchVm(async ({ elements, flush, liveFetch, getUnhandledRejections, setFetch }) => {
      // 1. Delayed HTTP 200 PR response from an invalidated Step 3 must not clear newer Run Full Gate BLOCKED state
      elements.get("in-changed-files").value = "src/auth/session.js\nbilling/charge.js\ndb/migrations/001.sql";
      await elements.get("in-changed-files").dispatch("input");
      elements.get("in-coverage").value = "42";
      await elements.get("in-coverage").dispatch("input");

      let prIntercepted = false;
      let markPrStarted;
      const prStarted = new Promise((resolve) => {
        markPrStarted = resolve;
      });
      let releaseDelayedPr;
      const delayedPrGate = new Promise((resolve) => {
        releaseDelayedPr = resolve;
      });

      setFetch(async (url, opts) => {
        const body = opts && opts.body ? JSON.parse(opts.body) : null;
        if (!prIntercepted && body && body.params && body.params.name === ACTION_KEYS.MAP_PR_BLAST_RADIUS) {
          prIntercepted = true;
          markPrStarted();
          const res = await liveFetch(url, opts);
          await delayedPrGate;
          return res;
        }
        return liveFetch(url, opts);
      });

      await elements.get("btn-step-gate").dispatch("click");
      await prStarted;

      await elements.get("btn-run-all").dispatch("click");
      await flush(() => elements.get("badge-gate").textContent === "BLOCKED");
      assert.equal(elements.get("error-banner").classList.contains("visible"), false);

      releaseDelayedPr();
      await new Promise((resolve) => setTimeout(resolve, 60));

      assert.equal(elements.get("badge-gate").textContent, "BLOCKED");
      assert.notEqual(elements.get("badge-pr").textContent, "Pending");
      assert.equal(elements.get("error-banner").classList.contains("visible"), false);

      // 2. Delayed HTTP 400 from an invalidated Step 1 must not resurface an error banner over newer READY state
      let issue400Intercepted = false;
      let markIssue400Started;
      const issue400Started = new Promise((resolve) => {
        markIssue400Started = resolve;
      });
      let releaseDelayed400;
      const delayed400Gate = new Promise((resolve) => {
        releaseDelayed400 = resolve;
      });

      setFetch(async (url, opts) => {
        const body = opts && opts.body ? JSON.parse(opts.body) : null;
        if (!issue400Intercepted && body && body.params && body.params.name === ACTION_KEYS.ANALYZE_ISSUE_RISK) {
          issue400Intercepted = true;
          markIssue400Started();
          const res = await liveFetch(url, opts);
          assert.equal(res.status, 400);
          await delayed400Gate;
          return res;
        }
        return liveFetch(url, opts);
      });

      elements.get("in-issue-key").value = "bad-key";
      await elements.get("in-issue-key").dispatch("input");
      await elements.get("btn-step-issue").dispatch("click");
      await issue400Started;

      await elements.get("btn-reset-scenario").dispatch("click");
      await elements.get("btn-run-all").dispatch("click");
      await flush(() => elements.get("badge-gate").textContent === "READY");

      releaseDelayed400();
      await new Promise((resolve) => setTimeout(resolve, 60));

      assert.equal(elements.get("error-banner").classList.contains("visible"), false);
      assert.equal(elements.get("error-banner").textContent, "");
      assert.equal(elements.get("badge-gate").textContent, "READY");

      // 3. Delayed network error rejection from an invalidated Step 1 must not trigger banner or unhandledRejection
      let issueNetIntercepted = false;
      let markNetStarted;
      const netStarted = new Promise((resolve) => {
        markNetStarted = resolve;
      });
      let releaseNetError;
      const delayedNetGate = new Promise((resolve) => {
        releaseNetError = resolve;
      });

      setFetch(async (url, opts) => {
        const body = opts && opts.body ? JSON.parse(opts.body) : null;
        if (!issueNetIntercepted && body && body.params && body.params.name === ACTION_KEYS.ANALYZE_ISSUE_RISK) {
          issueNetIntercepted = true;
          markNetStarted();
          await delayedNetGate;
          throw new TypeError("connect ETIMEDOUT");
        }
        return liveFetch(url, opts);
      });

      elements.get("in-issue-key").value = "bad-key";
      await elements.get("in-issue-key").dispatch("input");
      await elements.get("btn-step-issue").dispatch("click");
      await netStarted;

      await elements.get("btn-reset-scenario").dispatch("click");
      await elements.get("btn-run-all").dispatch("click");
      await flush(() => elements.get("badge-gate").textContent === "READY");

      releaseNetError();
      await new Promise((resolve) => setTimeout(resolve, 60));

      assert.equal(getUnhandledRejections().length, 0);
      assert.equal(elements.get("error-banner").classList.contains("visible"), false);
      assert.equal(elements.get("error-banner").textContent, "");
      assert.equal(elements.get("badge-gate").textContent, "READY");
      setFetch(liveFetch);
    });
  });

  it("contains zero hardcoded secrets across newly added demo and test files", () => {
    const filesToScan = [
      "demo/scenarios.js",
      "demo/server.js",
      "demo/public/index.html",
      "test/demoServer.test.js",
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
