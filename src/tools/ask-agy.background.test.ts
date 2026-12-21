import { test, after } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// bgTaskManager computes ~/.agy-mcp/bg at import time: point HOME at a
// scratch dir before loading the tool modules.
const home = realpathSync(mkdtempSync(join(tmpdir(), "agy-ask-bg-home-")));
const bin = realpathSync(mkdtempSync(join(tmpdir(), "agy-ask-bg-bin-")));
const work = realpathSync(mkdtempSync(join(tmpdir(), "agy-ask-bg-work-")));
const argvFile = join(home, "argv.txt");
process.env.HOME = home;

const fakeAgy = join(bin, "agy");
writeFileSync(
  fakeAgy,
  `#!/bin/sh
printf '%s\\n' "$@" > "${argvFile}"
echo '{"event":"init","conversation_id":"22222222-3333-4444-5555-666666666666"}'
echo '{"event":"result","result":{"conversation_id":"22222222-3333-4444-5555-666666666666","status":"SUCCESS","response":"BG OK"}}'
`,
);
chmodSync(fakeAgy, 0o755);
const oldPath = process.env.PATH;
process.env.PATH = `${bin}:${oldPath ?? ""}`;

const { askAgyTool } = await import("./ask-agy.tool.js");
const { getBgTask } = await import("../utils/bgTaskManager.js");
const { getOrCreateSession, getSession, clearAllSessions } =
  await import("../utils/sessionStorage.js");

after(() => {
  process.env.PATH = oldPath;
  clearAllSessions();
  rmSync(home, { recursive: true, force: true });
  rmSync(bin, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
});

async function waitForConversation(taskId: string): Promise<string> {
  for (let i = 0; i < 50; i++) {
    const meta = getBgTask(taskId);
    if (meta?.state !== "running" && meta?.conversationId) {
      return meta.conversationId;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("background task did not finish");
}

test(
  "background ask returns a taskId and the next turn resumes its conversation",
  { skip: process.platform === "win32" },
  async () => {
    clearAllSessions();
    getOrCreateSession(work, "work");
    try {
      const started = (await askAgyTool.execute({
        prompt: "hi",
        sessionId: "work",
        workingDir: work,
        background: true,
        responseMode: "full",
      })) as any;
      assert.equal(started.isError, undefined);
      const taskId = started.structuredContent.task.taskId;
      assert.match(taskId, /^[a-f0-9]{12}$/);
      assert.equal(getSession("work")?.pendingBgTaskId, taskId);

      const conversationId = await waitForConversation(taskId);
      assert.equal(conversationId, "22222222-3333-4444-5555-666666666666");

      const argv = readFileSync(argvFile, "utf8");
      assert.match(argv, /--output-format\nstream-json/);
      assert.match(argv, /--dangerously-skip-permissions/);

      const next = (await askAgyTool.execute({
        prompt: "again",
        sessionId: "work",
        workingDir: work,
        dryRun: true,
      })) as string;
      assert.match(next, new RegExp(conversationId));
      assert.equal(getSession("work")?.pendingBgTaskId, "");
    } finally {
      clearAllSessions();
    }
  },
);

test(
  "background ask with mode plan does not add --dangerously-skip-permissions",
  { skip: process.platform === "win32" },
  async () => {
    clearAllSessions();
    getOrCreateSession(work, "plan-work");
    try {
      const started = (await askAgyTool.execute({
        prompt: "hi",
        sessionId: "plan-work",
        workingDir: work,
        background: true,
        mode: "plan",
        responseMode: "full",
      })) as any;
      const taskId = started.structuredContent.task.taskId;
      await waitForConversation(taskId);
      const argv = readFileSync(argvFile, "utf8");
      assert.doesNotMatch(argv, /--dangerously-skip-permissions/);
    } finally {
      clearAllSessions();
    }
  },
);
