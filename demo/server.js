import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { run } from "../src/index.js";
import { DEMO_SCENARIOS } from "./scenarios.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "..");
const MANIFEST_PATH = path.join(APP_ROOT, "manifest.yml");
const INDEX_HTML_PATH = path.join(__dirname, "public", "index.html");

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 4173;
export const MAX_BODY_BYTES = 256 * 1024;

const SECURITY_HEADERS = Object.freeze({
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
});

const HTML_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "connect-src 'self'",
  "img-src 'self' data:",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// Strict zero-dependency parser for the Forge manifest.yml block-style YAML subset.
export function parseManifestYaml(source) {
  const lines = source.split(/\r?\n/);
  const mappingEntry = /^([a-zA-Z0-9_-]+(?::[a-zA-Z0-9_-]+)*):(?: +(.*)|$)/;
  let cursor = 0;

  function peek() {
    while (cursor < lines.length && /^ *(#.*)?$/.test(lines[cursor])) {
      cursor += 1;
    }
    if (cursor === lines.length) {
      return undefined;
    }
    const indent = lines[cursor].match(/^ */)[0].length;
    if (indent % 2 !== 0 || lines[cursor].includes("\t")) {
      throw new Error(`Invalid YAML indentation on line ${cursor + 1}`);
    }
    return { indent, text: lines[cursor].slice(indent).trimEnd() };
  }

  function readScalar(value) {
    if (value === "true") return true;
    if (value === "false") return false;
    if (value === "null" || value === "~") return null;
    if (/^-?(0|[1-9]\d*)$/.test(value)) return Number(value);
    if (value.startsWith('"')) {
      const parsed = JSON.parse(value);
      if (typeof parsed !== "string") {
        throw new Error(`Expected quoted string scalar: ${value}`);
      }
      return parsed;
    }
    if (value.startsWith("'")) {
      if (!/^'(?:[^']|'')*'$/.test(value)) {
        throw new Error(`Unterminated single-quoted scalar: ${value}`);
      }
      return value.slice(1, -1).replace(/''/g, "'");
    }
    if (!value || /^[&*![\]{}>|%@#~]|^-(?:\s|$)|:\s|:$|\s#/.test(value)) {
      throw new Error(`Unsupported YAML scalar: ${value}`);
    }
    return value;
  }

  function readValue(value, indent) {
    if (value === undefined) {
      return readNode(indent + 2);
    }
    if (value !== "|") {
      return readScalar(value);
    }
    const block = [];
    const padding = " ".repeat(indent + 2);
    while (cursor < lines.length) {
      const line = lines[cursor];
      if (line.trim() && !line.startsWith(padding)) {
        break;
      }
      block.push(line.slice(padding.length));
      cursor += 1;
    }
    if (!block.some((line) => line.trim())) {
      throw new Error("Expected a non-empty literal YAML block");
    }
    return block.join("\n").replace(/\n*$/, "\n");
  }

  function readMap(indent, firstEntry) {
    const entries = Object.create(null);
    function addEntry(text) {
      const match = text.match(mappingEntry);
      if (!match) {
        throw new Error(`Expected a YAML mapping entry: ${text}`);
      }
      const [, key, value] = match;
      if (Object.hasOwn(entries, key)) {
        throw new Error(`Duplicate YAML key: ${key}`);
      }
      entries[key] = readValue(value, indent);
    }

    if (firstEntry !== undefined) {
      addEntry(firstEntry);
    }
    while (peek()?.indent === indent) {
      const { text } = peek();
      cursor += 1;
      addEntry(text);
    }
    return entries;
  }

  function readNode(indent) {
    const line = peek();
    if (!line || line.indent !== indent) {
      throw new Error("Expected an indented YAML value");
    }
    if (!line.text.startsWith("- ")) {
      return readMap(indent);
    }
    const items = [];
    while (peek()?.indent === indent) {
      const { text } = peek();
      if (!text.startsWith("- ")) {
        throw new Error("Expected a YAML list item");
      }
      cursor += 1;
      const value = text.slice(2);
      items.push(mappingEntry.test(value) ? readMap(indent + 2, value) : readScalar(value));
    }
    return items;
  }

  const parsed = readNode(0);
  if (peek() !== undefined) {
    throw new Error("Unexpected trailing content in manifest.yml");
  }
  return parsed;
}

export function loadManifestContract(manifestPath = MANIFEST_PATH) {
  const source = fs.readFileSync(manifestPath, "utf8");
  const manifest = parseManifestYaml(source);
  const mcpModule = manifest.modules?.["rovo:mcp"]?.[0];
  const agentModule = manifest.modules?.["rovo:agent"]?.[0];
  const actions = manifest.modules?.action ?? [];
  const fnModule = manifest.modules?.function?.[0];

  if (!mcpModule || !Array.isArray(mcpModule.tools)) {
    throw new Error("manifest.yml is missing a valid rovo:mcp module.");
  }

  const actionByKey = new Map();
  for (const action of actions) {
    actionByKey.set(action.key, action);
  }

  const toolDefinitions = mcpModule.tools.map((toolKey) => {
    const action = actionByKey.get(toolKey);
    if (!action) {
      throw new Error(`manifest.yml rovo:mcp tool '${toolKey}' has no matching action module.`);
    }
    const properties = {};
    const required = [];
    for (const [inputKey, inputDef] of Object.entries(action.inputs ?? {})) {
      properties[inputKey] = {
        type: inputDef.type,
        title: inputDef.title,
        description: inputDef.description,
      };
      if (inputDef.required === true) {
        required.push(inputKey);
      }
    }
    return {
      name: action.key,
      title: action.name,
      description: action.description,
      actionVerb: action.actionVerb,
      handler: fnModule?.handler ?? "index.run",
      annotations: {
        readOnlyHint: action.actionVerb === "GET",
      },
      inputSchema: {
        type: "object",
        properties,
        required,
        additionalProperties: false,
      },
    };
  });

  return {
    appName: mcpModule.name,
    mcpKey: mcpModule.key,
    runtime: manifest.app?.runtime?.name ?? "unknown",
    appId: manifest.app?.id ?? "",
    scopes: [...(manifest.permissions?.scopes ?? [])],
    externalPermissionsConfigured: Object.hasOwn(manifest.permissions ?? {}, "external"),
    remoteCount: (manifest.remotes ?? []).length,
    tools: [...mcpModule.tools],
    toolSet: new Set(mcpModule.tools),
    toolDefinitions,
    toolDefByName: new Map(toolDefinitions.map((def) => [def.name, def])),
    agent: agentModule
      ? {
          key: agentModule.key,
          name: agentModule.name,
          description: agentModule.description,
          conversationStarters: [...(agentModule.conversationStarters ?? [])],
          actions: [...(agentModule.actions ?? [])],
        }
      : null,
  };
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body, "utf8"),
    ...extraHeaders,
  });
  res.end(body);
}

function sendHtml(res, statusCode, html) {
  res.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    "Content-Security-Policy": HTML_CSP,
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(html, "utf8"),
  });
  res.end(html);
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve) => {
    const contentLengthHeader = req.headers["content-length"];
    if (contentLengthHeader !== undefined) {
      const declaredLength = Number(contentLengthHeader);
      if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        req.resume();
        resolve({
          ok: false,
          statusCode: 413,
          code: "PAYLOAD_TOO_LARGE",
          message: `Request body exceeds the ${maxBytes} byte limit.`,
        });
        return;
      }
    }

    const chunks = [];
    let totalBytes = 0;
    let exceeded = false;
    let settled = false;

    req.on("data", (chunk) => {
      if (settled || exceeded) {
        return;
      }
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        exceeded = true;
        settled = true;
        chunks.length = 0;
        req.resume();
        resolve({
          ok: false,
          statusCode: 413,
          code: "PAYLOAD_TOO_LARGE",
          message: `Request body exceeds the ${maxBytes} byte limit.`,
        });
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (settled) {
        return;
      }
      settled = true;
      if (exceeded) {
        resolve({
          ok: false,
          statusCode: 413,
          code: "PAYLOAD_TOO_LARGE",
          message: `Request body exceeds the ${maxBytes} byte limit.`,
        });
        return;
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) {
        resolve({
          ok: false,
          statusCode: 400,
          code: "INVALID_JSON",
          message: "Request body must be a non-empty JSON object.",
        });
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!isPlainObject(parsed)) {
          resolve({
            ok: false,
            statusCode: 400,
            code: "VALIDATION_ERROR",
            message: "Request body must be a JSON object.",
          });
          return;
        }
        resolve({ ok: true, data: parsed });
      } catch {
        resolve({
          ok: false,
          statusCode: 400,
          code: "INVALID_JSON",
          message: "Request body contains invalid JSON.",
        });
      }
    });

    req.on("error", () => {
      if (settled) {
        return;
      }
      settled = true;
      resolve({
        ok: false,
        statusCode: 400,
        code: "REQUEST_STREAM_ERROR",
        message: "Failed to read request body.",
      });
    });
  });
}

const JSON_ENCODED_STRING_FIELDS = new Set([
  "labels",
  "criticalModules",
  "changedFiles",
  "serviceBoundaries",
  "issueAnalyses",
  "prBlastMaps",
]);

function isJsonContentType(contentTypeHeader) {
  if (typeof contentTypeHeader !== "string") {
    return false;
  }
  const parts = contentTypeHeader.split(";");
  const mediaType = parts[0].trim().toLowerCase();
  if (mediaType !== "application/json") {
    return false;
  }
  for (let i = 1; i < parts.length; i += 1) {
    const param = parts[i].trim();
    if (!param) {
      continue;
    }
    const eqIndex = param.indexOf("=");
    if (eqIndex <= 0) {
      return false;
    }
    const paramName = param.slice(0, eqIndex).trim().toLowerCase();
    let paramValue = param.slice(eqIndex + 1).trim();
    if (paramValue.startsWith('"') && paramValue.endsWith('"') && paramValue.length >= 2) {
      paramValue = paramValue.slice(1, -1);
    }
    if (paramName === "charset") {
      const normalizedCharset = paramValue.toLowerCase();
      if (normalizedCharset !== "utf-8" && normalizedCharset !== "utf8") {
        return false;
      }
    }
  }
  return true;
}

function validateToolArgsAgainstSchema(toolDef, args) {
  const properties = toolDef.inputSchema.properties;
  const required = toolDef.inputSchema.required;

  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(properties, key)) {
      return {
        ok: false,
        code: "VALIDATION_ERROR",
        message: `Unexpected argument '${key}' for tool '${toolDef.name}'. Only manifest schema properties are allowed.`,
      };
    }
  }

  for (const reqKey of required) {
    if (!Object.hasOwn(args, reqKey) || args[reqKey] === undefined || args[reqKey] === null) {
      return {
        ok: false,
        code: "VALIDATION_ERROR",
        message: `Missing required argument '${reqKey}' for tool '${toolDef.name}'.`,
      };
    }
  }

  for (const key of Object.keys(args)) {
    const val = args[key];
    if (val === undefined) {
      continue;
    }
    // Explicit null on an optional input means "omitted" on the Forge wire;
    // required arguments were already rejected above.
    if (val === null && !required.includes(key)) {
      continue;
    }
    if (JSON_ENCODED_STRING_FIELDS.has(key)) {
      continue;
    }
    const expectedType = properties[key].type;
    if (expectedType === "string" && typeof val !== "string") {
      return {
        ok: false,
        code: "VALIDATION_ERROR",
        message: `Argument '${key}' for tool '${toolDef.name}' must be a string.`,
      };
    }
    if (expectedType === "integer" && (typeof val !== "number" || !Number.isInteger(val))) {
      return {
        ok: false,
        code: "VALIDATION_ERROR",
        message: `Argument '${key}' for tool '${toolDef.name}' must be an integer.`,
      };
    }
    if (expectedType === "number" && (typeof val !== "number" || !Number.isFinite(val))) {
      return {
        ok: false,
        code: "VALIDATION_ERROR",
        message: `Argument '${key}' for tool '${toolDef.name}' must be a finite number.`,
      };
    }
  }

  return { ok: true };
}

function resolveMcpRequest(body) {
  const rawMethod = Object.hasOwn(body, "method") ? body.method : undefined;
  const rawTool = Object.hasOwn(body, "tool") ? body.tool : undefined;
  const method = typeof rawMethod === "string" ? rawMethod : undefined;

  if (method === "tools/list" || rawTool === "tools/list") {
    return { kind: "tools/list" };
  }

  if (method === "tools/call") {
    const params = Object.hasOwn(body, "params") ? body.params : undefined;
    if (!isPlainObject(params)) {
      return {
        kind: "error",
        statusCode: 400,
        code: "VALIDATION_ERROR",
        message: "tools/call requires a plain object params field.",
      };
    }
    const name = Object.hasOwn(params, "name") ? params.name : undefined;
    const rawArgs = Object.hasOwn(params, "arguments") ? params.arguments : undefined;
    const args = rawArgs === undefined ? {} : rawArgs;
    if (typeof name !== "string" || !name.trim()) {
      return {
        kind: "error",
        statusCode: 400,
        code: "VALIDATION_ERROR",
        message: "tools/call params.name must be a non-empty string.",
      };
    }
    if (!isPlainObject(args)) {
      return {
        kind: "error",
        statusCode: 400,
        code: "VALIDATION_ERROR",
        message: "tools/call params.arguments must be a plain object.",
      };
    }
    return { kind: "tools/call", toolName: name, args };
  }

  if (typeof rawTool === "string") {
    const rawArgs = Object.hasOwn(body, "arguments") ? body.arguments : undefined;
    const args = rawArgs === undefined ? {} : rawArgs;
    if (!isPlainObject(args)) {
      return {
        kind: "error",
        statusCode: 400,
        code: "VALIDATION_ERROR",
        message: "arguments must be a plain object.",
      };
    }
    return { kind: "tools/call", toolName: rawTool, args };
  }

  return {
    kind: "error",
    statusCode: 400,
    code: "VALIDATION_ERROR",
    message: "Provide either { method: 'tools/list' }, { tool, arguments }, or { method: 'tools/call', params: { name, arguments } }.",
  };
}

export function createDemoServer(options = {}) {
  const host = options.host ?? DEFAULT_HOST;
  const port = options.port ?? DEFAULT_PORT;

  if (host !== DEFAULT_HOST) {
    throw new Error(`Demo server only allows loopback binding to ${DEFAULT_HOST}; received '${host}'.`);
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port '${port}'. Expected an integer between 0 and 65535.`);
  }

  const manifest = loadManifestContract(options.manifestPath ?? MANIFEST_PATH);
  const indexHtmlPath = options.indexHtmlPath ?? INDEX_HTML_PATH;
  const cachedIndexHtml = fs.readFileSync(indexHtmlPath, "utf8");

  const server = http.createServer(async (req, res) => {
    try {
      const requestUrl = new URL(req.url ?? "/", `http://${DEFAULT_HOST}`);
      const pathname = requestUrl.pathname;
      const method = req.method ?? "GET";

      if (pathname === "/" || pathname === "/index.html") {
        if (method !== "GET") {
          sendJson(
            res,
            405,
            { ok: false, error: { code: "METHOD_NOT_ALLOWED", message: "Use GET for the workbench UI." } },
            { Allow: "GET" }
          );
          return;
        }
        sendHtml(res, 200, cachedIndexHtml);
        return;
      }

      if (pathname === "/api/health") {
        if (method !== "GET") {
          sendJson(
            res,
            405,
            { ok: false, error: { code: "METHOD_NOT_ALLOWED", message: "Use GET for /api/health." } },
            { Allow: "GET" }
          );
          return;
        }
        sendJson(res, 200, {
          ok: true,
          app: manifest.appName,
          mcpKey: manifest.mcpKey,
          runtime: manifest.runtime,
          scopes: manifest.scopes,
          externalPermissionsConfigured: manifest.externalPermissionsConfigured,
          remoteCount: manifest.remoteCount,
          tools: manifest.tools,
          toolDefinitions: manifest.toolDefinitions,
          agent: manifest.agent,
        });
        return;
      }

      if (pathname === "/api/scenarios") {
        if (method !== "GET") {
          sendJson(
            res,
            405,
            { ok: false, error: { code: "METHOD_NOT_ALLOWED", message: "Use GET for /api/scenarios." } },
            { Allow: "GET" }
          );
          return;
        }
        sendJson(res, 200, {
          ok: true,
          scenarios: DEMO_SCENARIOS,
        });
        return;
      }

      if (pathname === "/api/mcp/call") {
        if (method !== "POST") {
          sendJson(
            res,
            405,
            { ok: false, error: { code: "METHOD_NOT_ALLOWED", message: "Use POST for /api/mcp/call." } },
            { Allow: "POST" }
          );
          return;
        }

        if (!isJsonContentType(req.headers["content-type"])) {
          req.resume();
          const declaredLength = Number(req.headers["content-length"]);
          const closeHeaders = Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES
            ? { Connection: "close" }
            : {};
          sendJson(
            res,
            415,
            {
              ok: false,
              error: {
                code: "UNSUPPORTED_MEDIA_TYPE",
                message: "Content-Type must be application/json (optional charset=utf-8).",
              },
            },
            closeHeaders
          );
          return;
        }

        const parsedBody = await readJsonBody(req, MAX_BODY_BYTES);
        if (!parsedBody.ok) {
          sendJson(
            res,
            parsedBody.statusCode,
            {
              ok: false,
              error: {
                code: parsedBody.code,
                message: parsedBody.message,
              },
            },
            parsedBody.statusCode === 413 ? { Connection: "close" } : {}
          );
          return;
        }

        const resolved = resolveMcpRequest(parsedBody.data);
        if (resolved.kind === "error") {
          sendJson(res, resolved.statusCode, {
            ok: false,
            error: {
              code: resolved.code,
              message: resolved.message,
            },
          });
          return;
        }

        if (resolved.kind === "tools/list") {
          sendJson(res, 200, {
            ok: true,
            method: "tools/list",
            protocol: "rovo:mcp",
            server: {
              key: manifest.mcpKey,
              name: manifest.appName,
            },
            result: {
              tools: manifest.toolDefinitions,
            },
          });
          return;
        }

        const { toolName, args } = resolved;
        if (!manifest.toolSet.has(toolName)) {
          sendJson(res, 400, {
            ok: false,
            method: "tools/call",
            tool: toolName,
            error: {
              code: "UNKNOWN_TOOL",
              message: `Unknown MCP tool '${toolName}'. Supported tools: ${manifest.tools.join(", ")}.`,
            },
            supportedTools: manifest.tools,
          });
          return;
        }

        const toolDef = manifest.toolDefByName.get(toolName);
        const schemaCheck = validateToolArgsAgainstSchema(toolDef, args);
        if (!schemaCheck.ok) {
          const schemaError = { code: schemaCheck.code, message: schemaCheck.message };
          sendJson(res, 400, {
            ok: false,
            method: "tools/call",
            tool: toolName,
            request: {
              method: "tools/call",
              params: {
                name: toolName,
                arguments: args,
              },
            },
            error: schemaError,
            result: {
              isError: true,
              content: [
                {
                  type: "text",
                  text: JSON.stringify(schemaError),
                },
              ],
            },
          });
          return;
        }

        // Optional Forge inputs may arrive as explicit null over the wire (Jira
        // frequently omits them); treat null as omitted. Required arguments were
        // already rejected by validateToolArgsAgainstSchema.
        const requiredKeys = new Set(toolDef.inputSchema.required);
        const validatedArgs = {};
        for (const key of Object.keys(args)) {
          if (args[key] === null && !requiredKeys.has(key)) {
            continue;
          }
          validatedArgs[key] = args[key];
        }

        const startedAt = performance.now();
        // Enforce Forge's real trusted invocation context and JSON-string argument contract.
        const forgePayload = {
          ...validatedArgs,
          context: { moduleKey: toolName },
        };
        const forgeResponse = await run(forgePayload, { moduleKey: toolName });
        const durationMs = Number((performance.now() - startedAt).toFixed(2));

        if (!forgeResponse.ok) {
          const statusCode = forgeResponse.error?.code === "INTERNAL_ERROR" ? 500 : 400;
          sendJson(res, statusCode, {
            ok: false,
            method: "tools/call",
            tool: toolName,
            durationMs,
            request: {
              method: "tools/call",
              params: {
                name: toolName,
                arguments: args,
              },
            },
            error: forgeResponse.error,
            forgeResponse,
            result: {
              isError: true,
              content: [
                {
                  type: "text",
                  text: JSON.stringify(forgeResponse.error),
                },
              ],
            },
          });
          return;
        }

        sendJson(res, 200, {
          ok: true,
          method: "tools/call",
          tool: toolName,
          durationMs,
          request: {
            method: "tools/call",
            params: {
              name: toolName,
              arguments: args,
            },
          },
          forgeResponse,
          result: {
            isError: false,
            structuredContent: forgeResponse.data,
            content: [
              {
                type: "text",
                text: JSON.stringify(forgeResponse.data, null, 2),
              },
            ],
          },
        });
        return;
      }

      sendJson(res, 404, {
        ok: false,
        error: {
          code: "NOT_FOUND",
          message: `Route '${pathname}' not found.`,
        },
      });
    } catch {
      if (!res.headersSent) {
        sendJson(res, 500, {
          ok: false,
          error: {
            code: "INTERNAL_ERROR",
            message: "Unexpected error while handling workbench request.",
          },
        });
      } else {
        res.end();
      }
    }
  });

  return {
    server,
    host,
    port,
    manifest,
    start() {
      return new Promise((resolve, reject) => {
        const onError = (err) => {
          server.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          server.off("error", onError);
          const addr = server.address();
          const boundPort = typeof addr === "object" && addr ? addr.port : port;
          resolve({
            host,
            port: boundPort,
            url: `http://${host}:${boundPort}`,
          });
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, host);
      });
    },
    close() {
      return new Promise((resolve, reject) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close((err) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        });
      });
    },
  };
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  const envPort = process.env.PORT !== undefined ? Number(process.env.PORT) : DEFAULT_PORT;
  const app = createDemoServer({ host: DEFAULT_HOST, port: envPort });
  app
    .start()
    .then(({ url }) => {
      process.stdout.write(`ReleasePulse MCP Demo Workbench listening on ${url}\n`);
    })
    .catch((err) => {
      process.stderr.write(`Failed to start ReleasePulse MCP Demo Workbench: ${err.message}\n`);
      process.exitCode = 1;
    });
}
