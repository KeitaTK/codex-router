const ROLE_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
const TOOL_LABEL_PATTERN = /^[A-Za-z0-9_.:-]{1,160}$/;
const MAX_DENY_NAMESPACES = 64;
const MAX_REPORTED_NAMESPACES = 16;
const NAMESPACE_DELIMITER = "__";

export const DEFAULT_SUBAGENT_DENY_NAMESPACES = Object.freeze([
  "mcp__codex_apps__gmail",
  "mcp__codex_apps__google_drive",
  "mcp__codex_apps__trello",
  "mcp__codex_apps__sites",
]);

function safeRole(value) {
  return typeof value === "string" && ROLE_PATTERN.test(value) ? value : undefined;
}

function safeNamespace(value) {
  return typeof value === "string" && TOOL_LABEL_PATTERN.test(value) ? value : undefined;
}

function uniqueNamespaces(value) {
  if (!Array.isArray(value)) return undefined;
  if (value.length === 0) return [];
  const names = [];
  const seen = new Set();
  for (const entry of value.slice(0, MAX_DENY_NAMESPACES)) {
    const name = safeNamespace(entry);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names.length ? names : undefined;
}

function configuredRolePolicies(env) {
  const raw = env?.CODEX_ROUTER_SUBAGENT_TOOL_DENY_BY_ROLE;
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const policies = new Map();
  for (const [role, value] of Object.entries(parsed)) {
    const safe = safeRole(role);
    const namespaces = uniqueNamespaces(value);
    if (safe && namespaces) policies.set(safe, namespaces);
  }
  return policies.size ? policies : undefined;
}

function policyFor(metadata, env) {
  if (metadata?.isSubagent !== true) return undefined;
  const role = safeRole(metadata.agentRole) ?? "default";
  const configured = configuredRolePolicies(env);
  if (configured?.has(role)) {
    return { role, source: "environment", denyNamespaces: configured.get(role) };
  }
  if (configured?.has("*")) {
    return { role, source: "environment", denyNamespaces: configured.get("*") };
  }
  return {
    role,
    source: "default",
    denyNamespaces: [...DEFAULT_SUBAGENT_DENY_NAMESPACES],
  };
}

function identifier(value) {
  if (typeof value?.function?.name === "string") return value.function.name;
  return typeof value?.name === "string" ? value.name : undefined;
}

function declarationNamespace(tool, denied) {
  if (tool?.type === "namespace") return safeNamespace(tool.name);
  const native = safeNamespace(tool?.namespace);
  if (native) return native;
  const name = identifier(tool);
  if (typeof name !== "string") return undefined;
  for (const namespace of denied) {
    if (name === namespace || name.startsWith(`${namespace}${NAMESPACE_DELIMITER}`)) {
      return namespace;
    }
  }
  return undefined;
}

function rememberReference(item, denied, referenced) {
  const native = safeNamespace(item?.namespace);
  if (native && denied.has(native)) referenced.add(native);
  const name = identifier(item);
  if (typeof name !== "string") return;
  for (const namespace of denied) {
    if (name === namespace || name.startsWith(`${namespace}${NAMESPACE_DELIMITER}`)) {
      referenced.add(namespace);
    }
  }
}

function referencedNamespaces(input, toolChoice, denied) {
  const referenced = new Set();
  for (const item of Array.isArray(input) ? input : []) {
    if (item?.type === "function_call" || item?.type === "custom_tool_call") {
      rememberReference(item, denied, referenced);
    }
  }
  if (toolChoice?.type === "function" || toolChoice?.type === "custom") {
    rememberReference(toolChoice, denied, referenced);
  } else if (toolChoice?.type === "allowed_tools" && Array.isArray(toolChoice.tools)) {
    for (const choice of toolChoice.tools) {
      if (choice?.type === "function" || choice?.type === "custom") {
        rememberReference(choice, denied, referenced);
      }
    }
  }
  return referenced;
}

function jsonBytes(value) {
  try {
    const encoded = JSON.stringify(value);
    return typeof encoded === "string" ? Buffer.byteLength(encoded, "utf8") : 0;
  } catch {
    return 0;
  }
}

// The router's subagent bootstrap otherwise inherits every connector on every
// turn, while the parent and Work modes need that same surface. Filter only
// declarations known to be optional for child work, and retain any namespace
// already referenced by this transcript so a tool call can never lose its
// matching definition mid-history.
export function filterSubagentToolSurface(
  tools,
  { isSubagent, agentRole, input, toolChoice, env = process.env } = {},
) {
  const policy = policyFor({ isSubagent, agentRole }, env);
  if (!policy || !Array.isArray(tools)) return { tools, filter: undefined };

  const denied = new Set(policy.denyNamespaces);
  const referenced = referencedNamespaces(input, toolChoice, denied);
  const removed = new Set();
  const kept = [];
  let removedDeclarations = 0;

  for (const tool of tools) {
    const namespace = declarationNamespace(tool, denied);
    if (namespace && denied.has(namespace) && !referenced.has(namespace)) {
      removed.add(namespace);
      removedDeclarations += 1;
      continue;
    }
    kept.push(tool);
  }

  const beforeBytes = jsonBytes(tools);
  const afterBytes = jsonBytes(kept);
  return {
    tools: kept,
    filter: {
      version: 1,
      role: policy.role,
      source: policy.source,
      removedDeclarations,
      removedNamespaces: [...removed].sort().slice(0, MAX_REPORTED_NAMESPACES),
      beforeBytes,
      afterBytes,
      savedBytes: Math.max(0, beforeBytes - afterBytes),
    },
  };
}
