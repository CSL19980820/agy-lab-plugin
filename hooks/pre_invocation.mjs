import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MENTION_RE = /(?:^|[^\w.-])(@agy-lab|\/agy-lab|@agylab|\/agylab)\b/i;

export function evaluatePreInvocation(input) {
  const invocationNum = input?.invocationNum;
  const isFirstInvocation =
    invocationNum === undefined ||
    invocationNum === null ||
    (typeof invocationNum === "number" && invocationNum <= 1);

  const lastUserInput = typeof input?.lastUserInput === "string" ? input.lastUserInput : "";
  if (!isFirstInvocation || !MENTION_RE.test(lastUserInput)) {
    return {};
  }

  const cwd =
    (typeof input?.cwd === "string" && input.cwd) ||
    (Array.isArray(input?.workspacePaths) && typeof input.workspacePaths[0] === "string"
      ? input.workspacePaths[0]
      : "");
  const conversationId = typeof input?.conversationId === "string" ? input.conversationId : "";
  const ctxHint = [cwd ? `cwd="${cwd}"` : "", conversationId ? `conversationId="${conversationId}"` : ""]
    .filter(Boolean)
    .join(", ");

  const reminder =
    `The user explicitly targeted @agy-lab. Use MCP server "agy-lab_lab" via \`call_mcp_tool\` ` +
    `(\`agylab_open_workbench\`, \`agylab_list_connections\`, \`agylab_codex_sync\`, \`agylab_siwc_auth\`, ` +
    `\`agylab_chat\`, \`agylab_compare\`, \`agylab_codex_run\`, \`agylab_codex_review\`, \`agylab_check_update\`) ` +
    `or delegate via \`invoke_subagent(TypeName="agy-lab")\`${ctxHint ? ` (${ctxHint})` : ""}. ` +
    `The Settings-style AGY Lab UI is available full-page in the left sidebar or side pane via \`agylab_open_workbench\`. ` +
    `Never send secrets, .env files, or real customer data to external providers.`;

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: reminder,
        },
      },
    ],
  };
}

function main() {
  let raw = "";
  try {
    raw = readFileSync(0, "utf8");
  } catch {
    process.stdout.write("{}\n");
    return;
  }
  if (!raw.trim()) {
    process.stdout.write("{}\n");
    return;
  }
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    process.stdout.write("{}\n");
    return;
  }
  process.stdout.write(JSON.stringify(evaluatePreInvocation(input)) + "\n");
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) main();
