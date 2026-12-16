// Browser-free regressions for a Flow tab which was moved away from its project grid.
import assert from "node:assert/strict";
import { test } from "node:test";
process.env.FLOW_MCP_MAX_INFLIGHT = "1";
process.env.FLOW_MCP_SUBMIT_GAP_MIN_S = "0";
process.env.FLOW_MCP_SUBMIT_GAP_MAX_S = "0";
const { JobQueue } = await import("../dist/queue.js");
const { slotInternals: { restoreTrackingGrid, checkTrackingCancelled } } = await import("../dist/flow.js");
const root = "https://flow.google.com/project/11111111-2222-3333-4444-555555555555";
function fixture(url) {
  const calls = [];
  const page = { url: () => url, goto: async (target) => { calls.push("goto"); url = target; } };
  const ensure = async () => { calls.push("ensure"); url = root; };
  return { page, calls, ensure };
}
test("a watcher restores the grid from a character or scene page", async () => {
  for (const view of ["/character", "/scene/abc", "/edit/abc"]) {
    const { page, calls, ensure } = fixture(root + view);
    await restoreTrackingGrid(page, root, false, ensure);
    assert.deepEqual(calls, ["ensure"]);
    assert.equal(page.url(), root);
  }
});
test("a watcher restores the original project from the Flow home page", async () => {
  const { page, calls, ensure } = fixture("https://flow.google.com/");
  await restoreTrackingGrid(page, root, false, ensure);
  assert.deepEqual(calls, ["goto", "ensure"]);
});
test("a healthy grid is not disturbed; a blind grid can be explicitly refreshed", async () => {
  const { page, calls, ensure } = fixture(root + "?hl=en");
  await restoreTrackingGrid(page, root, false, ensure);
  assert.deepEqual(calls, []);
  await restoreTrackingGrid(page, root, true, ensure);
  assert.deepEqual(calls, ["ensure"]);
});
test("a different project is never read as the current job's grid", async () => {
  const { page, calls, ensure } = fixture(root.replace("11111111", "22222222"));
  await assert.rejects(restoreTrackingGrid(page, root, false, ensure), /different project/);
  assert.deepEqual(calls, []);
});
test("stopping an ordinary stuck watcher releases exclusive operations without paid retry", async () => {
  let watching = false;
  const queue = new JobQueue(async (job) => async () => {
    watching = true;
    while (!job.cancelRequested) await new Promise((r) => setTimeout(r, 10));
    checkTrackingCancelled(job);
    return [];
  });
  const job = queue.add({ prompt: "bad take", type: "video", max_credits: 0, output_dir: "/tmp/flow-test", file_stem: "S04-03" });
  for (let n = 0; !watching && n < 100; n++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(watching);
  await assert.rejects(queue.changeProject(async () => {}), /S04-03.*flow_cancel/);
  queue.cancel(job.id);
  for (let n = 0; job.status === "running" && n < 100; n++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(job.status, "cancelled");
  assert.equal(queue.rendering.in_flight, 0);
  assert.equal(await queue.changeProject(async () => "character created"), "character created");
  assert.throws(() => queue.retry(job.id), /tracking was abandoned/);
});
