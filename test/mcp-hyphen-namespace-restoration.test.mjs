import assert from "node:assert/strict";
import test from "node:test";
import { restorePreflattenedToolNamespaces } from "../src/namespace-relay.mjs";

test("hyphenated MCP server_name restores to underscore namespace", () => {
  const namespace = "mcp__ardupilot_web_search";
  const name = "search_and_summarize";
  const tools = [{ type: "function", name: `${namespace}__${name}`, parameters: { type: "object", properties: {} } }];
  const clientMetadata = { "x-codex-turn-metadata": JSON.stringify({ tool_namespaces_info: { [namespace]: { name: namespace, functions: { [name]: { name, direct: true, source: { kind: "mcp", server_name: "ardupilot-web-search" } } } } } }) };
  const out = restorePreflattenedToolNamespaces(tools, clientMetadata);
  assert.equal(out.length, 1);
  assert.equal(out[0].type, "namespace");
  assert.equal(out[0].name, namespace);
  assert.equal(out[0].tools[0].name, name);
});
