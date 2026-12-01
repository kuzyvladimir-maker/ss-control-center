#!/usr/bin/env node
"use strict";
/*
 * codex-image-worker
 * -----------------------------------------------------------------------------
 * Tiny HTTP service that turns a text prompt into a PNG using the Codex CLI's
 * built-in `image_gen` tool (the FREE ChatGPT-subscription path), NOT the paid
 * OpenAI Images API.
 *
 * Why this exists: SS Command Center runs on Vercel serverless, where the
 * stateful Codex CLI (needs ~/.codex/auth.json + a writable generated_images
 * dir) cannot run. This worker lives on the always-on OpenClaw box, which is
 * already `codex login`-ed with a ChatGPT subscription. The Vercel app calls
 * this worker instead of openai.images.generate().
 *
 * Hard rule (cost): never let the paid path run. We explicitly strip
 * OPENAI_API_KEY / CODEX_API_KEY from the child env so the imagegen skill can
 * only use the built-in (subscription) tool, never scripts/image_gen.py.
 *
 * Contract:
 *   POST /generate   Authorization: Bearer <token>
 *     body: { "prompt": "<scene description>", "size": "1024x1024" }
 *     200 -> image/png bytes
 *     4xx/5xx -> { error, ... } JSON
 *   GET /health -> { ok: true }
 *
 * Requests are serialized (one codex run at a time): codex writes into a shared
 * generated_images dir, so serializing keeps "which PNG did this run produce"
 * unambiguous and is gentle on subscription rate limits. Image gen is operator
 * driven (low volume), so a queue is fine.
 */
const crypto = require("crypto");
const http = require("http");
const { execFileSync, spawn } = require("child_process");
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const os = require("os");
const { buildPrompt, REQUIRED_IMAGE_MODEL } = require("./prompt");
const { hasSupportedImageSignature } = require("./image-preflight");
const {
  buildClaudeSubscriptionEnv,
  buildCodexVisionArgs,
  canonicalJson,
  computeWorkerBuild,
  configuredVisionReservationLedgerIdentity,
  createVisionContracts,
  createVisionReceiptSigner,
  initializeVisionReservationLedger,
  parseVisionRequestAttestation,
  parseVisionTimeoutMs,
  reserveVisionCallKey,
  sha256: visionSha256,
  validateOptionalHealthAuthorization,
  VisionCallKeyAlreadyReservedError,
  visionMetadata: buildVisionMetadata,
} = require("./vision-contract");

const PORT = parseInt(process.env.PORT || "8791", 10);
const HOST = process.env.HOST || "127.0.0.1";
const TOKEN = process.env.CODEX_IMAGE_WORKER_TOKEN || "";
const CODEX_BIN = process.env.CODEX_BIN || "codex";
const CLAUDE_BIN = process.env.CLAUDE_BIN || "claude";
const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
const GEN_DIR = path.join(CODEX_HOME, "generated_images");
const VISION_CALL_STATE_DIR = path.join(CODEX_HOME, "vision-call-reservations");
// Codex image_gen with reference images routinely runs ~4 min. Kill only at
// 285s — just under the nginx /codex-image/ proxy_read_timeout (300s) and the
// caller's fetch timeout (290s). The old 240s SIGKILLed generations right at the
// finish line (a 241s run died). Override via RUN_TIMEOUT_MS in the box .env.
const RUN_TIMEOUT_MS = parseInt(process.env.RUN_TIMEOUT_MS || "285000", 10);
const VISION_TIMEOUT_MS = parseVisionTimeoutMs(process.env.VISION_TIMEOUT_MS);
function cliVersion(binary, label) {
  try {
    return execFileSync(binary, ["--version"], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    throw new Error(`${label} version attestation failed: ${error && error.message ? error.message : error}`);
  }
}

const VISION_CONTRACTS = createVisionContracts({
  codexCliVersion: cliVersion(CODEX_BIN, "Codex CLI"),
  claudeCliVersion: cliVersion(CLAUDE_BIN, "Claude CLI"),
});
const VISION_RECEIPT_SIGNER = createVisionReceiptSigner(
  process.env.VISION_ATTESTATION_PRIVATE_KEY_PKCS8_B64,
  process.env.VISION_ATTESTATION_KEY_ID,
);
const WORKER_SOURCE_BYTES = [
  fs.readFileSync(__filename),
  fs.readFileSync(require.resolve("./prompt")),
  fs.readFileSync(require.resolve("./image-preflight")),
  fs.readFileSync(require.resolve("./vision-contract")),
];
let VISION_RESERVATION_LEDGER = null;
let WORKER_BUILD = null;

if (!TOKEN) {
  console.error("FATAL: CODEX_IMAGE_WORKER_TOKEN is not set");
  process.exit(1);
}

// --- serial queue: run at most one codex exec at a time -----------------------
let chain = Promise.resolve();
function enqueue(fn) {
  const run = chain.then(fn, fn);
  chain = run.then(() => {}, () => {});
  return run;
}

// --- SECOND lane: Claude CLI vision (its own serial queue) ---------------------
// The Claude Max-subscription worker runs on a SEPARATE chain so it executes
// CONCURRENTLY with the Codex lane — two subscriptions = two parallel vision
// workers (~2x throughput on a big backlog sweep). Both are $0/call.
let claudeChain = Promise.resolve();
function enqueueClaude(fn) {
  const run = claudeChain.then(fn, fn);
  claudeChain = run.then(() => {}, () => {});
  return run;
}

// --- list every generated PNG with its mtime ----------------------------------
function listPngs() {
  const out = [];
  let sessions;
  try {
    sessions = fs.readdirSync(GEN_DIR);
  } catch {
    return out;
  }
  for (const s of sessions) {
    const dir = path.join(GEN_DIR, s);
    let files;
    try {
      files = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.toLowerCase().endsWith(".png")) continue;
      const p = path.join(dir, f);
      try {
        out.push({ p, dir, mtime: fs.statSync(p).mtimeMs });
      } catch {
        /* file vanished between readdir and stat */
      }
    }
  }
  return out;
}

// --- write reference images for a run; returns the file paths -----------------
// Vercel sends `reference_images` (base64 PNGs — product photos + the approved
// frozen-hero anchors) and/or `reference_urls`. We drop them into the run's
// working dir so the codex agent can hand them to image_gen as visual references
// (style/layout + accurate third-party packaging). Best-effort: a bad entry is
// skipped, never fatal.
async function writeRefs(refs, urls, runDir, options = {}) {
  const files = [];
  const failures = [];
  let i = 0;
  const base64Refs = Array.isArray(refs) ? refs : [];
  const urlRefs = Array.isArray(urls) ? urls : [];
  for (let index = 0; index < base64Refs.length; index++) {
    const b64 = base64Refs[index];
    try {
      const clean = String(b64).replace(/^data:image\/\w+;base64,/, "");
      const buf = Buffer.from(clean, "base64");
      if (buf.length === 0) throw new Error("decoded image is empty");
      if (!hasSupportedImageSignature(buf)) throw new Error("decoded bytes are not a supported raster image");
      const p = path.join(runDir, `ref-${++i}.png`);
      await fsp.writeFile(p, buf);
      files.push(p);
    } catch (error) {
      failures.push(`reference_images[${index}]: ${error && error.message ? error.message : "invalid image"}`);
    }
  }
  for (let index = 0; index < urlRefs.length; index++) {
    const u = urlRefs[index];
    try {
      const res = await fetch(String(u));
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length === 0) throw new Error("downloaded image is empty");
      if (!hasSupportedImageSignature(buf)) throw new Error("downloaded bytes are not a supported raster image");
      const p = path.join(runDir, `ref-${++i}.png`);
      await fsp.writeFile(p, buf);
      files.push(p);
    } catch (error) {
      failures.push(`reference_urls[${index}]: ${error && error.message ? error.message : "unreachable image"}`);
    }
  }
  if (options.strict && failures.length > 0) {
    throw new Error(`reference preflight failed: ${failures.join("; ")}`);
  }
  return files;
}

async function stageVisionImages(body, runDir) {
  const refs = body && (body.images || body.reference_images);
  const urls = body && (body.image_urls || body.reference_urls);
  const expected =
    (Array.isArray(refs) ? refs.length : 0) +
    (Array.isArray(urls) ? urls.length : 0);
  if (expected < 1) throw new Error("no images");
  const files = await writeRefs(refs, urls, runDir, { strict: true });
  if (files.length !== expected) {
    throw new Error(`input image count mismatch: expected ${expected}, staged ${files.length}`);
  }
  return files;
}

function visionMetadata(provider, inputImageCount) {
  if (!VISION_RESERVATION_LEDGER || !WORKER_BUILD) {
    throw new Error("vision reservation ledger is not initialized");
  }
  return {
    ...buildVisionMetadata(
      provider,
      inputImageCount,
      VISION_CONTRACTS,
      WORKER_BUILD,
      VISION_RESERVATION_LEDGER.contract,
    ),
    vision_timeout_ms: VISION_TIMEOUT_MS,
  };
}

async function refreshVisionReservationLedgerCustody() {
  if (!VISION_RESERVATION_LEDGER) {
    throw new Error("vision reservation ledger is not initialized");
  }
  const expectedContract = VISION_RESERVATION_LEDGER.contract;
  const current = await initializeVisionReservationLedger(VISION_CALL_STATE_DIR, {
    expected_identity: {
      ledger_id: expectedContract.ledger_id,
      ledger_epoch: expectedContract.ledger_epoch,
    },
  });
  if (canonicalJson(current.contract) !== canonicalJson(expectedContract)) {
    throw new Error("vision reservation ledger custody changed after worker startup");
  }
  VISION_RESERVATION_LEDGER = current;
}

async function respondHealth(res, healthAuthorization) {
  try {
    await refreshVisionReservationLedgerCustody();
  } catch {
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({
      ok: false,
      error: "reservation_ledger_custody_failed",
      health_authorization_verified: healthAuthorization.auth_verified,
    }));
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({
    ok: true,
    health_authorization_verified: healthAuthorization.auth_verified,
    genDir: GEN_DIR,
    vision: true,
    worker_build: WORKER_BUILD,
    vision_providers: ["codex_cli_subscription", "claude_cli_subscription"],
    vision_contracts: VISION_CONTRACTS,
    vision_timeout_ms: VISION_TIMEOUT_MS,
    signed_vision_receipts: VISION_RECEIPT_SIGNER ? {
      schema_version: "vision-worker-receipt/v2",
      key_id: VISION_RECEIPT_SIGNER.key_id,
      public_key_spki_sha256: VISION_RECEIPT_SIGNER.public_key_spki_sha256,
    } : null,
    durable_call_key_reservations: true,
    reservation_ledger: VISION_RESERVATION_LEDGER.contract,
  }));
}

// --- run codex exec with the paid path disabled -------------------------------
function runCodex(prompt, cwd) {
  return new Promise((resolve) => {
    const env = { ...process.env };
    // Belt-and-suspenders: the imagegen skill's paid CLI fallback
    // (scripts/image_gen.py) needs OPENAI_API_KEY. Strip it so only the
    // built-in subscription tool can run.
    delete env.OPENAI_API_KEY;
    delete env.CODEX_API_KEY;
    env.CODEX_HOME = CODEX_HOME;

    const child = spawn(
      CODEX_BIN,
      ["exec", "--skip-git-repo-check", prompt],
      { env, cwd: cwd || os.tmpdir(), stdio: ["ignore", "pipe", "pipe"] }
    );

    let stdout = "";
    let stderr = "";
    const cap = (s, d) => {
      s += d.toString();
      return s.length > 200000 ? s.slice(-200000) : s;
    };
    child.stdout.on("data", (d) => { stdout = cap(stdout, d); });
    child.stderr.on("data", (d) => { stderr = cap(stderr, d); });

    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      resolve({ code: -1, stdout, stderr: stderr + "\n[worker] timed out" });
    }, RUN_TIMEOUT_MS);

    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: stderr + "\n[worker] spawn error: " + e.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

async function handleGenerate(body) {
  const prompt = String((body && body.prompt) || "").trim();
  if (!prompt) return { status: 400, json: { error: "missing prompt" } };
  const requiredModel = String(
    (body && body.required_model) || REQUIRED_IMAGE_MODEL,
  ).trim();
  if (requiredModel !== REQUIRED_IMAGE_MODEL) {
    return {
      status: 422,
      json: {
        error: `unsupported required_model ${requiredModel}; this worker is pinned to ${REQUIRED_IMAGE_MODEL}`,
      },
    };
  }
  const size = body && body.size;

  // Per-run working dir so reference images are isolated + auto-cleaned.
  const runDir = await fsp.mkdtemp(path.join(os.tmpdir(), "codex-img-"));
  let refFiles = [];
  try {
    refFiles = await writeRefs(
      body && body.reference_images,
      body && body.reference_urls,
      runDir,
      { strict: true },
    );
  } catch (error) {
    try { await fsp.rm(runDir, { recursive: true, force: true }); } catch {}
    return {
      status: 422,
      json: {
        error: error && error.message ? error.message : "reference preflight failed",
      },
    };
  }

  const beforePaths = new Set(listPngs().map((x) => x.p));
  const startedAt = Date.now() - 2000; // tolerate small clock skew

  const { code, stdout, stderr } = await runCodex(
    buildPrompt(prompt, size, refFiles),
    runDir,
  );
  // Drop the run dir (reference images) once codex is done with it.
  try { await fsp.rm(runDir, { recursive: true, force: true }); } catch {}

  const after = listPngs();
  // Prefer files that did not exist before this run; fall back to anything
  // freshly written during the run window.
  let candidates = after.filter((x) => !beforePaths.has(x.p));
  if (candidates.length === 0) candidates = after.filter((x) => x.mtime >= startedAt);
  candidates.sort((a, b) => b.mtime - a.mtime);
  const picked = candidates[0];

  if (!picked) {
    return {
      status: 502,
      json: {
        error: "codex produced no image",
        code,
        stderr: stderr.slice(-2000),
        stdout: stdout.slice(-2000),
      },
    };
  }

  const png = await fsp.readFile(picked.p);
  // Keep disk clean: drop the whole session dir we just consumed.
  try { await fsp.rm(picked.dir, { recursive: true, force: true }); } catch {}
  return { status: 200, png, imageModel: REQUIRED_IMAGE_MODEL, referenceCount: refFiles.length };
}

// --- VISION: run codex exec with image(s) attached, return the model's text -----
// Same subscription path as generation, but here Codex READS the attached images
// (`-i FILE`) and answers in text. Used for product identification (COGS engine).
function runCodexVision(imgFiles, prompt, cwd) {
  return new Promise((resolve) => {
    const env = { ...process.env };
    delete env.OPENAI_API_KEY; // subscription-only, never the paid CLI fallback
    delete env.CODEX_API_KEY;
    env.CODEX_HOME = CODEX_HOME;

    // `-i, --image <FILE>...` is VARIADIC — a trailing positional prompt would be
    // swallowed as another image file. So we pass images via -i and feed the PROMPT
    // on STDIN (codex exec reads the prompt from stdin when no positional is given).
    const args = buildCodexVisionArgs(imgFiles, VISION_CONTRACTS.codex_cli_subscription);

    const child = spawn(CODEX_BIN, args, { env, cwd: cwd || os.tmpdir(), stdio: ["pipe", "pipe", "pipe"] });
    try { child.stdin.write(prompt); child.stdin.end(); } catch { /* child may have exited */ }
    let stdout = "", stderr = "";
    const cap = (s, d) => { s += d.toString(); return s.length > 200000 ? s.slice(-200000) : s; };
    child.stdout.on("data", (d) => { stdout = cap(stdout, d); });
    child.stderr.on("data", (d) => { stderr = cap(stderr, d); });
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} resolve({ code: -1, stdout, stderr: stderr + "\n[worker] vision timed out" }); }, VISION_TIMEOUT_MS);
    child.on("error", (e) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: stderr + "\n[worker] spawn error: " + e.message }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

// Extract the LAST parseable {...} object from codex stdout (which may contain
// agent logs/reasoning before the final answer). Scans right-to-left, matching
// each closing brace to its opener, and returns the first candidate that parses.
function extractLastJson(text) {
  let end = text.lastIndexOf("}");
  while (end !== -1) {
    let depth = 0, start = -1;
    for (let i = end; i >= 0; i--) {
      const c = text[i];
      if (c === "}") depth++;
      else if (c === "{") { depth--; if (depth === 0) { start = i; break; } }
    }
    if (start !== -1) { try { return JSON.parse(text.slice(start, end + 1)); } catch { /* keep scanning */ } }
    end = text.lastIndexOf("}", end - 1);
  }
  return null;
}

async function handleAnalyze(body) {
  const prompt = String((body && body.prompt) || "").trim();
  if (!prompt) return { status: 400, json: { error: "missing prompt" } };
  const receiptRequested = !!(body && body.request_attestation);
  if (receiptRequested && !VISION_RECEIPT_SIGNER) {
    return { status: 503, json: { error: "signed vision receipts are not configured" } };
  }

  const runDir = await fsp.mkdtemp(path.join(os.tmpdir(), "codex-vis-"));
  let imgFiles = [];
  let requestAttestation = null;
  let reservationReservedAt = null;
  try {
    imgFiles = await stageVisionImages(body, runDir);
    if (receiptRequested) {
      const imageBytes = await Promise.all(imgFiles.map((file) => fsp.readFile(file)));
      requestAttestation = parseVisionRequestAttestation(
        body.request_attestation,
        prompt,
        imageBytes,
      );
    }
  } catch (error) {
    try { await fsp.rm(runDir, { recursive: true, force: true }); } catch {}
    return {
      status: 422,
      json: {
        ok: false,
        error: error && error.message ? error.message : "image preflight failed",
        ...visionMetadata("codex_cli_subscription", 0),
      },
    };
  }
  if (requestAttestation) {
    try {
      const reservation = await reserveVisionCallKey(
        VISION_CALL_STATE_DIR,
        requestAttestation,
        new Date().toISOString(),
        VISION_RESERVATION_LEDGER,
      );
      VISION_RESERVATION_LEDGER = reservation.ledger;
      reservationReservedAt = reservation.body.reserved_at;
    } catch (error) {
      try { await fsp.rm(runDir, { recursive: true, force: true }); } catch {}
      if (error instanceof VisionCallKeyAlreadyReservedError) {
        return {
          status: 409,
          json: {
            ok: false,
            error: "call_key_already_reserved_or_ambiguous",
            ...visionMetadata("codex_cli_subscription", imgFiles.length),
          },
        };
      }
      return {
        status: 503,
        json: {
          ok: false,
          error: "durable_call_key_reservation_failed",
          ...visionMetadata("codex_cli_subscription", imgFiles.length),
        },
      };
    }
  }

  const names = imgFiles.map((f) => path.basename(f)).join(", ");
  const wrapped =
    `${prompt}\n\n` +
    `The image file(s) ${names} are attached to this message — look at them. ` +
    `Respond with ONLY a single JSON object (no markdown, no code fences, no prose, no explanation). ` +
    `Do NOT generate or create any image. Do NOT ask questions or request confirmation.`;

  const { code, stdout, stderr } = await runCodexVision(imgFiles, wrapped, runDir);
  try { await fsp.rm(runDir, { recursive: true, force: true }); } catch {}

  if (code !== 0) {
    return {
      status: 502,
      json: {
        ok: false,
        error: `codex vision exited with code ${code}`,
        ...visionMetadata("codex_cli_subscription", imgFiles.length),
        stderr: stderr.slice(-1500),
        stdout: stdout.slice(-1500),
      },
    };
  }

  const result = extractLastJson(stdout);
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return {
      status: 502,
      json: {
        ok: false,
        error: "codex produced no json object",
        ...visionMetadata("codex_cli_subscription", imgFiles.length),
        code,
        stderr: stderr.slice(-1500),
        stdout: stdout.slice(-1500),
      },
    };
  }
  const metadata = visionMetadata("codex_cli_subscription", imgFiles.length);
  const workerReceipt = requestAttestation && VISION_RECEIPT_SIGNER
    ? VISION_RECEIPT_SIGNER.sign({
      issued_at: new Date().toISOString(),
      reservation_reserved_at: reservationReservedAt,
      request_attestation: requestAttestation,
      result_canonical_sha256: visionSha256(Buffer.from(canonicalJson(result), "utf8")),
      worker_contract: metadata,
      subscription_policy: {
        auth_mode: "codex_chatgpt_subscription_oauth",
        paid_api_environment_absent: true,
        alternate_cloud_routing_absent: true,
      },
    })
    : null;
  return {
    status: 200,
    json: {
      ok: true,
      result,
      ...metadata,
      ...(requestAttestation ? {
        request_attestation_verified: true,
        worker_receipt: workerReceipt,
      } : {}),
    },
  };
}

// --- VISION via the Claude Code CLI (SECOND subscription worker) ----------------
// Mirrors the Codex analyze path but on the Claude Max subscription ($0/call).
// Claude Code READS the attached image files (its Read tool renders images
// visually) and answers with JSON. `--output-format json` wraps the answer as
// { result: "<text>", ... }; we unwrap then extract the JSON object from the text.
// Uses a STRONG model (sonnet) — cheap tiers mis-identify products. ANTHROPIC_API_KEY
// is stripped so it uses the subscription OAuth (in ~/.claude/.credentials.json),
// never the paid API.
function runClaudeVision(imgFiles, prompt) {
  return new Promise((resolve) => {
    const env = buildClaudeSubscriptionEnv(process.env);
    const args = [
      "-p", prompt, "--output-format", "json",
      "--allowedTools", "Read", "--permission-mode", "bypassPermissions",
      "--model", VISION_CONTRACTS.claude_cli_subscription.model, "--max-turns", "6",
    ];
    const child = spawn(CLAUDE_BIN, args, { env, cwd: os.tmpdir(), stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    const cap = (s, d) => { s += d.toString(); return s.length > 400000 ? s.slice(-400000) : s; };
    child.stdout.on("data", (d) => { stdout = cap(stdout, d); });
    child.stderr.on("data", (d) => { stderr = cap(stderr, d); });
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} resolve({ code: -1, stdout, stderr: stderr + "\n[worker] claude vision timed out" }); }, VISION_TIMEOUT_MS);
    child.on("error", (e) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: stderr + "\n[worker] claude spawn error: " + e.message }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

// --- TEXT via the Claude Code CLI (same subscription, no images) ---------------
// Owner instruction 2026-08-06: no paid API tokens, ever. Anything that needs a
// language model comes here instead. Same OAuth subscription as the vision path
// ($0/call); ANTHROPIC_API_KEY is stripped by buildClaudeSubscriptionEnv so a
// stray key can never turn this into a billed call.
//
// No tools are allowed: this answers from the prompt alone, so it cannot read
// the box's filesystem or reach the network on the caller's behalf.
const TEXT_TIMEOUT_MS = Number(process.env.CLAUDE_TEXT_TIMEOUT_MS || 240000);
const TEXT_MODEL_DEFAULT = process.env.CLAUDE_TEXT_MODEL || "sonnet";

function runClaudeText(prompt, model, systemPrompt, effort) {
  return new Promise((resolve) => {
    const env = buildClaudeSubscriptionEnv(process.env);
    const args = [
      "-p", prompt,
      "--output-format", "json",
      "--tools", "",
      "--setting-sources", "",
      "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
      "--permission-mode", "bypassPermissions",
      "--model", model,
      "--max-turns", "1",
    ];
    if (effort) args.push("--effort", effort);
    if (systemPrompt) args.push("--system-prompt", systemPrompt);
    const child = spawn(CLAUDE_BIN, args, { env, cwd: os.tmpdir(), stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    const cap = (s, d) => { s += d.toString(); return s.length > 400000 ? s.slice(-400000) : s; };
    child.stdout.on("data", (d) => { stdout = cap(stdout, d); });
    child.stderr.on("data", (d) => { stderr = cap(stderr, d); });
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      resolve({ code: -1, stdout, stderr: stderr + "\n[worker] claude text timed out" });
    }, effort === "max" ? 600_000 : TEXT_TIMEOUT_MS);
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: stderr + "\n[worker] claude spawn error: " + e.message });
    });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

// --- TEXT via the Codex CLI (the SECOND subscription: ChatGPT Pro) -------------
// Owner instruction 2026-08-06: BOTH subscriptions must be wired, not just
// Claude. This is the other lane, and it is what makes exhausted Claude Max
// limits a slowdown instead of an outage.
//
// `codex exec` prints a transcript, not a bare answer, so the prompt asks for
// the answer between two markers and we cut it out. Guessing at "the last
// paragraph" would silently return reasoning as if it were the answer.
const CODEX_ANSWER_OPEN = "<<<ANSWER>>>";
const CODEX_ANSWER_CLOSE = "<<<END>>>";

function codexAnswerFrom(stdout) {
  const open = stdout.lastIndexOf(CODEX_ANSWER_OPEN);
  if (open < 0) return "";
  const from = open + CODEX_ANSWER_OPEN.length;
  const close = stdout.indexOf(CODEX_ANSWER_CLOSE, from);
  return (close < 0 ? stdout.slice(from) : stdout.slice(from, close)).trim();
}

async function handleCompleteCodex(body) {
  const prompt = String((body && body.prompt) || "").trim();
  if (!prompt) return { status: 400, json: { error: "missing prompt" } };
  const systemPrompt = body && body.system ? String(body.system) : "";

  const framed = [
    systemPrompt,
    prompt,
    "",
    `Print your COMPLETE answer between ${CODEX_ANSWER_OPEN} and ${CODEX_ANSWER_CLOSE}.`,
    "Put nothing else between those markers, and do not use any tools.",
  ].filter(Boolean).join("\n\n");

  const { code, stdout, stderr } = await runCodex(framed);
  if (code !== 0) {
    return {
      status: 502,
      json: { error: `codex text exited with code ${code}`, stderr: stderr.slice(-2000) },
    };
  }
  const text = codexAnswerFrom(stdout);
  if (!text) {
    return {
      status: 502,
      json: { error: "codex produced no delimited answer", stderr: stderr.slice(-2000) },
    };
  }
  return { status: 200, json: { ok: true, text, model: "codex" } };
}

async function handleComplete(body) {
  const prompt = String((body && body.prompt) || "").trim();
  if (!prompt) return { status: 400, json: { error: "missing prompt" } };
  const model = String((body && body.model) || TEXT_MODEL_DEFAULT).trim() || TEXT_MODEL_DEFAULT;
  const systemPrompt = body && body.system ? String(body.system) : "";

  const effort = body?.effort;
  if (effort && !["high", "max"].includes(effort)) return { status: 400, json: { error: "invalid effort" } };
  const { code, stdout, stderr } = await runClaudeText(prompt, model, systemPrompt, effort);
  if (code !== 0) {
    return {
      status: 502,
      json: { error: `claude text exited with code ${code}`, stderr: stderr.slice(-2000) },
    };
  }
  // `--output-format json` wraps the answer: { result: "<text>", ... }
  let text = "";
  let actualModel = model;
  try {
    const parsed = JSON.parse(stdout);
    actualModel = Object.keys(parsed.modelUsage || {})[0] || model;
    text = typeof parsed.result === "string" ? parsed.result : "";
  } catch {
    text = "";
  }
  if (!text.trim()) {
    return { status: 502, json: { error: "claude produced no text", stderr: stderr.slice(-2000) } };
  }
  return { status: 200, json: { ok: true, text, model: actualModel, effort: effort || null } };
}

async function handleAnalyzeClaude(body) {
  const prompt = String((body && body.prompt) || "").trim();
  if (!prompt) return { status: 400, json: { error: "missing prompt" } };
  const receiptRequested = !!(body && body.request_attestation);
  if (receiptRequested && !VISION_RECEIPT_SIGNER) {
    return { status: 503, json: { error: "signed vision receipts are not configured" } };
  }
  const runDir = await fsp.mkdtemp(path.join(os.tmpdir(), "claude-vis-"));
  let imgFiles = [];
  let requestAttestation = null;
  let reservationReservedAt = null;
  try {
    imgFiles = await stageVisionImages(body, runDir);
    if (receiptRequested) {
      const imageBytes = await Promise.all(imgFiles.map((file) => fsp.readFile(file)));
      requestAttestation = parseVisionRequestAttestation(
        body.request_attestation,
        prompt,
        imageBytes,
      );
    }
  } catch (error) {
    try { await fsp.rm(runDir, { recursive: true, force: true }); } catch {}
    return {
      status: 422,
      json: {
        ok: false,
        error: error && error.message ? error.message : "image preflight failed",
        ...visionMetadata("claude_cli_subscription", 0),
      },
    };
  }
  if (requestAttestation) {
    try {
      const reservation = await reserveVisionCallKey(
        VISION_CALL_STATE_DIR,
        requestAttestation,
        new Date().toISOString(),
        VISION_RESERVATION_LEDGER,
      );
      VISION_RESERVATION_LEDGER = reservation.ledger;
      reservationReservedAt = reservation.body.reserved_at;
    } catch (error) {
      try { await fsp.rm(runDir, { recursive: true, force: true }); } catch {}
      if (error instanceof VisionCallKeyAlreadyReservedError) {
        return {
          status: 409,
          json: {
            ok: false,
            error: "call_key_already_reserved_or_ambiguous",
            ...visionMetadata("claude_cli_subscription", imgFiles.length),
          },
        };
      }
      return {
        status: 503,
        json: {
          ok: false,
          error: "durable_call_key_reservation_failed",
          ...visionMetadata("claude_cli_subscription", imgFiles.length),
        },
      };
    }
  }

  const wrapped =
    `${prompt}\n\n` +
    `Use the Read tool to view the image file(s): ${imgFiles.join(", ")}. ` +
    `Then respond with ONLY a single JSON object — no markdown, no code fences, no prose. ` +
    `Do NOT create, edit, or write any file; only read the image(s) and answer.`;

  const { code, stdout, stderr } = await runClaudeVision(imgFiles, wrapped);
  try { await fsp.rm(runDir, { recursive: true, force: true }); } catch {}

  if (code !== 0) {
    return {
      status: 502,
      json: {
        ok: false,
        error: `claude vision exited with code ${code}`,
        ...visionMetadata("claude_cli_subscription", imgFiles.length),
        stderr: stderr.slice(-1500),
        stdout: stdout.slice(-1500),
      },
    };
  }

  // Unwrap the Claude Code JSON envelope, then pull the JSON object out of .result.
  let text = stdout;
  try { const envlp = JSON.parse(stdout); if (envlp && typeof envlp.result === "string") text = envlp.result; } catch { /* not the envelope — scan raw */ }
  const result = extractLastJson(text) || extractLastJson(stdout);
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return {
      status: 502,
      json: {
        ok: false,
        error: "claude produced no json object",
        ...visionMetadata("claude_cli_subscription", imgFiles.length),
        code,
        stderr: stderr.slice(-1500),
        stdout: stdout.slice(-1500),
      },
    };
  }
  const metadata = visionMetadata("claude_cli_subscription", imgFiles.length);
  const workerReceipt = requestAttestation && VISION_RECEIPT_SIGNER
    ? VISION_RECEIPT_SIGNER.sign({
      issued_at: new Date().toISOString(),
      reservation_reserved_at: reservationReservedAt,
      request_attestation: requestAttestation,
      result_canonical_sha256: visionSha256(Buffer.from(canonicalJson(result), "utf8")),
      worker_contract: metadata,
      subscription_policy: {
        auth_mode: "claude_subscription_oauth",
        paid_api_environment_absent: true,
        alternate_cloud_routing_absent: true,
      },
    })
    : null;
  return {
    status: 200,
    json: {
      ok: true,
      result,
      ...metadata,
      ...(requestAttestation ? {
        request_attestation_verified: true,
        worker_receipt: workerReceipt,
      } : {}),
    },
  };
}

const CUSTOMER_HUB_SEND_WAKE_PATH = "/customer-hub-send-wake";
const CUSTOMER_HUB_SEND_WAKE_MARKER = "/run/sscc-customer-hub-send.pending";
const CUSTOMER_HUB_SEND_WAKE_MAX_BYTES = 256;

function resolveCustomerHubSendWakeMarker() {
  if (process.env.NODE_ENV === "test" && process.env.SSCC_TEST_WAKE_MARKER_PATH) {
    const candidate = path.resolve(process.env.SSCC_TEST_WAKE_MARKER_PATH);
    const tmpBases = [path.resolve(os.tmpdir())];
    try {
      tmpBases.push(fs.realpathSync(os.tmpdir()));
    } catch {
      /* ignore */
    }
    if (
      path.basename(candidate) === "sscc-customer-hub-send.pending"
      && tmpBases.some((base) => candidate.startsWith(base + path.sep))
    ) {
      return candidate;
    }
  }
  return CUSTOMER_HUB_SEND_WAKE_MARKER;
}

async function writeCustomerHubSendWakeMarker() {
  const markerPath = resolveCustomerHubSendWakeMarker();
  const dir = path.dirname(markerPath);
  const tmpPath = path.join(
    dir,
    `.sscc-customer-hub-send.pending.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    await fsp.writeFile(tmpPath, "1\n", { mode: 0o600 });
    await fsp.rename(tmpPath, markerPath);
  } catch (error) {
    try { await fsp.unlink(tmpPath); } catch {}
    throw error;
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");

  if (req.method === "GET" && url.pathname === "/health") {
    const healthAuthorization = validateOptionalHealthAuthorization(
      req.headers["authorization"],
      TOKEN,
    );
    if (!healthAuthorization.allowed) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({
        ok: false,
        error: "unauthorized",
        health_authorization_verified: false,
      }));
      return;
    }
    void respondHealth(res, healthAuthorization);
    return;
  }

  if (url.pathname === CUSTOMER_HUB_SEND_WAKE_PATH) {
    if (req.method !== "POST") {
      res.writeHead(405, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "method not allowed" }));
      return;
    }
    const expectedAuth = Buffer.from(`Bearer ${TOKEN}`, "utf8");
    const actualAuth = Buffer.from(String(req.headers["authorization"] || ""), "utf8");
    if (
      actualAuth.length !== expectedAuth.length
      || !crypto.timingSafeEqual(actualAuth, expectedAuth)
    ) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (url.search) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "wake accepts no query parameters" }));
      return;
    }
    let wakeData = "";
    let tooLarge = false;
    req.on("data", (chunk) => {
      if (tooLarge) return;
      wakeData += chunk.toString("utf8");
      if (Buffer.byteLength(wakeData, "utf8") > CUSTOMER_HUB_SEND_WAKE_MAX_BYTES) {
        tooLarge = true;
      }
    });
    req.on("end", () => {
      if (tooLarge) {
        res.writeHead(413, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "wake payload too large" }));
        return;
      }
      let parsed;
      try {
        parsed = wakeData.trim() ? JSON.parse(wakeData) : {};
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "bad json" }));
        return;
      }
      if (
        !parsed
        || typeof parsed !== "object"
        || Array.isArray(parsed)
        || Object.keys(parsed).length > 0
      ) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "wake accepts no parameters" }));
        return;
      }
      writeCustomerHubSendWakeMarker()
        .then(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, woken: true }));
        })
        .catch(() => {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "wake_failed" }));
        });
    });
    return;
  }

  const isGenerate = req.method === "POST" && url.pathname === "/generate";
  const isAnalyze = req.method === "POST" && url.pathname === "/analyze";
  const isAnalyzeClaude = req.method === "POST" && url.pathname === "/analyze-claude";
  // Two names, one handler. `/text-claude` is what src/lib/text-gen expects and
  // was never actually served — every listing-copy call had been falling
  // through to the paid API, which has no credit, so content generation was
  // dead. `/complete` is the newer, general name.
  const isComplete = req.method === "POST"
    && (url.pathname === "/complete" || url.pathname === "/text-claude");
  // The second subscription lane. Same request shape, different provider.
  const isCompleteCodex = req.method === "POST"
    && (url.pathname === "/complete-codex" || url.pathname === "/text-codex");
  if (!isGenerate && !isAnalyze && !isAnalyzeClaude && !isComplete && !isCompleteCodex) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
    return;
  }

  if ((req.headers["authorization"] || "") !== `Bearer ${TOKEN}`) {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "unauthorized" }));
    return;
  }

  let data = "";
  req.on("data", (d) => {
    data += d;
    // Raised for base64 reference/input images (product photo + frozen-hero anchors).
    if (data.length > 24_000_000) req.destroy();
  });
  req.on("end", () => {
    let body;
    try {
      body = JSON.parse(data || "{}");
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "bad json" }));
      return;
    }
    (isAnalyzeClaude || isComplete
      // Both ride the Claude subscription, so they share its queue — running
      // them concurrently would race the same rate limit.
      ? enqueueClaude(() => (isComplete ? handleComplete(body) : handleAnalyzeClaude(body)))
      // Everything else rides the ChatGPT subscription and shares ITS queue.
      : enqueue(() => (isCompleteCodex
        ? handleCompleteCodex(body)
        : isAnalyze ? handleAnalyze(body) : handleGenerate(body))))
      .then((result) => {
        if (result.png) {
          res.writeHead(200, {
            "content-type": "image/png",
            "content-length": result.png.length,
            "x-image-model": result.imageModel || REQUIRED_IMAGE_MODEL,
            "x-image-reference-count": String(result.referenceCount || 0),
          });
          res.end(result.png);
        } else {
          res.writeHead(result.status, { "content-type": "application/json" });
          res.end(JSON.stringify(result.json));
        }
      })
      .catch((err) => {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: String((err && err.message) || err) }));
      });
  });
});

async function startServer() {
  const expectedIdentity = configuredVisionReservationLedgerIdentity(process.env);
  VISION_RESERVATION_LEDGER = await initializeVisionReservationLedger(
    VISION_CALL_STATE_DIR,
    { expected_identity: expectedIdentity, env: process.env },
  );
  WORKER_BUILD = computeWorkerBuild(
    WORKER_SOURCE_BYTES,
    VISION_CONTRACTS,
    VISION_RESERVATION_LEDGER.contract,
  );
  server.listen(PORT, HOST, () => {
    console.log(`codex-image-worker listening on ${HOST}:${PORT}`);
  });
}

startServer().catch((error) => {
  console.error(`FATAL: ${String((error && error.message) || error)}`);
  process.exitCode = 1;
});
