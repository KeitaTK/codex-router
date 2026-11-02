// Bounded request diagnostics for usage events. Counts, billing, routes, and
// retries stay in usage-events.mjs; this module only names a request and a
// small allowlist of ingress byte splits. It never stores headers, bodies,
// thread titles, or paths.
//
// The request ID is created by the /activity observer and includes its process
// instance ID, so a service restart cannot accidentally join unrelated requests.

export const ROUTER_INGRESS_OBSERVATION_POINT = "router_ingress";
export const TOOL_INGRESS_OBSERVATION_POINT = "router_ingress_tools";
export const GROK_OAUTH_46_SLUG = "grok-oauth/grok-4.6";
export const MUSE_SPARK_CONTRIBUTOR_SLUG = "openrouter/muse-spark-1.3-contributor";
export const DEEPSEEK_V4_1_FLASH_SLUG = "deepseek/deepseek-v4.1-flash";
export const MAX_TOOL_INGRESS_TOOLS = 24;
export const MAX_TOOL_INGRESS_NAMESPACES = 16;
export const MAX_TOOL_INGRESS_DECLARATIONS = 512;
export const MAX_TOOL_INGRESS_LEAVES = 2_048;

const REQUEST_ID_PATTERN = /^[A-Za-z0-9:_-]{1,160}$/;
const TOOL_LABEL_PATTERN = /^[A-Za-z0-9_.-]{1,160}$/;
const AGENT_ROLE_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
const MAX_CONTEXT_FIELD_BYTES = 1024 * 1024 * 1024;
const UNNAMESPACED_TOOL_GROUP = "unscoped";

export function safeDiagnosticRequestId(value) {
  if (typeof value !== "string") {
    if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
      value = String(value);
    } else {
      return undefined;
    }
  }
  const text = value.trim();
  return REQUEST_ID_PATTERN.test(text) ? text : undefined;
}

function safeByteCount(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return undefined;
  return Math.min(MAX_CONTEXT_FIELD_BYTES, Math.round(number));
}

export function utf8JsonBytes(value) {
  if (value === undefined) return 0;
  try {
    const encoded = JSON.stringify(value);
    if (typeof encoded !== "string") return 0;
    return Buffer.byteLength(encoded, "utf8");
  } catch {
    return 0;
  }
}

export function measureIngressContextBytes(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return undefined;
  }
  return {
    observationPoint: ROUTER_INGRESS_OBSERVATION_POINT,
    instructionsBytes: utf8JsonBytes(payload.instructions),
    toolsBytes: utf8JsonBytes(payload.tools),
    historyBytes: utf8JsonBytes(payload.input),
  };
}

function safeToolLabel(value) {
  return typeof value === "string" && TOOL_LABEL_PATTERN.test(value) ? value : undefined;
}

function toolName(tool) {
  const nested = tool?.function?.name;
  return safeToolLabel(
    typeof nested === "string" ? nested : tool?.name,
  );
}

function toolNamespace(tool) {
  return safeToolLabel(tool?.namespace);
}

function insertRanked(list, item, limit) {
  let index = list.findIndex(
    (current) =>
      item.bytes > current.bytes ||
      (item.bytes === current.bytes &&
        `${item.namespace}\0${item.name}` <
          `${current.namespace}\0${current.name}`),
  );
  if (index < 0) {
    if (list.length >= limit) return;
    index = list.length;
  }
  list.splice(index, 0, item);
  if (list.length > limit) list.pop();
}

function addNamespaceBytes(groups, namespace, bytes) {
  const group = safeToolLabel(namespace) ?? UNNAMESPACED_TOOL_GROUP;
  groups.set(group, (groups.get(group) ?? 0) + bytes);
}

// Tool definitions dominate some Codex ingress requests, but their names are
// enough to find which declarations to shrink. Measure serialized declarations
// only and retain a fixed-size ranked view; descriptions, schemas, arguments,
// URLs, and all other content stay out of the result.
export function measureIngressToolBytes(tools) {
  if (!Array.isArray(tools)) return undefined;
  const declarations = tools.slice(0, MAX_TOOL_INGRESS_DECLARATIONS);
  const rankedTools = [];
  const namespaceGroups = new Map();
  let declarationBytes = 0;
  let leafToolCount = 0;
  let leafToolsSeen = 0;
  let declarationsComplete = declarations.length === tools.length;

  for (const tool of declarations) {
    const bytes = utf8JsonBytes(tool);
    declarationBytes += bytes;
    const name = toolName(tool);
    const namespace = tool?.type === "namespace" ? name : toolNamespace(tool);
    addNamespaceBytes(namespaceGroups, namespace, bytes);

    if (tool?.type === "namespace" && Array.isArray(tool.tools)) {
      for (const child of tool.tools) {
        if (leafToolsSeen >= MAX_TOOL_INGRESS_LEAVES) {
          declarationsComplete = false;
          break;
        }
        leafToolsSeen += 1;
        leafToolCount += 1;
        const childName = toolName(child);
        if (!childName || !namespace) continue;
        insertRanked(
          rankedTools,
          { name: childName, namespace, bytes: utf8JsonBytes(child) },
          MAX_TOOL_INGRESS_TOOLS,
        );
      }
      if (leafToolsSeen >= MAX_TOOL_INGRESS_LEAVES) break;
      continue;
    }

    leafToolCount += 1;
    leafToolsSeen += 1;
    if (!name) continue;
    insertRanked(
      rankedTools,
      {
        name,
        ...(namespace ? { namespace } : {}),
        bytes,
      },
      MAX_TOOL_INGRESS_TOOLS,
    );
  }

  const rankedNamespaces = [...namespaceGroups]
    .map(([name, bytes]) => ({ name, bytes }))
    .sort((left, right) => right.bytes - left.bytes || left.name.localeCompare(right.name));
  const totalBytes = utf8JsonBytes(tools);
  return {
    observationPoint: TOOL_INGRESS_OBSERVATION_POINT,
    complete: declarationsComplete,
    declarationCount: declarations.length,
    declarationsOmitted: tools.length - declarations.length,
    leafToolCount,
    totalBytes,
    ...(declarationsComplete
      ? {
          entryBytes: declarationBytes,
          arrayOverheadBytes: Math.max(0, totalBytes - declarationBytes),
        }
      : {}),
    tools: rankedTools,
    toolsOmitted: Math.max(0, leafToolCount - rankedTools.length),
    namespaces: rankedNamespaces.slice(0, MAX_TOOL_INGRESS_NAMESPACES),
    namespacesOmitted: Math.max(
      0,
      namespaceGroups.size - MAX_TOOL_INGRESS_NAMESPACES,
    ),
  };
}

export function routedIngressToolBytes(payload, route) {
  if (
    route?.slug !== GROK_OAUTH_46_SLUG &&
    route?.slug !== MUSE_SPARK_CONTRIBUTOR_SLUG &&
    route?.slug !== DEEPSEEK_V4_1_FLASH_SLUG
  ) {
    return undefined;
  }
  return measureIngressToolBytes(payload?.tools);
}

export function grokOauth46IngressContextBytes(payload, route) {
  if (route?.slug !== GROK_OAUTH_46_SLUG) return undefined;
  return measureIngressContextBytes(payload);
}

// Extend the existing content-free byte split only to the two orchestration
// routes whose provider-side quota failures need component attribution.
export function routedIngressContextBytes(payload, route) {
  if (
    route?.slug !== GROK_OAUTH_46_SLUG &&
    route?.slug !== MUSE_SPARK_CONTRIBUTOR_SLUG &&
    route?.slug !== DEEPSEEK_V4_1_FLASH_SLUG
  ) {
    return undefined;
  }
  return measureIngressContextBytes(payload);
}

export function usesConfirmed402ReplayGate(route) {
  return (
    route?.slug === MUSE_SPARK_CONTRIBUTOR_SLUG ||
    route?.slug === DEEPSEEK_V4_1_FLASH_SLUG
  );
}

export function sanitizeContextBytes(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  if (value.observationPoint !== ROUTER_INGRESS_OBSERVATION_POINT) return undefined;
  return {
    observationPoint: ROUTER_INGRESS_OBSERVATION_POINT,
    instructionsBytes: safeByteCount(value.instructionsBytes) ?? 0,
    toolsBytes: safeByteCount(value.toolsBytes) ?? 0,
    historyBytes: safeByteCount(value.historyBytes) ?? 0,
  };
}

function safeDiagnosticToolEntry(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const name = safeToolLabel(value.name);
  const bytes = safeByteCount(value.bytes);
  if (!name || bytes === undefined) return undefined;
  const namespace = safeToolLabel(value.namespace);
  return {
    name,
    ...(namespace ? { namespace } : {}),
    bytes,
  };
}

function safeDiagnosticNamespaceEntry(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const name = safeToolLabel(value.name);
  const bytes = safeByteCount(value.bytes);
  return name && bytes !== undefined ? { name, bytes } : undefined;
}

export function sanitizeToolIngress(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  if (value.observationPoint !== TOOL_INGRESS_OBSERVATION_POINT) return undefined;
  const totalBytes = safeByteCount(value.totalBytes);
  if (totalBytes === undefined) return undefined;
  const tools = (Array.isArray(value.tools) ? value.tools : [])
    .slice(0, MAX_TOOL_INGRESS_TOOLS)
    .map(safeDiagnosticToolEntry)
    .filter(Boolean);
  const namespaces = (Array.isArray(value.namespaces) ? value.namespaces : [])
    .slice(0, MAX_TOOL_INGRESS_NAMESPACES)
    .map(safeDiagnosticNamespaceEntry)
    .filter(Boolean);
  const entryBytes = safeByteCount(value.entryBytes);
  const arrayOverheadBytes = safeByteCount(value.arrayOverheadBytes);
  return {
    observationPoint: TOOL_INGRESS_OBSERVATION_POINT,
    complete: value.complete === true,
    declarationCount: safeByteCount(value.declarationCount) ?? 0,
    declarationsOmitted: safeByteCount(value.declarationsOmitted) ?? 0,
    leafToolCount: safeByteCount(value.leafToolCount) ?? 0,
    totalBytes,
    ...(entryBytes !== undefined ? { entryBytes } : {}),
    ...(arrayOverheadBytes !== undefined ? { arrayOverheadBytes } : {}),
    tools,
    toolsOmitted: safeByteCount(value.toolsOmitted) ?? 0,
    namespaces,
    namespacesOmitted: safeByteCount(value.namespacesOmitted) ?? 0,
  };
}

export function sanitizeSubagentToolFilter(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  if (value.version !== 1 || value.source !== "default" && value.source !== "environment") {
    return undefined;
  }
  if (typeof value.role !== "string" || !AGENT_ROLE_PATTERN.test(value.role)) return undefined;
  const removedNamespaces = (Array.isArray(value.removedNamespaces)
    ? value.removedNamespaces
    : [])
    .slice(0, MAX_TOOL_INGRESS_NAMESPACES)
    .map(safeToolLabel)
    .filter(Boolean);
  const removedDeclarations = safeByteCount(value.removedDeclarations) ?? 0;
  const beforeBytes = safeByteCount(value.beforeBytes) ?? 0;
  const afterBytes = safeByteCount(value.afterBytes) ?? 0;
  const savedBytes = safeByteCount(value.savedBytes) ?? 0;
  return {
    version: 1,
    role: value.role,
    source: value.source,
    removedDeclarations,
    removedNamespaces,
    beforeBytes,
    afterBytes,
    savedBytes,
  };
}

export function sanitizeGrokStructuredPatch(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  if (typeof value.enabled !== "boolean" || typeof value.applied !== "boolean") return undefined;
  if (value.schemaVersion !== 1 || (value.applied && !value.enabled)) return undefined;
  if (value.mode !== undefined && value.mode !== "client_hook") return undefined;
  return {
    enabled: value.enabled, applied: value.applied, schemaVersion: 1,
    ...(value.mode === "client_hook" ? { mode: "client_hook" } : {}),
  };
}

export const KNOWN_SERVICE_TIERS = Object.freeze(["default", "priority"]);

export function knownServiceTier(value) {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return KNOWN_SERVICE_TIERS.includes(text) ? text : undefined;
}

export function actualServiceTierFromValue(value) {
  if (value === undefined || value === null) return { kind: "missing" };
  if (typeof value !== "string") return { kind: "unknown" };
  const text = value.trim();
  if (!text) return { kind: "missing" };
  const known = knownServiceTier(text);
  return known ? { kind: "known", value: known } : { kind: "unknown" };
}

export function serviceTierMetadata({
  requestedServiceTier,
  serviceTier,
  serviceTierUnknown,
  retries,
  emptyCompletionRetried,
} = {}) {
  const requested = knownServiceTier(requestedServiceTier);
  const actual = knownServiceTier(serviceTier);
  // A row that covers more than one charged attempt cannot carry one
  // attempt's tier, whichever retry path produced the second attempt.
  const multipleAttempts = Boolean(retries) || emptyCompletionRetried === true;
  return {
    ...(requested ? { requestedServiceTier: requested } : {}),
    ...(!multipleAttempts && actual ? { serviceTier: actual } : {}),
    ...(!multipleAttempts && !actual && serviceTierUnknown === true ? { serviceTierUnknown: true } : {}),
  };
}

export function usageDiagnosticMetadata({
  requestId,
  contextBytes,
  toolIngress,
  subagentToolFilter,
  grokStructuredPatch,
  requestedServiceTier,
} = {}) {
  const safeRequestId = safeDiagnosticRequestId(requestId);
  const safeContextBytes = sanitizeContextBytes(contextBytes);
  const safeToolIngress = sanitizeToolIngress(toolIngress);
  const safeSubagentToolFilter = sanitizeSubagentToolFilter(subagentToolFilter);
  const safeStructuredPatch = sanitizeGrokStructuredPatch(grokStructuredPatch);
  return {
    ...serviceTierMetadata({ requestedServiceTier }),
    ...(safeRequestId ? { requestId: safeRequestId } : {}),
    ...(safeContextBytes ? { contextBytes: safeContextBytes } : {}),
    ...(safeToolIngress ? { toolIngress: safeToolIngress } : {}),
    ...(safeSubagentToolFilter ? { subagentToolFilter: safeSubagentToolFilter } : {}),
    ...(safeStructuredPatch ? { grokStructuredPatch: safeStructuredPatch } : {}),
  };
}
