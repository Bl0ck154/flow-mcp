// No browser or credits: simulate a slow download after rendering completes.
import assert from "node:assert/strict";
process.env.FLOW_MCP_MAX_INFLIGHT = "1";
process.env.FLOW_MCP_SUBMIT_GAP_MIN_S = "0";
process.env.FLOW_MCP_SUBMIT_GAP_MAX_S = "0";
const { JobQueue } = await import("../dist/queue.js");
const gates = new Map();
const queue = new JobQueue(async (job) => async (rendered) => {
  rendered();
  return new Promise((resolve, reject) => gates.set(job.id, { resolve, reject }));
});
const params = { prompt: "test", type: "video", max_credits: 0, output_dir: "/tmp/flow-test", download_quality: "upscaled" };
const until = async (check) => {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("Queue did not reach expected state");
};
const first = queue.add({ ...params, file_stem: "scene-01" });
const second = queue.add({ ...params, file_stem: "scene-02" });
await until(() => gates.has(first.id) && gates.has(second.id));
assert.equal(first.status, "running");
assert.equal(second.status, "running");
assert.equal(queue.rendering.in_flight, 0);
gates.get(first.id).reject(new Error("Upscale timed out"));
gates.get(second.id).resolve(["scene-02.mp4"]);
await until(() => first.status === "failed" && second.status === "done");
assert.throws(() => queue.retry(first.id), /already rendered/);
assert.equal(queue.rendering.in_flight, 0);
console.log("PASS: pending downloads release generation capacity and cannot trigger paid regeneration.");
