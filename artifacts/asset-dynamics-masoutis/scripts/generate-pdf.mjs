// Generates downloadable PDFs of the landing page in English and Greek.
//
// Usage:
//   node scripts/generate-pdf.mjs
//
// Requires Playwright with a Chromium browser available. Resolves Playwright
// from local node_modules first, then falls back to the globally-installed
// copy at /opt/node22/lib/node_modules/playwright (used in the Replit
// container). Set PLAYWRIGHT_EXECUTABLE_PATH to override the browser binary.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const artifactRoot = resolve(__dirname, "..");
const publicDir = join(artifactRoot, "public");
const distDir = join(artifactRoot, "dist", "public");

const PORT = Number(process.env.PDF_PREVIEW_PORT ?? 5179);
const BASE_URL = `http://localhost:${PORT}`;
const LANGS = ["en", "el"];

async function loadPlaywright() {
  try {
    return await import("playwright");
  } catch {}
  const globalPath = "/opt/node22/lib/node_modules/playwright/index.mjs";
  if (existsSync(globalPath)) return import(globalPath);
  throw new Error(
    "Playwright not found. Install it locally (pnpm add -D playwright) or run inside the container.",
  );
}

function resolveBrowserPath() {
  if (process.env.PLAYWRIGHT_EXECUTABLE_PATH) return process.env.PLAYWRIGHT_EXECUTABLE_PATH;
  const candidates = [
    "/opt/pw-browsers/chromium-1194/chrome-linux/chrome",
    "/opt/pw-browsers/chromium/chrome-linux/chrome",
  ];
  return candidates.find((p) => existsSync(p));
}

async function waitForServer(url, attempts = 80) {
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url);
      if (res.ok || res.status === 304) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Preview server never came up at ${url}`);
}

function runCommand(cmd, args, env) {
  return new Promise((resolveCmd, rejectCmd) => {
    const proc = spawn(cmd, args, {
      cwd: artifactRoot,
      stdio: "inherit",
      env: { ...process.env, ...env },
    });
    proc.on("exit", (code) =>
      code === 0 ? resolveCmd() : rejectCmd(new Error(`${cmd} ${args.join(" ")} exited with ${code}`)),
    );
  });
}

async function build() {
  console.log("→ Building production bundle …");
  await runCommand("pnpm", ["run", "build"], { BASE_PATH: "/", PORT: String(PORT) });
}

function startServer() {
  console.log(`→ Starting preview server at ${BASE_URL} …`);
  // detached so we can SIGTERM the whole process group (pnpm wrapper + vite child)
  return spawn("pnpm", ["run", "serve"], {
    cwd: artifactRoot,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, BASE_PATH: "/", PORT: String(PORT) },
    detached: true,
  });
}

function stopServer(server) {
  if (!server || server.killed) return;
  try {
    process.kill(-server.pid, "SIGTERM");
  } catch {}
}

async function renderPdf(browser, lang) {
  console.log(`→ Rendering ${lang.toUpperCase()} PDF …`);
  const context = await browser.newContext({
    viewport: { width: 1280, height: 1800 },
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();

  await page.goto(`${BASE_URL}/?pdf=${lang}`, { waitUntil: "networkidle" });
  await page.evaluate(() => document.fonts.ready);

  // Trigger every whileInView observer by walking the page; reducedMotion
  // makes the transitions instant so a brief settle is enough.
  await page.evaluate(async () => {
    const step = 320;
    const total = document.body.scrollHeight;
    for (let y = 0; y <= total; y += step) {
      window.scrollTo(0, y);
      await new Promise((r) => setTimeout(r, 60));
    }
    window.scrollTo(0, 0);
    await new Promise((r) => setTimeout(r, 300));
  });

  const outPublic = join(publicDir, "pdf", `asset-dynamics-${lang}.pdf`);
  const outDist = join(distDir, "pdf", `asset-dynamics-${lang}.pdf`);
  await mkdir(dirname(outPublic), { recursive: true });
  await mkdir(dirname(outDist), { recursive: true });

  await page.pdf({
    path: outPublic,
    format: "A4",
    printBackground: true,
    margin: { top: "0", bottom: "0", left: "0", right: "0" },
  });
  await copyFile(outPublic, outDist);
  console.log(`  ✓ ${outPublic}`);

  await context.close();
}

async function main() {
  await build();

  const server = startServer();
  let serverErr = "";
  server.stderr?.on("data", (d) => (serverErr += d.toString()));

  try {
    await waitForServer(BASE_URL);
  } catch (err) {
    console.error(serverErr);
    stopServer(server);
    throw err;
  }

  const { chromium } = await loadPlaywright();
  const executablePath = resolveBrowserPath();
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });

  try {
    for (const lang of LANGS) await renderPdf(browser, lang);
  } finally {
    await browser.close();
    stopServer(server);
  }

  console.log("✓ PDFs generated in public/pdf/ and dist/public/pdf/");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
