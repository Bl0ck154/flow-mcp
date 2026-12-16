// Runs with the upstream npm test suite; no Google sign-in, Chrome, network or credits.
import assert from "node:assert/strict";
import { test } from "node:test";
process.env.FLOW_MCP_MAX_INFLIGHT = "1";
process.env.FLOW_MCP_SUBMIT_GAP_MIN_S = "0";
process.env.FLOW_MCP_SUBMIT_GAP_MAX_S = "0";
const { JobQueue } = await import("../dist/queue.js");
const { downloadInternals: { splitDownload, withPage } } = await import("../dist/flow.js");
const params = { prompt: "test", type: "video", max_credits: 0, output_dir: "/tmp/flow-test", download_quality: "upscaled" };
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const until = async (check) => {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("Queue did not reach expected state");
};

test("render slots are released before upscale, but dependent jobs wait for the local file", async () => {
  const gates = new Map();
  const queue = new JobQueue(async (job) => async (rendered) => {
    const gate = deferred();
    gates.set(job.id, gate);
    rendered();
    return gate.promise;
  });
  const first = queue.add({ ...params, file_stem: "scene-01" });
  const chained = queue.add({ ...params, file_stem: "scene-02", chain_from: first.id });
  const independent = queue.add({ ...params, file_stem: "scene-03" });
  await until(() => gates.has(first.id) && gates.has(independent.id));
  assert.equal(first.status, "running");
  assert.equal(independent.status, "running");
  assert.equal(chained.status, "queued");
  assert.equal(queue.rendering.in_flight, 0);
  gates.get(first.id).resolve(["scene-01.mp4"]);
  await until(() => gates.has(chained.id));
  gates.get(chained.id).resolve(["scene-02.mp4"]);
  gates.get(independent.id).reject(new Error("Upscale timed out"));
  await until(() => chained.status === "done" && independent.status === "failed");
  assert.throws(() => queue.retry(independent.id), /already rendered/);
  assert.equal(queue.rendering.in_flight, 0);
});

test("a manual download permits generation but protects exclusive operations", async () => {
  const manual = deferred();
  const queue = new JobQueue(async () => ["scene.mp4"]);
  const pending = queue.backgroundDownload(() => manual.promise);
  const normal = queue.add({ ...params, file_stem: "normal" });
  const exclusive = queue.add({ ...params, file_stem: "edit", edit_asset: "clip" });
  await until(() => normal.status === "done");
  assert.equal(exclusive.status, "queued");
  await assert.rejects(queue.changeProject(async () => {}), /pending work/);
  manual.resolve();
  await pending;
  await until(() => exclusive.status === "done");
});

test("an exclusive video job can defer its upscale and release the generation slot", async () => {
  const download = deferred();
  const queue = new JobQueue(async (job) => job.params.edit_asset
    ? async (rendered) => { rendered(); return download.promise; }
    : ["next.mp4"]);
  const edit = queue.add({ ...params, file_stem: "edit", edit_asset: "clip" });
  const next = queue.add({ ...params, file_stem: "next" });
  await until(() => next.status === "done");
  assert.equal(edit.status, "running");
  download.resolve(["edit.mp4"]);
  await until(() => edit.status === "done");
});

test("file waits release page lock and the serial lock survives a rejected finish", async () => {
  const firstStarted = deferred(), firstFile = deferred();
  const events = [];
  const first = splitDownload(async () => { events.push("start1"); return 1; }, async () => {
    firstStarted.resolve();
    return firstFile.promise;
  });
  const firstFailed = assert.rejects(first, /timeout/);
  await firstStarted.promise;
  const second = splitDownload(async () => { events.push("start2"); return 2; }, async (n) => n);
  await withPage(async () => { events.push("new generation"); });
  assert.deepEqual(events, ["start1", "new generation"]);
  firstFile.reject(new Error("timeout"));
  await firstFailed;
  assert.equal(await second, 2);
  assert.deepEqual(events, ["start1", "new generation", "start2"]);
});
