import { readBackgroundOutput } from "../../background-output.js";
import { inputString, resultText } from "../content.js";
import type {
  ToolReporter,
  ToolResultContext,
  ToolResultFacts,
  ToolUseContext,
  ToolUseFacts,
} from "../facts.js";
import { BashReporter } from "./bash.js";
import { AgentControlReporter } from "./interaction.js";

const bash = new BashReporter();
const agentControl = new AgentControlReporter("Monitor");

/**
 * Monitor: a command that Claude Code runs in the background, telling Claude
 * each line that it prints. It is reported as a Bash command that went to the
 * background: its terminal runs until the watch ends. A Monitor can watch a
 * WebSocket (`ws`) instead, which has no process and no output to read: its
 * terminal exits with the result. AIR shows a watch through its async tasks,
 * and gets the call as that of an agent control tool.
 */
export class MonitorReporter implements ToolReporter {
  toolUse(input: unknown, { capabilities }: ToolUseContext): ToolUseFacts {
    if (capabilities.air.client) return agentControl.toolUse(input);
    return {
      ...bash.toolUse(input),
      title: inputString(input, "command") ?? inputString(input, "description") ?? "Monitor",
    };
  }

  errorResult(context: ToolResultContext): ToolResultFacts | undefined {
    return (context.capabilities.air.client ? agentControl : bash).errorResult(context);
  }

  toolResult({
    toolUse,
    result,
    outputFilePath,
    capabilities,
  }: ToolResultContext): ToolResultFacts {
    if (capabilities.air.client || !capabilities.terminalOutput) return resultText(result);
    // The text of the result only tells Claude how to wait for the events.
    const started = `Monitor started: ${inputString(toolUse.input, "description")}`;
    return {
      command: { output: (outputFilePath && readBackgroundOutput(outputFilePath)) || started },
    };
  }
}
