import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";

const TOOL_NAMES = new Map([["write_file", "Write"], ["edit_file", "Edit"], ["run_command", "Bash"]]);

function userRequest(text) {
  if (typeof text !== "string") return "";
  const wrapped = /^<USER_REQUEST>\s*\r?\n([\s\S]*?)\r?\n<\/USER_REQUEST>(?=\s*<|\s*$)/.exec(text);
  return (wrapped?.[1] ?? text).trim();
}

async function transcriptTurn(file, lastStep) {
  if (typeof file !== "string" || !isAbsolute(file)) return;
  const handle = await open(file, "r").catch(() => undefined);
  if (!handle) return;
  try {
    let turn;
    for await (const line of handle.readLines()) {
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      const index = row?.step_index;
      if (!Number.isSafeInteger(index) || index < 0) continue;
      if (index > lastStep) break;
      if (row.source === "USER_EXPLICIT" && row.type === "USER_INPUT") {
        turn = { id: `${index}:${row.created_at ?? ""}`, prompt: userRequest(row.content), outcome: "" };
      } else if (turn && row.source === "MODEL" && row.type === "PLANNER_RESPONSE" && typeof row.content === "string") {
        if (row.content.trim()) turn.outcome = row.content;
      }
    }
    return turn;
  } finally {
    await handle.close();
  }
}

export async function agyLogInput(input) {
  const { hookEventName: event, conversationId, rootConversationId, error, toolCall } = input;
  if (typeof conversationId !== "string" || !conversationId || rootConversationId !== conversationId) return;
  if (event === "Stop") {
    if (!input.fullyIdle || error || input.terminationReason !== "NO_TOOL_CALL") return;
  } else {
    if (event !== "PreToolUse" && event !== "PostToolUse") return;
    if (error || !TOOL_NAMES.has(toolCall?.name) || !Number.isSafeInteger(input.stepIdx)) return;
  }

  // Asynchronous tools can finish after the next prompt. Find the turn that owns their step.
  const turn = await transcriptTurn(input.transcriptPath, event === "Stop" ? Infinity : input.stepIdx);
  if (!turn?.prompt || (event === "Stop" && !turn.outcome)) return;
  return {
    hook_event_name: event,
    session_id: `agy:${conversationId}`,
    agy_turn_id: turn.id,
    agy_tool_call_id: toolCall?.id,
    cwd: input.cwd,
    prompt: turn.prompt,
    last_assistant_message: turn.outcome,
    tool_name: TOOL_NAMES.get(toolCall?.name),
    tool_input: { file_path: toolCall?.args?.Path, command: toolCall?.args?.CommandLine },
  };
}
