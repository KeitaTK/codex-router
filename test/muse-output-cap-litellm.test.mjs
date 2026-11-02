import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { callerBaseUrl } from "../src/caller-auth.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const litellm = path.join(
  root,
  ".venv",
  "bin",
  process.platform === "win32" ? "litellm.exe" : "litellm",
);
const INTERNAL_KEY = "test-internal-service-key-with-sufficient-length";
const CALLER_KEY = "test-router-caller-capability-with-sufficient-length";
const MUSE = "openrouter/muse-spark-1.3-contributor";
const SIBLING = "openrouter/muse-spark-1.3";

async function openPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(typeof address === "object" && address);
  const port = address.port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function bodyJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function run(script, env) {
  const child = spawn(process.execPath, [path.join(root, "src", script)], {
    cwd: root,
    env: { ...process.env, ...env },
    stdio: ["ignore", "ignore", "pipe"],
  });
  child.stderr.setEncoding("utf8");
  let errors = "";
  child.stderr.on("data", (chunk) => {
    errors += chunk;
  });
  child.testErrors = () => errors;
  return child;
}

async function waitFor(url, child, options = {}) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`${url}: child exited ${child.exitCode}: ${child.testErrors().slice(-2000)}`);
    }
    try {
      const response = await fetch(url, options);
      if (response.ok) return;
    } catch {
      // The process has not bound its port yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`${url}: timed out: ${child.testErrors().slice(-2000)}`);
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    new Promise((resolve) => setTimeout(resolve, 5_000)),
  ]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

function chatCompletion(body) {
  return {
    id: "chatcmpl-muse-output-cap",
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: body.model,
    choices: [{
      index: 0,
      message: { role: "assistant", content: "ok" },
      finish_reason: "stop",
    }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
}

function chatCompletionStream(body) {
  return [
    `data: ${JSON.stringify({
      id: "chatcmpl-muse-output-cap",
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: body.model,
      choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }],
    })}`,
    "",
    `data: ${JSON.stringify({
      id: "chatcmpl-muse-output-cap",
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: body.model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    })}`,
    "",
    "data: [DONE]",
    "",
  ].join("\n");
}

function outputLimit(body) {
  return body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens;
}

test(
  "Codex-shaped Responses traffic reaches the OpenRouter boundary within the Muse cap",
  { timeout: 120_000 },
  async () => {
    if (!existsSync(litellm)) {
      test.skip("LiteLLM virtual environment is not installed");
      return;
    }
    const scratch = mkdtempSync(path.join(os.tmpdir(), "muse-output-cap-litellm-"));
    const stateDir = path.join(scratch, "state");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const providerBodies = [];
    const provider = http.createServer(async (request, response) => {
      if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
        response.writeHead(404).end();
        return;
      }
      const body = await bodyJson(request);
      providerBodies.push(body);
      if (body.stream === true) {
        const payload = Buffer.from(chatCompletionStream(body), "utf8");
        response.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Content-Length": String(payload.length),
        });
        response.end(payload);
        return;
      }
      const payload = Buffer.from(JSON.stringify(chatCompletion(body)), "utf8");
      response.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Length": String(payload.length),
      });
      response.end(payload);
    });
    await new Promise((resolve, reject) => {
      provider.once("error", reject);
      provider.listen(0, "127.0.0.1", resolve);
    });
    const providerPort = provider.address().port;
    const apiPort = await openPort();
    const gatewayPort = await openPort();
    const routerPort = await openPort();
    const commonEnv = {
      MODEL_ROUTER_STATE_DIR: stateDir,
      CODEX_ROUTER_STATE_DIR: stateDir,
      CODEX_ROUTER_INTERNAL_KEY: INTERNAL_KEY,
      CODEX_ROUTER_SHOW_ALL_MODELS: "1",
      CODEX_ROUTER_QUIET: "1",
    };
    let api;
    let gateway;
    let router;
    try {
      const config = spawnSync(process.execPath, [path.join(root, "src", "litellm-config.mjs")], {
        cwd: root,
        env: {
          ...process.env,
          ...commonEnv,
          MODEL_ROUTER_USER_MODELS: path.join(scratch, "no-user-models.json"),
        },
        encoding: "utf8",
      });
      assert.equal(config.status, 0, config.stderr);

      api = run("api-forwarder.mjs", {
        ...commonEnv,
        CODEX_ROUTER_API_PORT: String(apiPort),
        OPENROUTER_API_BASE_URL: `http://127.0.0.1:${providerPort}/v1`,
        OPENROUTER_API_KEY: "test-openrouter-key",
      });
      await waitFor(`http://127.0.0.1:${apiPort}/health`, api, {
        headers: { Authorization: `Bearer ${INTERNAL_KEY}` },
      });

      gateway = spawn(litellm, [
        "--config",
        path.join(stateDir, "litellm.yaml"),
        "--host",
        "127.0.0.1",
        "--port",
        String(gatewayPort),
      ], {
        cwd: root,
        env: {
          ...process.env,
          ...commonEnv,
          CODEX_ROUTER_API_FORWARD_BASE_URL: `http://127.0.0.1:${apiPort}/v1`,
          LITELLM_LOG: "ERROR",
        },
        stdio: ["ignore", "ignore", "pipe"],
      });
      gateway.stderr.setEncoding("utf8");
      let gatewayErrors = "";
      gateway.stderr.on("data", (chunk) => {
        gatewayErrors += chunk;
      });
      gateway.testErrors = () => gatewayErrors;
      await waitFor(`http://127.0.0.1:${gatewayPort}/health/liveliness`, gateway, {
        headers: { Authorization: `Bearer ${INTERNAL_KEY}` },
      });

      router = run("router.mjs", {
        ...commonEnv,
        CODEX_ROUTER_PORT: String(routerPort),
        CODEX_ROUTER_CALLER_KEY: CALLER_KEY,
        CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gatewayPort}/v1`,
        CODEX_ROUTER_GATEWAY_HEALTH_URL: `http://127.0.0.1:${gatewayPort}/health/liveliness`,
        CODEX_ROUTER_OAUTH_HEALTH_URL: `http://127.0.0.1:${gatewayPort}/health/liveliness`,
        CODEX_ROUTER_API_HEALTH_URL: `http://127.0.0.1:${gatewayPort}/health/liveliness`,
        CODEX_ROUTER_GROK_OAUTH_HEALTH_URL: `http://127.0.0.1:${gatewayPort}/health/liveliness`,
      });
      await waitFor(`${callerBaseUrl(routerPort, CALLER_KEY)}/models`, router);

      const throughRouter = async (model, limit) => {
        const response = await fetch(`${callerBaseUrl(routerPort, CALLER_KEY)}/responses`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model,
            stream: true,
            input: "Reply briefly.",
            ...(limit === undefined ? {} : { max_output_tokens: limit }),
          }),
        });
        assert.equal(response.status, 200, await response.text());
      };
      await throughRouter(MUSE, undefined);
      assert.equal(outputLimit(providerBodies.at(-1)), 32_768);
      await throughRouter(MUSE, 65_536);
      assert.equal(outputLimit(providerBodies.at(-1)), 32_768);
      await throughRouter(MUSE, 12_000);
      assert.equal(outputLimit(providerBodies.at(-1)), 12_000);
      await throughRouter(SIBLING, 65_536);
      assert.equal(outputLimit(providerBodies.at(-1)), 65_536);

      // Bypass the outer router once so the LiteLLM pre-call callback, not the
      // earlier rewrite, is what protects the reservation.
      const direct = await fetch(`http://127.0.0.1:${gatewayPort}/v1/responses`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "openrouter-muse-spark-1-3-contributor",
          stream: true,
          input: "Reply briefly.",
        }),
      });
      assert.equal(direct.status, 200, await direct.text());
      assert.equal(outputLimit(providerBodies.at(-1)), 32_768);
    } finally {
      await stopChild(router);
      await stopChild(gateway);
      await stopChild(api);
      await new Promise((resolve) => provider.close(resolve));
      rmSync(scratch, { recursive: true, force: true });
    }
  },
);
