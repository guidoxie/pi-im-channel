import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TaskQueue } from "../src/runtime/task-queue.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("TaskQueue", () => {
  it("executes tasks within the same session strictly serially", async () => {
    const queue = new TaskQueue({ maxConcurrency: 3 });
    const events: string[] = [];

    const t1 = queue.enqueue("bot1", "bot1:chat1", async () => {
      events.push("start:1");
      await sleep(30);
      events.push("end:1");
      return 1;
    });
    const t2 = queue.enqueue("bot1", "bot1:chat1", async () => {
      events.push("start:2");
      await sleep(10);
      events.push("end:2");
      return 2;
    });

    assert.equal(t1.queuedBehindWork, false);
    assert.equal(t2.queuedBehindWork, true);

    const results = await Promise.all([t1.promise, t2.promise]);
    assert.deepEqual(results, [1, 2]);
    assert.deepEqual(events, ["start:1", "end:1", "start:2", "end:2"]);
  });

  it("enforces global max concurrency across different sessions", async () => {
    const queue = new TaskQueue({ maxConcurrency: 2 });
    let activeNow = 0;
    let maxActiveObserved = 0;

    const tasks = [1, 2, 3, 4].map((idx) =>
      queue.enqueue("bot1", `bot1:chat${idx}`, async () => {
        activeNow += 1;
        maxActiveObserved = Math.max(maxActiveObserved, activeNow);
        await sleep(25);
        activeNow -= 1;
        return idx;
      }).promise
    );

    const out = await Promise.all(tasks);
    assert.deepEqual(out, [1, 2, 3, 4]);
    assert.equal(maxActiveObserved, 2);
    assert.deepEqual(queue.getBotStats("bot1"), { activeTasks: 0, queuedTasks: 0 });
  });

  it("isolates exceptions so subsequent tasks continue running", async () => {
    const queue = new TaskQueue({ maxConcurrency: 2 });

    const failing = queue.enqueue("bot1", "bot1:chat1", async () => {
      throw new Error("boom");
    }).promise;

    const succeeding = queue.enqueue("bot1", "bot1:chat1", async () => {
      return "recovered";
    }).promise;

    await assert.rejects(failing, /boom/);
    assert.equal(await succeeding, "recovered");
    assert.deepEqual(queue.getGlobalStats(), { active: 0, queued: 0, maxConcurrency: 2 });
  });

  it("serializes tasks sharing extraLockKeys across different bots and tracks isKeyBusy", async () => {
    const queue = new TaskQueue({ maxConcurrency: 3 });
    const events: string[] = [];
    const sharedSessionLock = "session:/workspace::s-shared";

    assert.equal(queue.isKeyBusy(sharedSessionLock), false);

    const t1 = queue.enqueue(
      "botA",
      "botA:chatA",
      async () => {
        events.push("botA:start");
        await sleep(30);
        events.push("botA:end");
        return "A";
      },
      [sharedSessionLock]
    );

    assert.equal(queue.isKeyBusy("botA:chatA"), true);
    assert.equal(queue.isKeyBusy(sharedSessionLock), true);

    const t2 = queue.enqueue(
      "botB",
      "botB:chatB",
      async () => {
        events.push("botB:start");
        await sleep(10);
        events.push("botB:end");
        return "B";
      },
      [sharedSessionLock]
    );

    assert.equal(t2.queuedBehindWork, true);
    assert.equal(queue.isKeyBusy("botB:chatB"), true);

    const res = await Promise.all([t1.promise, t2.promise]);
    assert.deepEqual(res, ["A", "B"]);
    assert.deepEqual(events, ["botA:start", "botA:end", "botB:start", "botB:end"]);
    assert.equal(queue.isKeyBusy(sharedSessionLock), false);
    assert.equal(queue.isKeyBusy("botA:chatA"), false);
    assert.equal(queue.isKeyBusy("botB:chatB"), false);
  });
});
