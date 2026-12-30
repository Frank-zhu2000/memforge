/**
 * Unified JSON + SSE (`text/event-stream`) parser for OpenAI Chat Completions
 * and Anthropic Messages responses so `atif_trajectories` captures lossless
 * `assistant_output`, `tool_calls`, and token usage even on `stream: true` turns.
 */

export interface ParsedUpstreamResponse {
  readonly assistantText: string;
  readonly toolCalls: unknown[];
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly responseModel: string;
}

function parseJsonPayload(
  protocol: "openai" | "anthropic",
  parsed: unknown,
  fallbackModel: string,
): ParsedUpstreamResponse {
  if (!parsed || typeof parsed !== "object") {
    return { assistantText: "", toolCalls: [], inputTokens: 0, outputTokens: 0, responseModel: fallbackModel };
  }
  const rec = parsed as Record<string, unknown>;
  const responseModel = typeof rec.model === "string" ? rec.model : fallbackModel;
  const usage = rec.usage && typeof rec.usage === "object" ? (rec.usage as Record<string, unknown>) : {};

  if (protocol === "openai") {
    const choices = Array.isArray(rec.choices) ? rec.choices : [];
    const first = choices[0] && typeof choices[0] === "object" ? (choices[0] as Record<string, unknown>) : {};
    const msg = first.message && typeof first.message === "object" ? (first.message as Record<string, unknown>) : {};
    const assistantText = typeof msg.content === "string" ? msg.content : "";
    const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    const inputTokens = typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : 0;
    const outputTokens = typeof usage.completion_tokens === "number" ? usage.completion_tokens : 0;
    return { assistantText, toolCalls, inputTokens, outputTokens, responseModel };
  }

  const contentBlocks = Array.isArray(rec.content) ? rec.content : [];
  const textParts: string[] = [];
  const toolCalls: unknown[] = [];
  for (const blk of contentBlocks) {
    if (!blk || typeof blk !== "object") continue;
    const b = blk as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string") textParts.push(b.text);
    if (b.type === "tool_use") toolCalls.push(b);
  }
  const inputTokens = typeof usage.input_tokens === "number" ? usage.input_tokens : 0;
  const outputTokens = typeof usage.output_tokens === "number" ? usage.output_tokens : 0;
  return {
    assistantText: textParts.join("\n"),
    toolCalls,
    inputTokens,
    outputTokens,
    responseModel,
  };
}

function parseSsePayload(
  protocol: "openai" | "anthropic",
  rawSse: string,
  fallbackModel: string,
): ParsedUpstreamResponse {
  const textParts: string[] = [];
  const toolCalls: unknown[] = [];
  let inputTokens = 0;
  let outputTokens = 0;
  let responseModel = fallbackModel;

  for (const line of rawSse.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const dataStr = trimmed.slice(5).trim();
    if (!dataStr || dataStr === "[DONE]") continue;
    let evt: unknown;
    try {
      evt = JSON.parse(dataStr);
    } catch {
      continue;
    }
    if (!evt || typeof evt !== "object") continue;
    const rec = evt as Record<string, unknown>;

    if (protocol === "openai") {
      if (typeof rec.model === "string") responseModel = rec.model;
      const usage = rec.usage && typeof rec.usage === "object" ? (rec.usage as Record<string, unknown>) : null;
      if (usage) {
        if (typeof usage.prompt_tokens === "number") inputTokens = usage.prompt_tokens;
        if (typeof usage.completion_tokens === "number") outputTokens = usage.completion_tokens;
      }
      const choices = Array.isArray(rec.choices) ? rec.choices : [];
      for (const ch of choices) {
        if (!ch || typeof ch !== "object") continue;
        const delta = (ch as Record<string, unknown>).delta;
        if (!delta || typeof delta !== "object") continue;
        const d = delta as Record<string, unknown>;
        if (typeof d.content === "string") textParts.push(d.content);
        if (Array.isArray(d.tool_calls)) toolCalls.push(...d.tool_calls);
      }
    } else {
      const evtType = typeof rec.type === "string" ? rec.type : "";
      if (evtType === "message_start" && rec.message && typeof rec.message === "object") {
        const msg = rec.message as Record<string, unknown>;
        if (typeof msg.model === "string") responseModel = msg.model;
        if (msg.usage && typeof msg.usage === "object") {
          const u = msg.usage as Record<string, unknown>;
          if (typeof u.input_tokens === "number") inputTokens = u.input_tokens;
        }
      } else if (evtType === "content_block_delta" && rec.delta && typeof rec.delta === "object") {
        const d = rec.delta as Record<string, unknown>;
        if (typeof d.text === "string") textParts.push(d.text);
      } else if (evtType === "content_block_start" && rec.content_block && typeof rec.content_block === "object") {
        const cb = rec.content_block as Record<string, unknown>;
        if (cb.type === "tool_use") toolCalls.push(cb);
      } else if (evtType === "message_delta" && rec.usage && typeof rec.usage === "object") {
        const u = rec.usage as Record<string, unknown>;
        if (typeof u.output_tokens === "number") outputTokens = u.output_tokens;
      }
    }
  }

  return {
    assistantText: textParts.join(""),
    toolCalls,
    inputTokens,
    outputTokens,
    responseModel,
  };
}

export function parseUpstreamResponse(
  protocol: "openai" | "anthropic",
  contentType: string,
  rawBody: string,
  fallbackModel: string,
): ParsedUpstreamResponse {
  if (contentType.toLowerCase().includes("text/event-stream") || rawBody.trimStart().startsWith("data:")) {
    return parseSsePayload(protocol, rawBody, fallbackModel);
  }
  try {
    return parseJsonPayload(protocol, JSON.parse(rawBody), fallbackModel);
  } catch {
    return { assistantText: "", toolCalls: [], inputTokens: 0, outputTokens: 0, responseModel: fallbackModel };
  }
}
