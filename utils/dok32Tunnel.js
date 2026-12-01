// The live server's road to Dok32. Dok32's database sits behind Cloudflare
// Access (db.everlastdashboard.com): a person signs in with a browser; this
// server signs in with a Cloudflare service token instead. On start-up it runs
// `cloudflared access tcp`, which listens on 127.0.0.1:<port of
// DOK32_DATABASE_URL> and carries the connection to Dok32 — so utils/dok32.js
// connects to 127.0.0.1 just as on a developer's computer with its own tunnel.
//
// Runs only when DOK32_TOKEN_ID and DOK32_TOKEN_SECRET are set (Railway), with
// the binary from scripts/fetch-cloudflared.js. Restarts the tunnel if it
// stops. Logs a read-only check: "[Dok32] connected" or why not.

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const HOSTNAME = process.env.DOK32_ACCESS_HOSTNAME || "db.everlastdashboard.com";
const BINARY = process.env.CLOUDFLARED_PATH || path.join(__dirname, "..", "bin", "cloudflared");

let child = null;
let restarts = 0;
let stopping = false;

function localPort() {
  try {
    return Number(new URL(process.env.DOK32_DATABASE_URL).port) || 5432;
  } catch {
    return null;
  }
}

// cloudflared's own lines, without anything secret.
const clean = (line) => String(line).replace(/(service-token-(?:id|secret)[= ]+)\S+/gi, "$1***").trim();

function launch(port) {
  const args = ["access", "tcp", "--hostname", HOSTNAME, "--url", `127.0.0.1:${port}`];
  // The token goes in cloudflared's own environment variables, not the
  // command line (which other processes can see).
  const env = { ...process.env, TUNNEL_SERVICE_TOKEN_ID: process.env.DOK32_TOKEN_ID, TUNNEL_SERVICE_TOKEN_SECRET: process.env.DOK32_TOKEN_SECRET };
  child = spawn(BINARY, args, { stdio: ["ignore", "pipe", "pipe"], env });
  const log = (buf) => String(buf).split("\n").filter(Boolean).forEach((l) => console.log("[cloudflared]", clean(l)));
  child.stdout.on("data", log);
  child.stderr.on("data", log);
  child.on("error", (err) => console.error("[cloudflared] couldn't start:", err.message));
  child.on("exit", (code) => {
    child = null;
    if (stopping) return;
    restarts++;
    const wait = Math.min(60_000, 2_000 * restarts);
    console.warn(`[cloudflared] stopped (code ${code}) — restarting in ${wait / 1000}s`);
    setTimeout(() => launch(port), wait).unref?.();
  });
}

// One read-only query, so the logs say plainly whether Dok32 answers.
async function check() {
  try {
    const rows = await require("./dok32").query(`SELECT count(*)::int AS n FROM {schema}.clinic_patient_appointment WHERE starttime > (extract(epoch FROM now()) * 1000)::bigint`);
    console.log(`[Dok32] connected (read-only) — ${rows[0]?.n ?? "?"} upcoming appointments`);
    return true;
  } catch (err) {
    console.error("[Dok32] not reachable yet:", err.message);
    return false;
  }
}

function startDok32Tunnel() {
  if (!process.env.DOK32_TOKEN_ID || !process.env.DOK32_TOKEN_SECRET) return; // not on Railway / not set up
  if (!process.env.DOK32_DATABASE_URL) return console.warn("[cloudflared] DOK32_DATABASE_URL isn't set — Dok32 tunnel not started");
  if (!fs.existsSync(BINARY)) return console.warn(`[cloudflared] ${BINARY} is missing (the build downloads it) — Dok32 tunnel not started`);
  const port = localPort();
  if (!port) return console.warn("[cloudflared] DOK32_DATABASE_URL has no usable port — Dok32 tunnel not started");
  console.log(`[cloudflared] opening the Dok32 tunnel: ${HOSTNAME} → 127.0.0.1:${port}`);
  launch(port);
  // Check after it has had a moment, and once more later if the first fails.
  setTimeout(async () => {
    if (!(await check())) setTimeout(check, 60_000).unref?.();
  }, 8_000).unref?.();
  process.once("SIGTERM", () => { stopping = true; child?.kill(); });
}

module.exports = { startDok32Tunnel };
