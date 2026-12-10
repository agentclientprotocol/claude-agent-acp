import type { SDKControlGetUsageResponse } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

const countSchema = z.number().finite().nonnegative();
const percentSchema = countSchema.max(100);
const usageWindowFields = {
  utilization: percentSchema.nullable(),
  utilization_precise: percentSchema.nullable().optional(),
  resets_at: z.string().nullable(),
};
const usageWindowSchema = z.object(usageWindowFields).nullable().optional();
const contributionSchema = z.object({ name: z.string(), pct: percentSchema });
// Claude Code 2.1.305+ suggests one change per notable source, largest share first.
const recommendationSchema = z.object({
  key: z.string(),
  pct: percentSchema,
  title: z.string(),
  detail: z.string().optional(),
});
const behaviorPeriodSchema = z.object({
  request_count: countSchema,
  session_count: countSchema,
  mcp_servers: z.array(contributionSchema),
  recommendations: z.array(recommendationSchema).optional(),
});
const modelUsageSchema = z.object({
  inputTokens: countSchema,
  outputTokens: countSchema,
  cacheReadInputTokens: countSchema,
  cacheCreationInputTokens: countSchema,
});

const usageResponseSchema = z.object({
  session: z.object({
    total_cost_usd: countSchema,
    total_api_duration_ms: countSchema,
    total_duration_ms: countSchema,
    model_usage: z.record(z.string(), modelUsageSchema),
  }),
  subscription_type: z.string().nullable(),
  rate_limits_available: z.boolean(),
  rate_limits: z
    .object({
      five_hour: usageWindowSchema,
      seven_day: usageWindowSchema,
      seven_day_oauth_apps: usageWindowSchema,
      seven_day_opus: usageWindowSchema,
      seven_day_sonnet: usageWindowSchema,
      model_scoped: z
        .array(z.object({ display_name: z.string(), ...usageWindowFields }))
        .optional(),
      extra_usage: z
        .object({
          is_enabled: z.boolean(),
          monthly_limit: countSchema.nullable(),
          used_credits: countSchema.nullable(),
          utilization: percentSchema.nullable(),
          currency: z.string().nullable().optional(),
        })
        .nullable()
        .optional(),
    })
    .nullable(),
  behaviors: z.object({ day: behaviorPeriodSchema, week: behaviorPeriodSchema }).nullable(),
});

/** Validate the experimental SDK response at the runtime boundary. */
export function parseUsageResponse(value: unknown): SDKControlGetUsageResponse | null {
  const parsed = usageResponseSchema.safeParse(value);
  // Validate only the fields that `/usage` and the quota snapshot read, but
  // preserve the complete response. The experimental API may add values to
  // unused subtrees without making the useful, already-validated portion
  // unsafe to read.
  return parsed.success ? (value as SDKControlGetUsageResponse) : null;
}

/** One limit window of a usage read. `utilization` is a percentage. */
export type UsageWindow = {
  utilization: number | null;
  utilization_precise?: number | null;
  resets_at: string | null;
};

/**
 * The weekly window of each model in a usage read: the `model_scoped` rows
 * when Claude Code lists any, else the Opus and Sonnet fields.
 */
export function modelWeeklyWindows(
  limits: NonNullable<SDKControlGetUsageResponse["rate_limits"]>,
): { model: string; window: UsageWindow | null | undefined }[] {
  return limits.model_scoped?.length
    ? limits.model_scoped.map((row) => ({ model: row.display_name, window: row }))
    : [
        { model: "Opus", window: limits.seven_day_opus },
        { model: "Sonnet", window: limits.seven_day_sonnet },
      ];
}

export function isUsageCommandText(text: string): boolean {
  return text.trim() === "/usage";
}

function usageBar(percent: number): string {
  const cells = 20;
  const clamped = Math.max(0, Math.min(100, percent));
  const filled = clamped === 0 ? 0 : Math.max(1, Math.round((clamped / 100) * cells));
  return `${"█".repeat(filled)}${"░".repeat(cells - filled)}`;
}

/** Escape the Markdown syntax characters of `value` and fold its line breaks. */
export function escapeMarkdown(value: string): string {
  return value.replace(/([\\`*_[\]<>|])/g, "\\$1").replace(/[\r\n]+/g, " ");
}

/** The text as a Markdown code span. The fence is longer than the longest
 *  backtick run in the text, so the span shows the text unchanged. The user
 *  can copy a server name from it into `/mcp reconnect`. */
export function codeSpan(text: string): string {
  const longestRun = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longestRun + 1);
  // CommonMark strips one space from each end of a span that is not all spaces
  // (line endings count as spaces), so a pad keeps the text unchanged. Plain
  // string checks, not one regex: `^ .*[^ ].* $` backtracks quadratically.
  const strippedByCommonMark = text.startsWith(" ") && text.endsWith(" ") && /[^ \r\n]/.test(text);
  const pad = text.startsWith("`") || text.endsWith("`") || strippedByCommonMark ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

function formatDuration(milliseconds: number): string {
  const seconds = Math.max(0, Math.round(milliseconds / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return remainder === 0 ? `${minutes}m` : `${minutes}m ${remainder}s`;
}

function formatCount(value: number): string {
  return new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(
    value,
  );
}

function formatReset(value: string | null): string {
  if (!value) return "";
  const reset = new Date(value);
  if (Number.isNaN(reset.getTime())) return ` · Resets ${escapeMarkdown(value)}`;
  return ` · Resets ${new Intl.DateTimeFormat("en", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(reset)}`;
}

function appendLimit(
  lines: string[],
  label: string,
  window: { utilization: number | null; resets_at: string | null } | null | undefined,
): void {
  if (!window || window.utilization === null) return;
  lines.push(
    `**${escapeMarkdown(label)}** — **${window.utilization}%**${formatReset(window.resets_at)}`,
    "",
    `\`${usageBar(window.utilization)}\``,
    "",
  );
}

function appendContributions(
  lines: string[],
  label: string,
  period: {
    request_count: number;
    session_count: number;
    mcp_servers: { name: string; pct: number }[];
    recommendations?: { pct: number; title: string; detail?: string }[];
  },
): void {
  lines.push(
    "",
    `**${label}** · ${period.request_count} requests · ${period.session_count} sessions`,
  );
  // Rendered in the order Claude Code sends them, as its own `/usage` does. The
  // window's `fix` is left out: its messages must be queued at priority "later"
  // with `client_composed` set, which an ACP prompt cannot express.
  if (period.recommendations?.length) {
    lines.push("");
    for (const recommendation of period.recommendations) {
      const detail = recommendation.detail ? ` · ${escapeMarkdown(recommendation.detail)}` : "";
      lines.push(`- **${recommendation.pct}%** ${escapeMarkdown(recommendation.title)}${detail}`);
    }
  }
  if (period.mcp_servers.length === 0) return;
  lines.push("", "| MCP server | Usage |", "|:--|--:|");
  for (const server of [...period.mcp_servers].sort((a, b) => b.pct - a.pct).slice(0, 3)) {
    lines.push(`| ${escapeMarkdown(server.name)} | \`${usageBar(server.pct)}\` ${server.pct}% |`);
  }
}

/** Render the SDK's structured `/usage` response as Markdown. */
export function formatUsageResponse(usage: SDKControlGetUsageResponse): string {
  const lines = ["## Usage"];
  if (usage.subscription_type) {
    lines.push("", `> Claude ${escapeMarkdown(usage.subscription_type)} subscription usage`);
  }

  if (usage.rate_limits_available && usage.rate_limits) {
    const limitLines: string[] = [];
    appendLimit(limitLines, "5-hour limit", usage.rate_limits.five_hour);
    appendLimit(limitLines, "Weekly · all models", usage.rate_limits.seven_day);
    for (const { model, window } of modelWeeklyWindows(usage.rate_limits)) {
      appendLimit(limitLines, `Weekly · ${model}`, window);
    }
    if (limitLines.length > 0) {
      if (limitLines.at(-1) === "") limitLines.pop();
      lines.push("", "### Limits", "", ...limitLines);
    }
  }

  const models = Object.values(usage.session.model_usage);
  const totals = models.reduce(
    (sum, model) => ({
      input: sum.input + model.inputTokens,
      output: sum.output + model.outputTokens,
      cacheRead: sum.cacheRead + model.cacheReadInputTokens,
      cacheWrite: sum.cacheWrite + model.cacheCreationInputTokens,
    }),
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  );
  lines.push(
    "",
    "---",
    "",
    "### This session",
    "",
    "| Cost | API time | Active |",
    "|:--|:--|:--|",
    `| $${usage.session.total_cost_usd.toFixed(2)} | ${formatDuration(usage.session.total_api_duration_ms)} | ${formatDuration(usage.session.total_duration_ms)} |`,
    "",
    "| Breakdown | Tokens |",
    "|:--|--:|",
    `| Input | ${formatCount(totals.input)} |`,
    `| Output | ${formatCount(totals.output)} |`,
    `| Cache read | ${formatCount(totals.cacheRead)} |`,
    `| Cache write | ${formatCount(totals.cacheWrite)} |`,
  );

  if (usage.behaviors) {
    lines.push(
      "",
      "---",
      "",
      "### What’s using your limits?",
      "",
      "> Approximate, overlapping measures · this machine only · excludes claude.ai",
    );
    appendContributions(lines, "Last 24h", usage.behaviors.day);
    appendContributions(lines, "Last 7d", usage.behaviors.week);
  }
  return lines.join("\n");
}
