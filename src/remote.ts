import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { request } from "node:http";
import { basename, isAbsolute, join, relative } from "node:path";
import { HOME_DIR } from "./chrome.js";
import { captionPreviewHere, captionSetupHere, captionsHere, narrateHere, presenterHere, transcribeHere, voicesHere, type Core } from "./core.js";
import { stageCopy } from "./flow.js";
import { PORT, TOKEN_FILE } from "./server.js";

// The owner process may not be allowed to read the folders macOS protects per app (Claude Desktop's own flow-mcp got
// EPERM on a reference under ~/Desktop), while this process can. So files there are copied into HOME_DIR/uploads
// before the job is handed over, and the owner gets that path instead.
const PROTECTED = ["Desktop", "Documents", "Downloads"].map((d) => join(homedir(), d));
const FILE_KEYS = new Set(["first_frame", "last_frame", "reference_images", "image"]);

function handOver(path: string, seen: Map<string, string>): string {
  if (!isAbsolute(path) || !existsSync(path)) return path;
  const inside = (dir: string) => {
    const rel = relative(dir, path);
    return !rel.startsWith("..") && !isAbsolute(rel);
  };
  if (!PROTECTED.some(inside)) return path;
  const done = seen.get(path);
  if (done) return done;
  const dir = join(HOME_DIR, "uploads");
  mkdirSync(dir, { recursive: true });
  // Hand-over copies are only needed until the job has uploaded them: clear out any older than a week.
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    try {
      if (/^ho-/.test(f) && Date.now() - statSync(p).mtimeMs > 7 * 86400_000) rmSync(p);
    } catch {}
  }
  const dest = join(dir, `ho-${Date.now().toString(36)}-${basename(path)}`);
  stageCopy(path, dest);
  seen.set(path, dest);
  return dest;
}

export function stageFiles(value: unknown, key = "", seen = new Map<string, string>()): unknown {
  if (Array.isArray(value)) return value.map((v) => stageFiles(v, key, seen));
  if (typeof value === "string") return FILE_KEYS.has(key) ? handOver(value, seen) : value;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, stageFiles(v, k, seen)]));
  }
  return value;
}

// Used when another flow-mcp process (Studio or a second Claude client) already owns the Flow tab and queue.
async function call(method: string, args: unknown): Promise<unknown> {
  const res = await fetch(`http://127.0.0.1:${PORT}/api/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-flow-token": readFileSync(TOKEN_FILE, "utf8").trim() },
    body: JSON.stringify(args ?? {}),
  });
  const data = (await res.json()) as { error?: string };
  if (!res.ok) throw new Error(data.error ?? `flow-mcp owner process answered ${res.status}`);
  return data;
}

// A tile upscale may take ten minutes before the owner can return its file path. Node fetch's
// default response-header timeout is shorter. This local request stays attached until the owner settles it.
function callDownload(args: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(args ?? {});
    const req = request({
      hostname: "127.0.0.1", port: PORT, path: "/api/download", method: "POST",
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), "x-flow-token": readFileSync(TOKEN_FILE, "utf8").trim() },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("error", reject);
      res.on("aborted", () => reject(new Error("Flow owner disconnected during the download; check its output folder before retrying.")));
      res.on("end", () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString()) as { error?: string };
          if ((res.statusCode ?? 500) >= 400) reject(new Error(data.error ?? `flow-mcp owner process answered ${res.statusCode}`));
          else resolve(data);
        } catch (err) { reject(err); }
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

export class RemoteCore implements Core {
  status = (a: unknown) => call("status", a);
  generate = (a: unknown) => call("generate", stageFiles(a));
  cancel = (a: unknown) => call("cancel", a);
  retry = (a: unknown) => call("retry", a);
  assets = (a: unknown) => call("assets", a);
  download = callDownload;
  assemble = (a: unknown) => call("assemble", a);
  techniques = (a: unknown) => call("techniques", a);
  // Run here, not in the owner: they never touch Chrome, and the owner may be running older code.
  voices = voicesHere;
  narrate = narrateHere;
  new_project = (a: unknown) => call("new_project", a);
  open_project = (a: unknown) => call("open_project", a);
  profile = (a: unknown) => call("profile", a);
  character = (a: unknown) => call("character", stageFiles(a));
  characters = () => call("characters", {});
  character_edit = (a: unknown) => call("character_edit", a);
  edit = (a: unknown) => call("edit", a);
  extend = (a: unknown) => call("extend", a);
  trash = (a: unknown) => call("trash", a);
  discard = (a: unknown) => call("discard", a);
  set_key = (a: unknown) => call("set_key", a);
  continue_shot = (a: unknown) => call("continue_shot", stageFiles(a));
  agent = (a: unknown) => call("agent", stageFiles(a));
  outputs = () => call("outputs", {});
  // Captions, like narration, run here: they never touch the Flow Chrome.
  transcribe = transcribeHere;
  caption_preview = captionPreviewHere;
  captions = captionsHere;
  presenter = presenterHere;
  caption_setup = captionSetupHere;

  // Long waits are split up so no single HTTP request outlives fetch's header timeout.
  async wait(a: { job_ids?: string[]; timeout_seconds: number }): Promise<unknown> {
    const deadline = Date.now() + a.timeout_seconds * 1000;
    for (;;) {
      const left = Math.ceil((deadline - Date.now()) / 1000);
      const out = (await call("wait", { ...a, timeout_seconds: Math.max(5, Math.min(120, left)) })) as { finished: boolean };
      if (out.finished || left <= 120) return out;
    }
  }
}
