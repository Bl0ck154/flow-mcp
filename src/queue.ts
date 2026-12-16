import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";

export type JobStatus = "queued" | "running" | "done" | "failed" | "cancelled";

export interface SceneParams {
  prompt: string;
  type: "video" | "image";
  max_credits: number;
  duration?: number;
  resolution?: "360p" | "720p";
  model?: string;
  aspect_ratio?: string;
  variants?: number;
  first_frame?: string;
  first_frame_at?: number;
  last_frame?: string;
  reference_images?: string[];
  chain_from?: string;
  reference_from?: string;
  edit_asset?: string;
  // Title of a video in the Flow project to lengthen with Flow's Extend; `duration` is the seconds to add (3-10).
  extend_asset?: string;
  agent_scenes?: string[];
  // The scene number each agent scene is saved as. A retry of scenes 7 and 12 keeps scene-07 and scene-12; without it
  // the numbers run on from file_stem.
  agent_numbers?: number[];
  // Reference images for an agent batch: attached once as ingredients in the agent composer (absolute paths, uploaded
  // once, or "asset:<title>"), with a short name each, plus which of them every scene uses (names, per scene).
  agent_refs?: { image: string; name: string }[];
  agent_scene_refs?: string[][];
  // Flow asset names of agent_refs after upload, so a retry round re-attaches without uploading again.
  agent_ref_assets?: string[];
  continue_from?: string;
  attach?: string[];
  continue_mode?: "exact" | "likeness";
  retries?: number;
  download_quality?: "original" | "upscaled";
  output_dir: string;
  file_stem: string;
}

export interface Job {
  id: string;
  status: JobStatus;
  params: SceneParams;
  files: string[];
  // Rendering succeeded; retrying the generation would spend credits again.
  rendered?: boolean;
  // Stop local tracking, not Google's already submitted generation.
  cancelRequested?: boolean;
  trackingLost?: boolean;
  attempts: number;
  credits?: number;
  progress?: string;
  note?: string;
  error?: string;
  // Scene numbers a batch still could not make after all its own retries; flow_retry redoes just these.
  failed_scenes?: number[];
  createdAt: string;
  finishedAt?: string;
}

// A runner may finish an exclusive job itself, or return a Finish for the remaining render/download work.
// onRendered releases the generation slot; the job remains running until its final files are saved.
export type Finish = (onRendered: () => void) => Promise<string[]>;
export type JobRunner = (job: Job) => Promise<string[] | Finish>;

const envSeconds = (name: string, fallback: number) => {
  const n = Number(process.env[name]);
  return (Number.isFinite(n) && n >= 0 ? n : fallback) * 1000;
};
// Flow renders several generations at once (press Start generation again and the tiles render side by side), so the
// queue keeps up to MAX_INFLIGHT of them going and leaves a short, randomised gap between two submits. The old rule -
// one at a time, then 25-70 s of rest - made 7 keyframes and 3 clips take about 40 minutes.
// FLOW_MCP_MAX_INFLIGHT=1 brings back one generation at a time.
const GAP_MIN_MS = envSeconds("FLOW_MCP_SUBMIT_GAP_MIN_S", 4);
const GAP_MAX_MS = Math.max(GAP_MIN_MS, envSeconds("FLOW_MCP_SUBMIT_GAP_MAX_S", 9));
export const MAX_INFLIGHT = Math.max(1, Math.floor(Number(process.env.FLOW_MCP_MAX_INFLIGHT) || 4));

// Jobs that leave the project grid (edit view, a saved frame, the agent panel) or need the composer for minutes. They
// start only once nothing else is rendering or downloading. Once their UI work is done, a Finish can release the page.
export const isExclusive = (p: SceneParams) => Boolean(p.continue_from || p.agent_scenes || p.edit_asset || p.extend_asset);

const pathKey = (p: string) => {
  const r = resolve(p);
  return process.platform === "win32" ? r.toLowerCase() : r;
};

export class JobQueue {
  private jobs = new Map<string, Job>();
  private working = false;
  private changingProject = false;
  private externalDownload = false;
  private exclusiveRunning = false;
  private inFlight = 0;
  private watching = new Set<string>();
  private lastSubmit = 0;
  private gapMs = 0;
  private wake: (() => void) | null = null;
  pausedReason: string | null = null;

  constructor(private runner: JobRunner) {}

  add(params: SceneParams): Job {
    if (this.changingProject) throw new Error("Flow is busy with an exclusive browser operation. Wait for it to finish, then retry.");
    const job: Job = {
      id: randomUUID().slice(0, 8),
      status: "queued",
      params,
      files: [],
      attempts: 0,
      createdAt: new Date().toISOString(),
    };
    this.jobs.set(job.id, job);
    this.kick();
    return job;
  }

  get busy(): boolean {
    return this.changingProject || this.externalDownload || this.list().some((j) => j.status === "running");
  }

  // Generations submitted to Flow and still rendering (not waiting for downloads).
  get rendering(): { in_flight: number; max_in_flight: number } {
    return { in_flight: this.inFlight, max_in_flight: MAX_INFLIGHT };
  }

  async changeProject<T>(change: () => Promise<T>): Promise<T> {
    if (this.changingProject || this.externalDownload || this.list().some((job) => job.status === "queued" || job.status === "running")) {
      const pending = this.list().filter((job) => job.status === "queued" || job.status === "running");
      const scenes = pending.map((job) => `${job.params.file_stem} (${job.id}: ${job.progress ?? job.status})`).join(", ");
      throw new Error(`Flow has pending work${scenes ? `: ${scenes}` : ""}. Wait for it to finish before starting an exclusive browser operation. If a normal generation is stuck, flow_cancel can stop local tracking without deleting its media.`);
    }
    this.changingProject = true;
    try {
      return await change();
    } finally {
      this.changingProject = false;
    }
  }

  // One explicit download may run alongside ordinary generations. It shares the download lock in flow.ts.
  // Project/profile switches and jobs which leave the grid still need all downloads to finish first.
  async backgroundDownload<T>(download: () => Promise<T>): Promise<T> {
    if (this.changingProject || this.externalDownload || this.exclusiveRunning) {
      throw new Error("Flow has an exclusive operation or another explicit download running. Wait for it to finish, then retry.");
    }
    this.externalDownload = true;
    try {
      return await download();
    } finally {
      this.externalDownload = false;
      this.kick();
    }
  }

  get(id: string): Job | undefined {
    return this.jobs.get(id);
  }

  list(): Job[] {
    return [...this.jobs.values()];
  }

  // Puts a failed or cancelled job back in line with the same settings and file name.
  retry(id: string): Job | undefined {
    if (this.changingProject) throw new Error("Flow is busy with an exclusive browser operation. Wait for it to finish, then retry.");
    const job = this.jobs.get(id);
    if (job && (job.status === "failed" || job.status === "cancelled") && (job.rendered || job.cancelRequested || job.trackingLost)) {
      throw new Error("This job was submitted to Flow and may already have rendered. Inspect it in Flow or use flow_download; submit a new job explicitly if needed.");
    }
    if (job && (job.status === "failed" || job.status === "cancelled")) {
      job.status = "queued";
      job.error = undefined;
      job.finishedAt = undefined;
      this.kick();
    }
    return job;
  }

  cancel(id: string): Job | undefined {
    const job = this.jobs.get(id);
    if (job && job.status === "queued") {
      job.status = "cancelled";
      job.finishedAt = new Date().toISOString();
      this.kick();
    } else if (job?.status === "running") {
      if (job.cancelRequested) return job;
      if (!this.watching.has(id) || job.rendered || isExclusive(job.params)) {
        throw new Error("This job is submitting, downloading, or using an exclusive editor. It cannot safely be abandoned at this stage.");
      }
      job.cancelRequested = true;
      job.progress = "stopping local tracking";
      job.note = [job.note, "Tracking cancelled by request; Flow may still finish or charge for the submitted generation. No media was deleted."].filter(Boolean).join(" · ");
    }
    return job;
  }

  // The jobs this one needs the output of: the scene it chains from or takes its reference still from, and any job
  // still to make the clip or still named as its first or last frame (a path under that job's output_dir/file_stem).
  private waitsFor(job: Job): Job[] {
    const p = job.params;
    const deps = [p.chain_from, p.reference_from].map((id) => (id ? this.jobs.get(id) : undefined)).filter((j): j is Job => !!j);
    const frames = [p.first_frame, p.last_frame].filter((f): f is string => !!f && !f.startsWith("asset:")).map(pathKey);
    if (frames.length) {
      for (const other of this.jobs.values()) {
        if (other === job || (other.status !== "queued" && other.status !== "running")) continue;
        const stem = pathKey(join(other.params.output_dir, other.params.file_stem));
        if (frames.some((f) => f.startsWith(stem))) deps.push(other);
      }
    }
    return deps.filter((d) => d.status === "queued" || d.status === "running");
  }

  // The next job that may start now, or why none can.
  private next(): { job?: Job; wait?: string } {
    let blocked: string | undefined;
    for (const job of this.list()) {
      if (job.status !== "queued") continue;
      const deps = this.waitsFor(job);
      if (deps.length) {
        blocked ??= `waiting for ${deps.map((d) => d.params.file_stem).join(", ")} before ${job.params.file_stem}`;
        continue;
      }
      // An exclusive job waits for everything in Flow to finish, and holds back the jobs behind it so it cannot starve.
      if (isExclusive(job.params)) {
        const pending = this.externalDownload || this.list().some((j) => j.status === "running");
        return pending ? { wait: `Flow has pending renders or downloads; ${job.params.file_stem} needs the Flow tab to itself` } : { job };
      }
      if (this.inFlight >= MAX_INFLIGHT) return { wait: `${this.inFlight} generations rendering in Flow (max ${MAX_INFLIGHT})` };
      return { job };
    }
    return { wait: blocked };
  }

  private kick(): void {
    this.wake?.();
    void this.work();
  }

  private sleep(ms: number): Promise<void> {
    return new Promise<void>((r) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        r();
      }
      this.wake = done;
    }).then(() => {
      this.wake = null;
    });
  }

  private settle(job: Job, files: string[] | undefined, err?: unknown): void {
    if (job.cancelRequested) {
      job.status = "cancelled";
      job.error = undefined;
    } else if (files) {
      job.files = files;
      job.status = "done";
      job.error = undefined;
    } else {
      job.error = err instanceof Error ? err.message : String(err);
      // Failed tiles are already retried inside Flow (its own Retry button); only an agent that produced nothing
      // is re-queued here. Timeouts are never retried automatically: they may still have spent credits.
      const retryable = /agent finished without creating/i.test(job.error);
      job.status = retryable && job.attempts <= (job.params.retries ?? 1) ? "queued" : "failed";
    }
    job.progress = undefined;
    job.finishedAt = new Date().toISOString();
  }

  private async work(): Promise<void> {
    if (this.working) return;
    this.working = true;
    try {
      for (;;) {
        const { job, wait } = this.next();
        if (!job) {
          this.pausedReason = wait ?? null;
          if (!wait) return;
          // Woken by a job finishing, a new job or a cancel; the timeout is only a safety net.
          await this.sleep(30_000);
          continue;
        }
        const remaining = this.lastSubmit + this.gapMs - Date.now();
        if (remaining > 0) {
          this.pausedReason = `pacing: next submit in ${Math.ceil(remaining / 1000)}s`;
          await this.sleep(remaining);
          continue;
        }
        this.pausedReason = null;
        job.status = "running";
        job.attempts++;
        let result: string[] | Finish;
        this.exclusiveRunning = isExclusive(job.params);
        try {
          result = await this.runner(job);
        } catch (err) {
          this.settle(job, undefined, err);
          this.markSubmit();
          continue;
        } finally {
          this.exclusiveRunning = false;
        }
        this.markSubmit();
        if (Array.isArray(result)) {
          this.settle(job, result);
          continue;
        }
        this.inFlight++;
        this.watching.add(job.id);
        job.progress ??= "rendering in Flow";
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          this.inFlight--;
          this.kick();
        };
        result(() => {
          job.rendered = true;
          release();
        })
          .then(
            (files) => this.settle(job, files),
            (err) => this.settle(job, undefined, err),
          )
          .finally(() => {
            this.watching.delete(job.id);
            release();
            // An exclusive or dependent job may have been waiting for the actual file.
            this.kick();
          });
      }
    } finally {
      this.working = false;
      this.pausedReason = null;
    }
  }

  private markSubmit(): void {
    this.lastSubmit = Date.now();
    this.gapMs = GAP_MIN_MS + Math.random() * (GAP_MAX_MS - GAP_MIN_MS);
  }
}
