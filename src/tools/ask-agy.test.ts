import { test } from "node:test";
import assert from "node:assert/strict";
import { askAgyTool } from "./ask-agy.tool.js";
import {
  getOrCreateSession,
  setConversationId,
  clearAllSessions,
} from "../utils/sessionStorage.js";

const UUID = "33333333-3333-3333-3333-333333333333";

async function dryRunArgv(workingDir: string): Promise<string> {
  const out = await askAgyTool.execute({
    prompt: "hi",
    sessionId: "work",
    workingDir,
    dryRun: true,
  });
  return typeof out === "string" ? out : JSON.stringify(out);
}

test("a sessionId reused in another repo does not pass --conversation", async () => {
  const { mkdtempSync, realpathSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const other = realpathSync(mkdtempSync(join(tmpdir(), "agy-ask-")));
  clearAllSessions();
  try {
    setConversationId(getOrCreateSession(other, "work").sessionId, UUID);

    // Same workspace: the conversation is resumed (control).
    assert.match(await dryRunArgv(other), new RegExp(UUID));

    // Another repo with the same sessionId: a fresh conversation.
    setConversationId(getOrCreateSession(other, "work").sessionId, UUID);
    const argv = await dryRunArgv(process.cwd());
    assert.doesNotMatch(argv, new RegExp(UUID));
    assert.doesNotMatch(argv, /--conversation/);
  } finally {
    clearAllSessions();
  }
});

test("background defaults off and dryRun resolves the foreground argv", async () => {
  const out = (await askAgyTool.execute({
    prompt: "hi",
    workingDir: process.cwd(),
    dryRun: true,
  })) as string;
  assert.match(out, /-p/);
  assert.doesNotMatch(out, /--dangerously-skip-permissions/);
});

test("AGY_MCP_DEFAULT_SKIP_PERMISSIONS adds the flag for foreground runs", async () => {
  const saved = process.env.AGY_MCP_DEFAULT_SKIP_PERMISSIONS;
  process.env.AGY_MCP_DEFAULT_SKIP_PERMISSIONS = "true";
  try {
    const out = (await askAgyTool.execute({
      prompt: "hi",
      workingDir: process.cwd(),
      dryRun: true,
    })) as string;
    assert.match(out, /--dangerously-skip-permissions/);
  } finally {
    if (saved === undefined)
      delete process.env.AGY_MCP_DEFAULT_SKIP_PERMISSIONS;
    else process.env.AGY_MCP_DEFAULT_SKIP_PERMISSIONS = saved;
  }
});

test("an explicit mode still suppresses the env skip-permissions default", async () => {
  const saved = process.env.AGY_MCP_DEFAULT_SKIP_PERMISSIONS;
  process.env.AGY_MCP_DEFAULT_SKIP_PERMISSIONS = "true";
  try {
    const out = (await askAgyTool.execute({
      prompt: "hi",
      mode: "plan",
      workingDir: process.cwd(),
      dryRun: true,
    })) as string;
    assert.doesNotMatch(out, /--dangerously-skip-permissions/);
  } finally {
    if (saved === undefined)
      delete process.env.AGY_MCP_DEFAULT_SKIP_PERMISSIONS;
    else process.env.AGY_MCP_DEFAULT_SKIP_PERMISSIONS = saved;
  }
});

test("background mode rejects mode plan + skipPermissions before spawning", async () => {
  const r = (await askAgyTool.execute({
    prompt: "x",
    background: true,
    mode: "plan",
    skipPermissions: true,
    workingDir: process.cwd(),
  })) as any;
  assert.equal(r.isError, true);
  assert.match(r.text, /mode "plan" cannot be combined/);
});

test("background dryRun with mode plan omits --dangerously-skip-permissions", async () => {
  const out = (await askAgyTool.execute({
    prompt: "hi",
    mode: "plan",
    workingDir: process.cwd(),
    background: true,
    dryRun: true,
  })) as string;
  assert.match(out, /stream-json/);
  assert.doesNotMatch(out, /--dangerously-skip-permissions/);
});

test("AGY_MCP_DEFAULT_BACKGROUND makes dryRun preview a background argv", async () => {
  const saved = process.env.AGY_MCP_DEFAULT_BACKGROUND;
  process.env.AGY_MCP_DEFAULT_BACKGROUND = "true";
  try {
    const out = (await askAgyTool.execute({
      prompt: "hi",
      workingDir: process.cwd(),
      dryRun: true,
    })) as string;
    assert.match(out, /stream-json/);
    assert.match(out, /--dangerously-skip-permissions/);
  } finally {
    if (saved === undefined) delete process.env.AGY_MCP_DEFAULT_BACKGROUND;
    else process.env.AGY_MCP_DEFAULT_BACKGROUND = saved;
  }
});
