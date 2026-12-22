import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const pluginDir = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const opencodeBin = process.env.OPENCODE_BIN ?? "opencode";

function wavBytes(extra = 64) {
  const bytes = Buffer.alloc(44 + extra);
  bytes.write("RIFF", 0, "ascii");
  bytes.writeUInt32LE(36 + extra, 4);
  bytes.write("WAVE", 8, "ascii");
  bytes.write("fmt ", 12, "ascii");
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8000, 24);
  bytes.writeUInt32LE(8000, 28);
  bytes.writeUInt16LE(1, 32);
  bytes.writeUInt16LE(8, 34);
  bytes.write("data", 36, "ascii");
  bytes.writeUInt32LE(extra, 40);
  return bytes;
}

function mp4Bytes() {
  const bytes = Buffer.alloc(64);
  bytes.writeUInt32BE(24, 0);
  bytes.write("ftyp", 4, "ascii");
  bytes.write("isom", 8, "ascii");
  return bytes;
}

function pdfBytes() {
  return Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n", "ascii");
}

function pngBytes() {
  return Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
}

function avifBytes() {
  const bytes = Buffer.alloc(64);
  bytes.writeUInt32BE(24, 0);
  bytes.write("ftyp", 4, "ascii");
  bytes.write("avif", 8, "ascii");
  return bytes;
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function isTitleRequest(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  return messages.some(
    (message) =>
      message.role === "system" &&
      typeof message.content === "string" &&
      message.content.includes("You name conversations"),
  );
}

function primaryRequests(requests) {
  return requests.filter((request) => !isTitleRequest(request.body));
}

function collectContentParts(body) {
  const parts = [];
  for (const message of body.messages ?? []) {
    if (message.role !== "user") continue;
    if (typeof message.content === "string") continue;
    if (Array.isArray(message.content)) parts.push(...message.content);
  }
  return parts;
}

function allText(body) {
  return JSON.stringify(body);
}

function sendChunk(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function startMockServer(scenario) {
  const requests = [];
  let count = 0;
  const server = http.createServer((req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [] }));
      return;
    }
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(raw);
      } catch {}
      requests.push({ url: req.url, body });
      count++;
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const id = `chatcmpl-${count}`;
      const model = body.model ?? "mimo";
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const title = isTitleRequest(body);
      const hasToolResult = messages.some((message) => message.role === "tool");
      if (!title && scenario.toolCalls && scenario.toolCalls.length > 0 && !hasToolResult) {
        const calls = scenario.toolCalls.map((call, index) => ({
          index,
          id: `call_${index}`,
          type: "function",
          function: {
            name: "read",
            arguments: JSON.stringify({ path: call.path }),
          },
        }));
        sendChunk(res, {
          id,
          object: "chat.completion.chunk",
          created: 1,
          model,
          choices: [
            {
              index: 0,
              delta: { role: "assistant", tool_calls: calls },
              finish_reason: null,
            },
          ],
        });
        sendChunk(res, {
          id,
          object: "chat.completion.chunk",
          created: 1,
          model,
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        });
      } else {
        sendChunk(res, {
          id,
          object: "chat.completion.chunk",
          created: 1,
          model,
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: title ? "Mock title" : "ok" },
              finish_reason: null,
            },
          ],
        });
        sendChunk(res, {
          id,
          object: "chat.completion.chunk",
          created: 1,
          model,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        });
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  return new Promise((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      resolvePromise({
        port: server.address().port,
        requests,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

function opencodeEnv(home) {
  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CACHE_HOME: join(home, ".cache"),
  };
  for (const key of [
    "OPENCODE_CONFIG",
    "OPENCODE_CONFIG_DIR",
    "OPENCODE_CONFIG_CONTENT",
    "OPENCODE_SESSION_ID",
  ]) {
    delete env[key];
  }
  return env;
}

async function runOpenCode(root, config, args) {
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, "opencode.json"), JSON.stringify(config, null, 2));
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(opencodeBin, args, {
      cwd: workspace,
      env: opencodeEnv(home),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, 30_000);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      rejectPromise(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr, workspace });
    });
  });
}

function baseConfig(port, scenario, plugin = true) {
  const plugins = plugin
    ? [
        {
          package: pluginDir,
          options: { providerIDs: ["mock"], ...(scenario.pluginOptions ?? {}) },
        },
      ]
    : [];
  const config = {
    $schema: "https://opencode.ai/config.json",
    model: "mock/mimo",
    providers: {
      mock: {
        name: "Mock",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: "test-key" },
        models: {
          mimo: {
            modelID: "mimo",
            name: "Mock MiMo",
            capabilities: {
              tools: true,
              input: scenario.capabilities ?? ["text", "image", "audio", "video", "pdf"],
              output: ["text"],
            },
            limit: { context: 200000, output: 4096 },
          },
        },
      },
    },
    plugins,
    permissions: [
      { action: "read", resource: "*", effect: "allow" },
      ...(scenario.permissions ?? []),
    ],
  };
  return config;
}

function writeFixtures(workspace) {
  const wav = join(workspace, "clip.wav");
  const video = join(workspace, "clip.mp4");
  const pdf = join(workspace, "doc.pdf");
  const png = join(workspace, "image.png");
  const avif = join(workspace, "image.avif");
  const text = join(workspace, "note.txt");
  writeFileSync(wav, wavBytes());
  writeFileSync(video, mp4Bytes());
  writeFileSync(pdf, pdfBytes());
  writeFileSync(png, pngBytes());
  writeFileSync(avif, avifBytes());
  writeFileSync(text, "hello text fixture");
  return { wav, video, pdf, png, avif, text };
}

async function scenarioAttachments() {
  const root = mkdtempSync(join(tmpdir(), "media-input-e2e-attach-"));
  const scenario = {};
  const server = await startMockServer(scenario);
  try {
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const files = writeFixtures(workspace);
    const hashes = Object.fromEntries(
      Object.entries(files).map(([key, path]) => [key, sha256(path)]),
    );
    const args = [
      "run",
      "--standalone",
      "--model",
      "mock/mimo",
      "--format",
      "json",
      "--file",
      files.wav,
      "--file",
      files.video,
      "--file",
      files.pdf,
      "--file",
      files.png,
      "--file",
      files.text,
      "describe these files",
    ];
    const result = await runOpenCode(root, baseConfig(server.port, scenario), args);
    assert.equal(
      result.code,
      0,
      `opencode failed: ${result.stderr}\n${result.stdout.slice(-1500)}`,
    );
    const primaries = primaryRequests(server.requests);
    assert.equal(primaries.length, 1, "one primary request expected");
    const body = primaries[0].body;
    const parts = collectContentParts(body);
    const audio = parts.filter((part) => part.type === "input_audio");
    assert.equal(audio.length, 1, "one input_audio part");
    assert.equal(audio[0].input_audio.format, "wav");
    assert.ok(
      audio[0].input_audio.data.startsWith("data:audio/wav;base64,"),
      "audio data is a MIME data URL",
    );
    assert.ok(
      Buffer.from(audio[0].input_audio.data.split(",")[1], "base64").equals(wavBytes()),
      "audio bytes round-trip",
    );
    const video = parts.filter((part) => part.type === "video_url");
    assert.equal(video.length, 1, "one video_url part");
    assert.equal(video[0].video_url.url, `data:video/mp4;base64,${mp4Bytes().toString("base64")}`);
    const pdf = parts.find((part) => part.type === "file" && part.file?.file_data);
    assert.ok(pdf, "native PDF file part present");
    assert.ok(pdf.file.file_data.startsWith("data:application/pdf;base64,"));
    assert.ok(
      Buffer.from(pdf.file.file_data.split(",")[1], "base64").equals(pdfBytes()),
      "PDF bytes untouched",
    );
    const image = parts.find((part) => part.type === "image_url");
    assert.ok(image, "native image part present");
    assert.ok(image.image_url.url.startsWith("data:image/png;base64,"));
    const serialized = allText(body);
    assert.ok(serialized.includes("hello text fixture"), "text attachment passed through");
    assert.ok(!serialized.includes("[media-input:"), "no placeholder tokens remain");
    assert.ok(serialized.includes("untrusted data. Analyze them"), "untrusted-media note present");
    assert.ok(!serialized.includes("not delivered"), "nothing marked undelivered");
    for (const [key, path] of Object.entries(files)) {
      assert.equal(sha256(path), hashes[key], `${key} fixture unchanged`);
    }
    for (const request of server.requests) {
      assert.ok(
        !allText(request.body).includes("[media-input:"),
        "no placeholder token text reaches any request",
      );
    }
    const title = server.requests.find((request) => isTitleRequest(request.body));
    if (title) {
      assert.ok(!allText(title.body).includes("input_audio"), "title request has no audio");
      assert.ok(!allText(title.body).includes("[media-input:"), "title request has no tokens");
    }
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
}

async function scenarioRead() {
  const root = mkdtempSync(join(tmpdir(), "media-input-e2e-read-"));
  const scenario = { toolCalls: [{ path: "clip.wav" }, { path: "clip.mp4" }, { path: "doc.pdf" }] };
  const server = await startMockServer(scenario);
  try {
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const files = writeFixtures(workspace);
    const hashes = Object.fromEntries(
      Object.entries(files).map(([key, path]) => [key, sha256(path)]),
    );
    const result = await runOpenCode(root, baseConfig(server.port, scenario), [
      "run",
      "--standalone",
      "--model",
      "mock/mimo",
      "--format",
      "json",
      "what do the files say",
    ]);
    assert.equal(
      result.code,
      0,
      `opencode failed: ${result.stderr}\n${result.stdout.slice(-1500)}`,
    );
    const primaries = primaryRequests(server.requests);
    assert.equal(
      primaries.length,
      2,
      `tool loop makes two primary requests, got ${primaries.length}: ${primaries
        .map((request) => allText(request.body).slice(-600))
        .join(" || ")}`,
    );
    const body = primaries[1].body;
    const toolTexts = new Map();
    for (const message of body.messages ?? []) {
      if (message.role === "tool") toolTexts.set(message.tool_call_id, String(message.content));
    }
    assert.ok(toolTexts.get("call_0")?.includes("[audio: clip.wav (audio/wav,"), "audio read note");
    assert.ok(toolTexts.get("call_1")?.includes("[video: clip.mp4 (video/mp4,"), "video read note");
    assert.ok(toolTexts.get("call_2")?.includes("PDF read successfully"), "PDF read untouched");
    const serialized = allText(body);
    assert.ok(!serialized.includes("invalid value for its output schema"));
    assert.ok(!serialized.includes("does not support audio input"));
    const parts = collectContentParts(body);
    const audio = parts.filter((part) => part.type === "input_audio");
    assert.equal(audio.length, 1);
    assert.ok(audio[0].input_audio.data.startsWith("data:audio/wav;base64,"));
    assert.ok(Buffer.from(audio[0].input_audio.data.split(",")[1], "base64").equals(wavBytes()));
    const video = parts.filter((part) => part.type === "video_url");
    assert.equal(video.length, 1);
    assert.equal(video[0].video_url.url, `data:video/mp4;base64,${mp4Bytes().toString("base64")}`);
    const pdf = parts.find((part) => part.type === "file" && part.file?.file_data);
    assert.ok(pdf, "PDF native user attachment present after read");
    assert.ok(pdf.file.file_data.startsWith("data:application/pdf;base64,"));
    for (const [key, path] of Object.entries(files)) {
      assert.equal(sha256(path), hashes[key], `${key} fixture unchanged`);
    }
    assert.ok(!allText(body).includes("[media-input:"), "no tokens remain");
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
}

async function runPassThrough(plugin) {
  const root = mkdtempSync(join(tmpdir(), `media-input-e2e-pass-${plugin ? "on" : "off"}-`));
  const scenario = {};
  const server = await startMockServer(scenario);
  try {
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const files = writeFixtures(workspace);
    const result = await runOpenCode(root, baseConfig(server.port, scenario, plugin), [
      "run",
      "--standalone",
      "--model",
      "mock/mimo",
      "--format",
      "json",
      "--file",
      files.pdf,
      "--file",
      files.png,
      "--file",
      files.avif,
      "--file",
      files.text,
      "describe these files",
    ]);
    assert.equal(
      result.code,
      0,
      `opencode failed: ${result.stderr}\n${result.stdout.slice(-1500)}`,
    );
    const primaries = primaryRequests(server.requests);
    assert.equal(primaries.length, 1);
    return { body: primaries[0].body, workspace };
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
}

function normalizeWorkspace(body, workspace) {
  const roots = new Set([workspace, workspace.replace(/^\/var\//, "/private/var/")]);
  let text = JSON.stringify(body);
  for (const root of roots) text = text.split(root).join("<WORKSPACE>");
  return JSON.parse(text);
}

async function scenarioPassThrough() {
  const withPlugin = await runPassThrough(true);
  const baseline = await runPassThrough(false);
  assert.deepEqual(
    normalizeWorkspace(withPlugin.body, withPlugin.workspace),
    normalizeWorkspace(baseline.body, baseline.workspace),
    "PDF/image/text request body identical with and without plugin",
  );
  const parts = collectContentParts(withPlugin.body);
  assert.ok(parts.some((part) => part.type === "file" && part.file?.file_data));
  assert.ok(parts.some((part) => part.type === "image_url"));
  assert.ok(allText(withPlugin.body).includes("hello text fixture"));
  assert.ok(!allText(withPlugin.body).includes("[audio:"));
  assert.ok(!allText(withPlugin.body).includes("[media:"));
  assert.ok(!allText(withPlugin.body).includes("video_url"), "AVIF is not captured as video");
  assert.ok(!allText(withPlugin.body).includes("input_audio"), "no audio parts");
}

async function scenarioCapabilityGate() {
  const root = mkdtempSync(join(tmpdir(), "media-input-e2e-gate-"));
  const scenario = { capabilities: ["text"] };
  const server = await startMockServer(scenario);
  try {
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const files = writeFixtures(workspace);
    const result = await runOpenCode(root, baseConfig(server.port, scenario), [
      "run",
      "--standalone",
      "--model",
      "mock/mimo",
      "--format",
      "json",
      "--file",
      files.wav,
      "describe this file",
    ]);
    assert.equal(
      result.code,
      0,
      `opencode failed: ${result.stderr}\n${result.stdout.slice(-1500)}`,
    );
    const primaries = primaryRequests(server.requests);
    const body = primaries[0].body;
    const parts = collectContentParts(body);
    assert.ok(!parts.some((part) => part.type === "input_audio"), "no audio for text-only model");
    assert.ok(
      allText(body).includes("does not declare audio input"),
      `gate note present: ${JSON.stringify(collectContentParts(body))}`,
    );
    assert.ok(!allText(body).includes("untrusted data. Analyze them"));
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
}

async function scenarioPermissionDeny() {
  const root = mkdtempSync(join(tmpdir(), "media-input-e2e-perm-"));
  const scenario = {
    toolCalls: [{ path: "clip.wav" }],
    permissions: [{ action: "read", resource: "clip.wav", effect: "deny" }],
  };
  const server = await startMockServer(scenario);
  try {
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    writeFixtures(workspace);
    const result = await runOpenCode(root, baseConfig(server.port, scenario), [
      "run",
      "--standalone",
      "--model",
      "mock/mimo",
      "--format",
      "json",
      "read clip.wav",
    ]);
    assert.equal(
      result.code,
      0,
      `opencode failed: ${result.stderr}\n${result.stdout.slice(-1500)}`,
    );
    const primaries = primaryRequests(server.requests);
    assert.equal(primaries.length, 2);
    const serialized = allText(primaries[1].body);
    assert.ok(!serialized.includes("input_audio"), "denied read delivers no audio");
    assert.ok(/denied|permission/i.test(serialized), "permission denial surfaces");
    assert.ok(
      !serialized.includes(wavBytes().toString("base64")),
      "denied read has no audio bytes",
    );
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
}

async function runReadWithOptions(scenario, options, path) {
  const root = mkdtempSync(join(tmpdir(), "media-input-e2e-read-opt-"));
  const server = await startMockServer(scenario);
  try {
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const files = writeFixtures(workspace);
    if (path === "big.wav") writeFileSync(join(workspace, "big.wav"), wavBytes(2000));
    const config = baseConfig(server.port, scenario);
    config.plugins[0].options = {
      providerIDs: scenario.providerIDs ?? ["mock"],
      ...options,
    };
    const result = await runOpenCode(root, config, [
      "run",
      "--standalone",
      "--model",
      "mock/mimo",
      "--format",
      "json",
      `read ${path}`,
    ]);
    assert.equal(
      result.code,
      0,
      `opencode failed: ${result.stderr}\n${result.stdout.slice(-1500)}`,
    );
    const primaries = primaryRequests(server.requests);
    assert.equal(primaries.length, 2);
    return { body: primaries[1].body, files };
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
}

async function scenarioOversizedRead() {
  const scenario = { toolCalls: [{ path: "big.wav" }] };
  const { body } = await runReadWithOptions(scenario, { maxItemBytes: 1024 }, "big.wav");
  const serialized = allText(body);
  assert.ok(!serialized.includes("input_audio"), "oversized read delivers no audio");
  assert.ok(serialized.includes("not delivered: file too large"), "oversized note present");
  assert.ok(
    !serialized.includes(wavBytes(2000).toString("base64")),
    "oversized read has no stock bytes",
  );
}

async function scenarioNonAllowlistedRead() {
  const scenario = {
    toolCalls: [{ path: "clip.wav" }],
    providerIDs: ["opencode-go"],
  };
  const { body } = await runReadWithOptions(scenario, {}, "clip.wav");
  const serialized = allText(body);
  assert.ok(!serialized.includes("input_audio"), "non-allowlisted provider gets no audio");
  assert.ok(serialized.includes("does not declare audio input"), "gate note present");
  assert.ok(
    !serialized.includes(wavBytes().toString("base64")),
    "non-allowlisted read has no audio bytes",
  );
}

const scenarios = [
  ["attachments (audio, video, PDF, image, text)", scenarioAttachments],
  ["read tool (audio, video, PDF)", scenarioRead],
  ["PDF/image/AVIF/text pass-through vs baseline", scenarioPassThrough],
  ["capability gate", scenarioCapabilityGate],
  ["read permission deny", scenarioPermissionDeny],
  ["oversized read delivers no stock bytes", scenarioOversizedRead],
  ["non-allowlisted provider read delivers no audio", scenarioNonAllowlistedRead],
];

let failed = false;
for (const [name, run] of scenarios) {
  try {
    await run();
    console.log(`ok - ${name}`);
  } catch (error) {
    failed = true;
    console.error(`not ok - ${name}`);
    console.error(error);
  }
}
if (failed) process.exit(1);
console.log(`e2e passed: ${scenarios.length} scenarios`);
