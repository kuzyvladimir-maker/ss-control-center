"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { generateKeyPairSync } = require("node:crypto");
const { chmod, mkdir, mkdtemp, readFile, rm, stat, unlink, writeFile } = require("node:fs/promises");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const SERVER = path.join(__dirname, "server.js");
const OPS_CS_DIR = path.resolve(__dirname, "..", "customer-service");

async function unusedPort() {
  const probe = net.createServer();
  await new Promise((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", resolve);
  });
  const address = probe.address();
  const port = address && typeof address === "object" ? address.port : null;
  await new Promise((resolve, reject) => probe.close((err) => (err ? reject(err) : resolve())));
  if (!Number.isSafeInteger(port)) throw new Error("failed to allocate test port");
  return port;
}

function spawnWorker(env) {
  const child = spawn(process.execPath, [SERVER], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (c) => { stdout += c; });
  child.stderr.on("data", (c) => { stderr += c; });
  return { child, stdout: () => stdout, stderr: () => stderr };
}

async function stopWorker(worker) {
  if (worker.child.exitCode !== null || worker.child.signalCode !== null) return;
  worker.child.kill("SIGTERM");
  await new Promise((resolve) => worker.child.once("exit", resolve));
}

async function waitReady(port, token, worker) {
  const deadline = Date.now() + 7_500;
  while (Date.now() < deadline) {
    if (worker.child.exitCode !== null) {
      throw new Error(`worker exited ${worker.child.exitCode}: ${worker.stderr()}`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, {
        headers: { authorization: `Bearer ${token}` },
      });
      if (res.ok) return;
    } catch {
      /* wait */
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`worker health timeout: ${worker.stderr()}`);
}

test("POST /customer-hub-send-wake requires Bearer auth, rejects any parameters, and writes fixed marker without waiting on CLI queues", {
  timeout: 20_000,
}, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-worker-wake-test-"));
  t.after(async () => rm(root, { recursive: true, force: true }));

  const codexHome = path.join(root, "codex-home");
  await mkdir(codexHome, { mode: 0o700 });
  const markerPath = path.join(root, "sscc-customer-hub-send.pending");

  const fakeCli = path.join(root, "fake-cli.js");
  await writeFile(fakeCli, [
    "#!/usr/bin/env node",
    "\"use strict\";",
    "if (process.argv.includes(\"--version\")) {",
    "  process.stdout.write(\"fake-cli 1.0.0\\n\");",
    "} else {",
    "  setTimeout(() => {",
    "    process.stdout.write(JSON.stringify({ result: \"slow\" }));",
    "  }, 1500);",
    "}",
    "",
  ].join("\n"), { mode: 0o700 });
  await chmod(fakeCli, 0o700);

  const { privateKey } = generateKeyPairSync("ed25519");
  const token = "wake-integration-token";
  const port = await unusedPort();
  const env = {
    ...process.env,
    NODE_ENV: "test",
    SSCC_TEST_WAKE_MARKER_PATH: markerPath,
    HOST: "127.0.0.1",
    PORT: String(port),
    CODEX_HOME: codexHome,
    CODEX_BIN: fakeCli,
    CLAUDE_BIN: fakeCli,
    CODEX_IMAGE_WORKER_TOKEN: token,
    VISION_ATTESTATION_PRIVATE_KEY_PKCS8_B64: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
    VISION_ATTESTATION_KEY_ID: "wake-test-key",
  };
  delete env.VISION_CALL_LEDGER_EXPECTED_ID;
  delete env.VISION_CALL_LEDGER_EXPECTED_EPOCH;

  const worker = spawnWorker(env);
  t.after(async () => stopWorker(worker));
  await waitReady(port, token, worker);

  const baseUrl = `http://127.0.0.1:${port}/customer-hub-send-wake`;

  // 1. Unauthenticated / wrong bearer -> 401, no marker
  for (const authHeader of [undefined, "Bearer wrong-token", token]) {
    const res = await fetch(baseUrl, {
      method: "POST",
      headers: authHeader ? { authorization: authHeader } : {},
      body: "{}",
    });
    assert.equal(res.status, 401);
    await assert.rejects(() => stat(markerPath));
  }

  // 2. Non-POST method -> 405, no marker
  const getRes = await fetch(baseUrl, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(getRes.status, 405);
  await assert.rejects(() => stat(markerPath));

  // 3. Reject task IDs, commands, arguments, arrays, bad JSON, query params, oversized payload
  for (const badBody of [
    JSON.stringify({ taskId: "t-1" }),
    JSON.stringify({ cmd: "id" }),
    JSON.stringify({ args: ["--force"] }),
    JSON.stringify(["x"]),
    "\"string\"",
    "{not-json",
  ]) {
    const res = await fetch(baseUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: badBody,
    });
    assert.equal(res.status, 400, `expected 400 for body=${badBody}`);
    await assert.rejects(() => stat(markerPath));
  }

  const queryRes = await fetch(`${baseUrl}?taskId=t1`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(queryRes.status, 400);
  await assert.rejects(() => stat(markerPath));

  const largeRes = await fetch(baseUrl, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: " ".repeat(300) + "{}",
  });
  assert.equal(largeRes.status, 413);
  await assert.rejects(() => stat(markerPath));

  // 4. Start a slow /complete job, then verify wake responds immediately and writes the marker
  const slowComplete = fetch(`http://127.0.0.1:${port}/complete`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ prompt: "hold queue" }),
  });

  const startedAt = Date.now();
  const okRes = await fetch(baseUrl, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: "{}",
  });
  const elapsedMs = Date.now() - startedAt;
  assert.equal(okRes.status, 200);
  assert.deepEqual(await okRes.json(), { ok: true, woken: true });
  assert.ok(elapsedMs < 800, `wake should bypass slow CLI queues (took ${elapsedMs}ms)`);
  const firstStat = await stat(markerPath);
  assert.ok(firstStat.isFile());

  // Simulate ExecStartPre clearing marker while send is busy, then second wake arriving during send:
  await unlink(markerPath);
  const duringBusyRes = await fetch(baseUrl, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: "",
  });
  assert.equal(duringBusyRes.status, 200);
  assert.ok((await stat(markerPath)).isFile(), "wake arriving during busy send recreates surviving marker");

  await slowComplete;
});

test("systemd path, service ExecStartPre, and 24/7 1-minute backup timer match marker contract", async () => {
  const [pathUnit, serviceUnit, timerUnit, serverSource] = await Promise.all([
    readFile(path.join(OPS_CS_DIR, "cs-reply-sender.path"), "utf8"),
    readFile(path.join(OPS_CS_DIR, "cs-reply-sender.service"), "utf8"),
    readFile(path.join(OPS_CS_DIR, "cs-reply-sender.timer"), "utf8"),
    readFile(SERVER, "utf8"),
  ]);

  assert.match(serverSource, /const CUSTOMER_HUB_SEND_WAKE_MARKER = "\/run\/sscc-customer-hub-send\.pending";/);
  assert.match(pathUnit, /^PathExists=\/run\/sscc-customer-hub-send\.pending$/m);
  assert.match(pathUnit, /^Unit=cs-reply-sender\.service$/m);
  assert.match(pathUnit, /^TriggerLimitIntervalSec=0$/m);
  assert.match(pathUnit, /^WantedBy=paths\.target$/m);

  assert.match(serviceUnit, /^StartLimitIntervalSec=0$/m);
  assert.match(serviceUnit, /^ExecStartPre=-\/bin\/rm -f \/run\/sscc-customer-hub-send\.pending$/m);
  assert.ok(
    serviceUnit.indexOf("ExecStartPre=-/bin/rm -f /run/sscc-customer-hub-send.pending")
      < serviceUnit.indexOf("ExecStart=/usr/bin/python3 /root/.openclaw/workspace/scripts/cs_reply_uia_runner.py"),
    "marker must be cleared in ExecStartPre before ExecStart so wakes during a busy send survive",
  );

  assert.match(timerUnit, /^OnCalendar=\*-\*-\* \*:\*:00$/m);
  assert.match(timerUnit, /^Unit=cs-reply-sender\.service$/m);
});
