import { z } from "zod";
import { UnifiedTool, toolError } from "./registry.js";
import { executeAgy } from "../utils/agyExecutor.js";
import {
  formatAgyResponseForMCP,
  ResponseMode,
} from "../utils/outputParser.js";
import { CLI, MODELS, ERROR_MESSAGES } from "../constants.js";
import { createAgyError, formatErrorForUser } from "../utils/errorTypes.js";
import {
  getOrCreateSession,
  saveSession,
  getConversationId,
  setConversationId,
  deleteSession,
  withSessionLock,
} from "../utils/sessionStorage.js";
import { resolveWorkingDirectory } from "../utils/workingDirResolver.js";
import { getBgTask, startBgTask } from "../utils/bgTaskManager.js";
import {
  defaultAskBackground,
  resolveAskSkipPermissions,
} from "../utils/askDefaults.js";
import {
  AgyCommandBuilder,
  defaultSkipPermissions,
} from "../utils/agyCommandBuilder.js";
import { effortSchema, modeSchema } from "./sharedSchemas.js";

const askAgyArgsSchema = z.object({
  prompt: z
    .string()
    .min(1)
    .describe(
      "Task or question. Reference files by path — agy reads them with its own tools.",
    ),
  model: z
    .string()
    .optional()
    .describe(
      `Optional model override (ID or display label from \`agy models\`). Known: ${Object.values(
        MODELS,
      ).join(", ")}. If omitted, uses your Antigravity CLI default.`,
    ),
  effort: effortSchema,
  mode: modeSchema,
  skipPermissions: z
    .boolean()
    .optional()
    .describe(
      "⚠️ --dangerously-skip-permissions: auto-approve all tool permission requests.",
    ),
  sandbox: z
    .boolean()
    .optional()
    .describe("--sandbox: run with terminal restrictions enabled."),
  cd: z.string().optional().describe("Working directory"),
  workingDir: z
    .string()
    .optional()
    .describe("Working directory for execution (alias of cd)"),
  addDirs: z
    .array(z.string())
    .optional()
    .describe("Additional workspace directories (--add-dir, repeatable)."),
  // Session management
  sessionId: z
    .string()
    .optional()
    .describe(
      "Internal session ID for conversation continuity (workspace-isolated).",
    ),
  conversationId: z
    .string()
    .optional()
    .describe(
      "Native Antigravity conversation ID to resume (--conversation). Overrides sessionId lookup.",
    ),
  resetSession: z
    .boolean()
    .optional()
    .describe(
      "Clear session context before execution. Starts fresh conversation.",
    ),
  continueLatest: z
    .boolean()
    .optional()
    .describe("Use --continue to resume the most recent conversation."),
  // Output shaping
  timeout: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Maximum execution time in milliseconds (default 600000)"),
  responseMode: z
    .enum(["clean", "full"])
    .default("clean")
    .describe(
      'Response verbosity: "clean" returns only the final answer (default), "full" includes the stderr execution log.',
    ),
  dryRun: z
    .boolean()
    .optional()
    .default(false)
    .describe("Return the resolved CLI argv as JSON without spawning agy."),
  background: z
    .boolean()
    .optional()
    .describe(
      "Run as a detached background task and return a taskId immediately; poll with bg-antigravity action=status/tail. Defaults to AGY_MCP_DEFAULT_BACKGROUND (unset: false).",
    ),
});

export const askAgyTool: UnifiedTool = {
  name: "ask-antigravity",
  description:
    "Execute Google Antigravity CLI (agy) in print mode with model selection, conversation resume, and workspace controls.",
  zodSchema: askAgyArgsSchema,
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: true,
  },
  prompt: {
    description:
      "Execute Antigravity CLI in print mode with optional session continuity",
  },
  category: "utility",
  execute: async (args, onProgress) => {
    const {
      prompt,
      model,
      effort,
      mode,
      skipPermissions,
      sandbox,
      cd,
      workingDir,
      addDirs,
      sessionId,
      conversationId: explicitConversationId,
      resetSession,
      continueLatest,
      timeout,
      responseMode,
      dryRun,
      background,
    } = args;

    if (!prompt?.trim()) {
      throw new Error(ERROR_MESSAGES.NO_PROMPT_PROVIDED);
    }

    const useBackground =
      (background as boolean | undefined) ?? defaultAskBackground();
    // Undefined here means neither the caller nor an env default chose a
    // value: foreground treats that as false, while startBgTask falls back to
    // defaultSkipPermissions(mode) like the other background tools.
    const resolvedSkipPermissions = resolveAskSkipPermissions(
      skipPermissions as boolean | undefined,
      mode as string | undefined,
    );

    // Serialize calls that share a sessionId so each one observes the
    // conversation ID written by the previous call (preserves resume across
    // concurrent MCP requests).
    return withSessionLock(sessionId as string | undefined, async () => {
      let conversationId = explicitConversationId as string | undefined;
      let activeSessionId: string | undefined;

      if (sessionId) {
        if (resetSession) deleteSession(sessionId as string);
        activeSessionId = sessionId as string;
      }

      const resolvedWorkingDir = resolveWorkingDirectory({
        workingDir: (workingDir || cd) as string,
        prompt: prompt as string,
      });

      // Look the conversation up only after getOrCreateSession has checked the
      // workspace: a sessionId reused in another repo gets a fresh session, and
      // reading its conversation ID earlier would resume the other repo's chat.
      const session = activeSessionId
        ? resolvedWorkingDir
          ? getOrCreateSession(resolvedWorkingDir, activeSessionId)
          : null
        : null;
      if (activeSessionId && session) {
        activeSessionId = session.sessionId;
        conversationId ??= session.conversationId;
      } else if (activeSessionId) {
        conversationId ??= getConversationId(activeSessionId);
      }

      // A previous background ask wrote its conversation ID after returning.
      // Pick it up now so this turn resumes the same conversation.
      const pendingTaskId = session?.pendingBgTaskId;
      if (pendingTaskId && !conversationId) {
        const pending = getBgTask(pendingTaskId);
        if (pending?.state === "running") {
          // Reconciling a running task does not lift its conversation ID yet,
          // and resuming the same native conversation while the detached run
          // is still writing to it would fork the session. Make the caller
          // wait instead of silently starting a fresh conversation.
          return toolError(
            `⏳ Previous background task ${pendingTaskId} is still running; poll with bg-antigravity action=status taskId=${pendingTaskId} before continuing this session.`,
          );
        }
        if (pending?.conversationId) {
          conversationId = pending.conversationId;
          setConversationId(activeSessionId!, pending.conversationId);
          saveSession({ sessionId: activeSessionId!, pendingBgTaskId: "" });
        } else {
          // The task is gone (or failed before writing an ID): stop blocking
          // on it so the session can continue with a fresh conversation.
          saveSession({ sessionId: activeSessionId!, pendingBgTaskId: "" });
        }
      }

      if (useBackground) {
        try {
          if (dryRun) {
            // Preview the argv a background run would actually spawn: the
            // background permission default applies and stdout is stream-json.
            const builder = new AgyCommandBuilder();
            const { args, tempFiles } = await builder.build(prompt as string, {
              model: model as string,
              effort: effort as string | undefined,
              mode: mode as string | undefined,
              skipPermissions:
                resolvedSkipPermissions ??
                defaultSkipPermissions(mode as string | undefined),
              sandbox: Boolean(sandbox),
              cd: cd as string,
              workingDir: resolvedWorkingDir,
              addDirs: addDirs as string[] | undefined,
              conversationId,
              continueLatest: Boolean(continueLatest),
              timeoutMs: timeout as number | undefined,
              outputFormat: "stream-json",
            });
            for (const tf of tempFiles) AgyCommandBuilder.cleanupTempFile(tf);
            return JSON.stringify([CLI.COMMANDS.AGY, ...args]);
          }

          const meta = await startBgTask(prompt as string, {
            model: model as string,
            effort: effort as string | undefined,
            mode: mode as string | undefined,
            skipPermissions: resolvedSkipPermissions,
            sandbox: Boolean(sandbox),
            cd: cd as string,
            workingDir: resolvedWorkingDir,
            addDirs: addDirs as string[] | undefined,
            conversationId,
            continueLatest: Boolean(continueLatest),
            timeoutMs: timeout as number | undefined,
            structuredOutput: true,
            label: activeSessionId,
          });
          if (activeSessionId) {
            saveSession({
              sessionId: activeSessionId,
              lastPrompt: prompt as string,
              lastResponse: "",
              model: model as string,
              workingDir: resolvedWorkingDir,
              // startBgTask returns before the CLI has written its
              // conversation ID; the next turn looks it up from this task's
              // metadata instead of starting a fresh chat.
              pendingBgTaskId: meta.taskId,
            });
          }
          if (responseMode === "full") {
            return {
              text: `✅ Background task started\n\ntaskId: ${meta.taskId}\npid: ${meta.pid}\nworkingDir: ${meta.workingDir ?? "(default)"}\nconversationId: ${meta.conversationId ?? "(pending)"}\n\nPoll with:  bg-antigravity action=status taskId=${meta.taskId}\nTail logs:  bg-antigravity action=tail taskId=${meta.taskId}\nStop:       bg-antigravity action=stop taskId=${meta.taskId}`,
              structuredContent: {
                task: {
                  taskId: meta.taskId,
                  state: meta.state,
                  pid: meta.pid,
                  label: meta.label,
                  model: meta.model,
                  workingDir: meta.workingDir,
                  conversationId: meta.conversationId,
                  startedAt: new Date(meta.startedAt).toISOString(),
                  promptPreview: meta.prompt,
                },
              },
            };
          }
          return `✅ Background task started\n\ntaskId: ${meta.taskId}\npid: ${meta.pid}\nworkingDir: ${meta.workingDir ?? "(default)"}\n\nPoll with:  bg-antigravity action=status taskId=${meta.taskId}\nTail logs:  bg-antigravity action=tail taskId=${meta.taskId}\nStop:       bg-antigravity action=stop taskId=${meta.taskId}`;
        } catch (error) {
          const agyErr = createAgyError(
            error instanceof Error ? error : String(error),
            {
              sessionId: activeSessionId,
              model: model as string,
              workingDir: resolvedWorkingDir,
            },
          );
          return toolError(`❌ ${formatErrorForUser(agyErr)}`);
        }
      }

      try {
        const result = await executeAgy(
          prompt as string,
          {
            model: model as string,
            effort: effort as string | undefined,
            mode: mode as string | undefined,
            skipPermissions: resolvedSkipPermissions ?? false,
            sandbox: Boolean(sandbox),
            cd: cd as string,
            workingDir: resolvedWorkingDir,
            addDirs: addDirs as string[] | undefined,
            conversationId,
            continueLatest: Boolean(continueLatest),
            timeout: timeout as number | undefined,
            dryRun: Boolean(dryRun),
          },
          onProgress,
        );

        // agy 1.0.x replayed the previous answer on resume; 1.1.14+ does
        // not, and stripping a "replayed" prefix could eat the start of a
        // genuine answer, so the output is used verbatim.
        const outputText = result.output;

        if (activeSessionId) {
          if (result.conversationId) {
            setConversationId(activeSessionId, result.conversationId);
          }
          saveSession({
            sessionId: activeSessionId,
            lastPrompt: prompt as string,
            lastResponse: outputText.substring(0, 1000),
            model: model as string,
            workingDir: resolvedWorkingDir,
            pendingBgTaskId: "",
          });
        }

        return formatAgyResponseForMCP(
          outputText,
          result.stderr,
          (responseMode as ResponseMode) || "clean",
        );
      } catch (error) {
        const agyErr = createAgyError(
          error instanceof Error ? error : String(error),
          {
            sessionId: activeSessionId,
            model: model as string,
            workingDir: resolvedWorkingDir,
          },
        );
        return toolError(`❌ ${formatErrorForUser(agyErr)}`);
      }
    });
  },
};
