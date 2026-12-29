import { readFileSync } from "node:fs";

import { NATIVE_CATALOG_PATH } from "./paths.mjs";

// Native Codex features that run *through* the router -- the collaboration
// payload relay and the subagent certification parent -- both need a native
// model the signed-in account can actually run.
//
// The catalog lists slugs, not entitlements, and the historical `gpt-5.6-sol`
// default no longer serves every account: requesting it answers HTTP 400
// `model_unavailable`, which the relay reports as a payload failure and a
// certification parent reports as "no child ran on this route". One ordered
// authority answers "which native model hosts native agent work".
export function nativeAgentModelCandidates() {
  const candidates = [];
  const add = (value) => {
    const slug = typeof value === "string" ? value.trim() : "";
    if (slug && !candidates.includes(slug)) candidates.push(slug);
  };
  add(process.env.MODEL_ROUTER_AGENT_RELAY_MODEL);
  try {
    const parsed = JSON.parse(readFileSync(NATIVE_CATALOG_PATH, "utf8"));
    const models = Array.isArray(parsed?.models) ? parsed.models : [];
    const listed = models.find(
      (model) => typeof model?.slug === "string" && model.visibility === "list",
    );
    // The model this host serves native turns on, then the retired default,
    // then whatever the catalog itself puts first.
    add("gpt-6.2-sol");
    add("gpt-5.6-sol");
    add(listed?.slug);
    for (const model of models) add(model?.slug);
  } catch {
    add("gpt-6.2-sol");
    add("gpt-5.6-sol");
  }
  return candidates.length > 0 ? candidates : ["gpt-6.2-sol"];
}
