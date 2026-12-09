import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_SUBAGENT_DENY_NAMESPACES,
  filterSubagentToolSurface,
} from "../src/subagent-tool-surface.mjs";

function namespace(name) {
  return {
    type: "namespace",
    name,
    tools: [{ type: "function", name: "run", parameters: { type: "object" } }],
  };
}

const TOOLS = [
  { type: "function", name: "read_file", parameters: { type: "object" } },
  namespace("mcp__codex_apps__gmail"),
  namespace("mcp__codex_apps__google_drive"),
  namespace("mcp__codex_apps__trello"),
  namespace("mcp__codex_apps__sites"),
  namespace("mcp__ardupilot_web_search"),
];

test("leaves parent and Work tool surfaces unchanged", () => {
  const result = filterSubagentToolSurface(TOOLS, { isSubagent: false });
  assert.strictEqual(result.tools, TOOLS);
  assert.equal(result.filter, undefined);
});

test("filters the default optional app namespaces for subagents", () => {
  const result = filterSubagentToolSurface(TOOLS, { isSubagent: true });
  assert.deepEqual(
    result.tools.map((tool) => tool.name),
    ["read_file", "mcp__ardupilot_web_search"],
  );
  assert.deepEqual(result.filter.removedNamespaces, [
    ...DEFAULT_SUBAGENT_DENY_NAMESPACES,
  ].sort());
  assert.equal(result.filter.role, "default");
  assert.equal(result.filter.source, "default");
  assert.equal(result.filter.removedDeclarations, 4);
  assert.ok(result.filter.savedBytes > 0);
});

test("uses an explicit role policy without changing other roles", () => {
  const env = {
    CODEX_ROUTER_SUBAGENT_TOOL_DENY_BY_ROLE: JSON.stringify({
      email: ["mcp__codex_apps__trello"],
    }),
  };
  const email = filterSubagentToolSurface(TOOLS, {
    isSubagent: true,
    agentRole: "email",
    env,
  });
  assert.deepEqual(
    email.tools.map((tool) => tool.name),
    [
      "read_file",
      "mcp__codex_apps__gmail",
      "mcp__codex_apps__google_drive",
      "mcp__codex_apps__sites",
      "mcp__ardupilot_web_search",
    ],
  );
  assert.equal(email.filter.role, "email");
  assert.equal(email.filter.source, "environment");

  const worker = filterSubagentToolSurface(TOOLS, {
    isSubagent: true,
    agentRole: "worker",
    env,
  });
  assert.equal(worker.filter.role, "worker");
  assert.equal(worker.filter.source, "default");
  assert.equal(worker.filter.removedDeclarations, 4);
});

test("retains a filtered namespace already referenced by transcript history", () => {
  const input = [{
    type: "function_call",
    name: "send_email",
    namespace: "mcp__codex_apps__gmail",
    arguments: "{}",
  }];
  const result = filterSubagentToolSurface(TOOLS, {
    isSubagent: true,
    input,
  });
  assert.ok(result.tools.some((tool) => tool.name === "mcp__codex_apps__gmail"));
  assert.equal(result.filter.removedDeclarations, 3);
});

test("filters flattened declarations and ignores malformed policy entries", () => {
  const tools = [
    { type: "function", name: "mcp__codex_apps__gmail__send_email" },
    { type: "function", name: "safe_tool" },
  ];
  const result = filterSubagentToolSurface(tools, {
    isSubagent: true,
    env: { CODEX_ROUTER_SUBAGENT_TOOL_DENY_BY_ROLE: '{"default":["bad\\nname"]}' },
  });
  assert.deepEqual(result.tools.map((tool) => tool.name), ["safe_tool"]);
  assert.equal(result.filter.source, "default");
});
