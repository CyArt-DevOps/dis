import * as z from "zod/v4";

/**
 * Provider-neutral LLM interface for the AI HR officer. One call shape —
 * system prompt, user text, optional images, optional output schema — so the
 * ticket agent and leave decider never know which vendor runs them.
 *
 * Providers (env AI_PROVIDER):
 *   anthropic          official @anthropic-ai/sdk (llmAnthropic.ts)
 *   openai-compatible  any /chat/completions API: OpenAI, Gemini's OpenAI
 *                      endpoint, Groq, OpenRouter, local Ollama/vLLM (llmOpenAI.ts)
 *   none               no model: callers fall back to rules / escalation
 */

export interface LlmImage {
  /** e.g. image/png, image/jpeg, application/pdf */
  mediaType: string;
  base64: string;
}

export interface LlmRequest<T> {
  system: string;
  user: string;
  images?: LlmImage[];
  schema?: z.ZodType<T>;
  maxTokens?: number;
  /** "fast" for triage/classification, "vision" for documents, default otherwise. */
  tier?: "fast" | "default" | "vision";
}

export interface LlmResult<T> {
  text: string;
  data: T | null;
  model: string;
  provider: string;
  inputTokens?: number;
  outputTokens?: number;
}

export interface LlmProvider {
  readonly name: string;
  complete<T>(req: LlmRequest<T>): Promise<LlmResult<T>>;
}

export class LlmUnavailableError extends Error {}

export interface LlmConfig {
  provider: "anthropic" | "openai-compatible" | "none";
  model: string;
  fastModel: string;
  visionModel: string;
  baseUrl?: string;
  apiKey?: string;
}

/** Pure. Reads the AI_* environment (defaults suit the Anthropic provider). */
export function llmConfigFromEnv(env: Record<string, string | undefined> = process.env): LlmConfig {
  const provider = (env.AI_PROVIDER ?? "none") as LlmConfig["provider"];
  if (!["anthropic", "openai-compatible", "none"].includes(provider)) throw new Error(`Unknown AI_PROVIDER "${provider}"`);
  const defaults =
    provider === "anthropic"
      ? { model: "claude-opus-5-5", fast: "claude-haiku-5-5" }
      : { model: env.AI_MODEL ?? "", fast: env.AI_MODEL ?? "" };
  const model = env.AI_MODEL ?? defaults.model;
  return {
    provider,
    model,
    fastModel: env.AI_FAST_MODEL ?? defaults.fast ?? model,
    visionModel: env.AI_VISION_MODEL ?? model,
    baseUrl: env.AI_BASE_URL,
    apiKey: env.AI_API_KEY,
  };
}

export function modelFor(cfg: LlmConfig, tier: LlmRequest<unknown>["tier"]): string {
  return tier === "fast" ? cfg.fastModel : tier === "vision" ? cfg.visionModel : cfg.model;
}

/** Pure. Pull the first JSON object out of model text (for providers without native schema output). */
export function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const body = fenced ? fenced[1]! : text;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(body.slice(start, end + 1));
  } catch {
    return null;
  }
}

export class NoLlm implements LlmProvider {
  readonly name = "none";
  async complete<T>(): Promise<LlmResult<T>> {
    throw new LlmUnavailableError("No LLM provider configured (AI_PROVIDER=none).");
  }
}

let cached: LlmProvider | null = null;

/** The configured provider (lazy, so tests and rule-only runs never load an SDK). */
export async function getLlm(): Promise<LlmProvider> {
  if (cached) return cached;
  const cfg = llmConfigFromEnv();
  if (cfg.provider === "anthropic") {
    const { AnthropicProvider } = await import("./llmAnthropic.js");
    cached = new AnthropicProvider(cfg);
  } else if (cfg.provider === "openai-compatible") {
    const { OpenAICompatibleProvider } = await import("./llmOpenAI.js");
    cached = new OpenAICompatibleProvider(cfg);
  } else cached = new NoLlm();
  return cached;
}

export function setLlmForTests(p: LlmProvider | null): void {
  cached = p;
}
