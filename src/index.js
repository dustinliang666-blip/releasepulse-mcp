import {
  ValidationError,
  analyzeIssueRisk,
  buildReleaseChecklist,
  mapPrBlastRadius,
} from "./riskEngine.js";

export const ACTION_KEYS = Object.freeze({
  ANALYZE_ISSUE_RISK: "analyze-issue-risk",
  MAP_PR_BLAST_RADIUS: "map-pr-blast-radius",
  BUILD_RELEASE_CHECKLIST: "build-release-checklist",
});

const ACTION_HANDLERS = Object.freeze({
  [ACTION_KEYS.ANALYZE_ISSUE_RISK]: {
    handler: analyzeIssueRisk,
    jsonFields: { labels: "array", criticalModules: "array" },
  },
  [ACTION_KEYS.MAP_PR_BLAST_RADIUS]: {
    handler: mapPrBlastRadius,
    jsonFields: { changedFiles: "array", serviceBoundaries: "object" },
  },
  [ACTION_KEYS.BUILD_RELEASE_CHECKLIST]: {
    handler: buildReleaseChecklist,
    jsonFields: { issueAnalyses: "array", prBlastMaps: "array" },
  },
});

const MAX_JSON_INPUT_BYTES = 256 * 1024;

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function ownProperty(obj, key) {
  return isObject(obj) && Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function resolveActionKey(payload, context) {
  const payloadContext = ownProperty(payload, "context");
  const extension = ownProperty(context, "extension");
  const keys = [
    ownProperty(context, "moduleKey"),
    ownProperty(payloadContext, "moduleKey"),
    ownProperty(extension, "key"),
  ].filter((key) => key !== undefined);
  const [actionKey] = keys;
  return keys.every((key) => key === actionKey) ? actionKey : undefined;
}

function parseJsonInput(value, field, type) {
  if (typeof value !== "string") {
    throw new ValidationError(`${field} must be a JSON-encoded ${type} string.`);
  }
  if (value.length > MAX_JSON_INPUT_BYTES || Buffer.byteLength(value, "utf8") > MAX_JSON_INPUT_BYTES) {
    throw new ValidationError(`${field} must be at most ${MAX_JSON_INPUT_BYTES} UTF-8 bytes.`);
  }

  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new ValidationError(`${field} must contain valid JSON.`);
  }
  // JSON.parse can only produce ordinary objects for JSON object values.
  if (!(type === "array" ? Array.isArray(parsed) : isObject(parsed))) {
    throw new ValidationError(`${field} must encode a JSON ${type}.`);
  }
  return parsed;
}

function resolveActionInputs(payload, jsonFields) {
  if (!isObject(payload)) {
    return payload;
  }
  const nestedInputs = ownProperty(payload, "inputs");
  const source = isObject(nestedInputs) ? nestedInputs : payload;
  const { context: _context, actionKey: _actionKey, action: _action, ...inputs } = source;
  for (const [field, type] of Object.entries(jsonFields)) {
    if (Object.hasOwn(inputs, field)) {
      inputs[field] = parseJsonInput(inputs[field], field, type);
    }
  }
  return inputs;
}

export async function run(payload = {}, context = {}) {
  const actionKey = resolveActionKey(payload, context);

  if (typeof actionKey !== "string" || !Object.hasOwn(ACTION_HANDLERS, actionKey)) {
    return {
      ok: false,
      actionKey: "",
      error: {
        code: "UNKNOWN_ACTION",
        message: "Provide a supported module key in the Forge invocation context. Context sources must agree.",
      },
    };
  }

  try {
    const { handler, jsonFields } = ACTION_HANDLERS[actionKey];
    const inputs = resolveActionInputs(payload, jsonFields);
    const data = handler(inputs);
    return {
      ok: true,
      actionKey,
      data,
      meta: {
        engine: "ReleasePulse MCP",
        deterministic: true,
      },
    };
  } catch (err) {
    if (err instanceof ValidationError) {
      return {
        ok: false,
        actionKey,
        error: {
          code: err.code,
          message: err.message,
        },
      };
    }
    return {
      ok: false,
      actionKey,
      error: {
        code: "INTERNAL_ERROR",
        message: "Unexpected error while executing ReleasePulse action.",
      },
    };
  }
}
