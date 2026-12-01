// Downloads Cloudflare's own `cloudflared` (Linux) into ./bin at build time on
// Railway, for the Dok32 tunnel (utils/dok32Tunnel.js). Never fails the build:
// without it the server simply can't reach Dok32, as before.
//   node scripts/fetch-cloudflared.js

const fs = require("fs");
const path = require("path");
const https = require("https");

const URL_BY_ARCH = {
  x64: "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64",
  arm64: "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-arm64",
};
const target = path.join(__dirname, "..", "bin", "cloudflared");

function download(url, dest, hops = 0) {
  return new Promise((resolve, reject) => {
    https
      .get(url, { headers: { "User-Agent": "everlast-crm-build" } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && hops < 5) {
          res.resume();
          return resolve(download(res.headers.location, dest, hops + 1));
        }
        if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
        const out = fs.createWriteStream(dest, { mode: 0o755 });
        res.pipe(out);
        out.on("finish", () => out.close(resolve));
        out.on("error", reject);
      })
      .on("error", reject);
  });
}

(async () => {
  if (process.platform !== "linux") return console.log("[cloudflared] not Linux — skipped (only needed on Railway)");
  const url = URL_BY_ARCH[process.arch];
  if (!url) return console.log(`[cloudflared] no build for ${process.arch} — skipped`);
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    await download(url, target);
    fs.chmodSync(target, 0o755);
    console.log(`[cloudflared] downloaded to ${target} (${fs.statSync(target).size} bytes)`);
  } catch (err) {
    console.warn("[cloudflared] download failed — Dok32 won't be reachable:", err.message);
  }
})();
