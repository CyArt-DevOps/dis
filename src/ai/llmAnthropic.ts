import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { LlmUnavailableError, modelFor, type LlmConfig, type LlmProvider, type LlmRequest, type LlmResult } from "./llm.js";

/**
 * Claude via the official SDK. Credentials resolve the SDK's usual way
 * (ANTHROPIC_API_KEY, or AI_API_KEY when set). Schema requests use structured
 * outputs (messages.parse + zodOutputFormat), so the reply is validated JSON.
 */
export class AnthropicProvider implements LlmProvider {
  readonly name = "anthropic";
  private readonly client: Anthropic;

  constructor(private readonly cfg: LlmConfig) {
    this.client = cfg.apiKey ? new Anthropic({ apiKey: cfg.apiKey }) : new Anthropic();
  }

  async complete<T>(req: LlmRequest<T>): Promise<LlmResult<T>> {
    const model = modelFor(this.cfg, req.tier);
    const content: Anthropic.ContentBlockParam[] = [];
    for (const img of req.images ?? []) {
      if (img.mediaType === "application/pdf") {
        content.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: img.base64 } });
      } else {
        content.push({
          type: "image",
          source: { type: "base64", media_type: img.mediaType as "image/png" | "image/jpeg" | "image/gif" | "image/webp", data: img.base64 },
        });
      }
    }
    content.push({ type: "text", text: req.user });
    const base = {
      model,
      max_tokens: req.maxTokens ?? 4000,
      // Stable system prompt first, so repeated calls hit the prompt cache.
      system: [{ type: "text" as const, text: req.system, cache_control: { type: "ephemeral" as const } }],
      messages: [{ role: "user" as const, content }],
      output_config: { effort: req.tier === "fast" ? ("low" as const) : ("medium" as const) },
    };
    try {
      if (req.schema) {
        const res = await this.client.messages.parse({
          ...base,
          output_config: { ...base.output_config, format: zodOutputFormat(req.schema) },
        });
        if (res.stop_reason === "refusal") return this.result<T>(res, null);
        return this.result<T>(res, (res.parsed_output as T | null) ?? null);
      }
      const res = await this.client.messages.create(base);
      return this.result<T>(res, null);
    } catch (err) {
      if (err instanceof Anthropic.AuthenticationError) throw new LlmUnavailableError("Anthropic credentials missing or invalid.");
      if (err instanceof Anthropic.RateLimitError) throw new LlmUnavailableError("Anthropic rate limit reached.");
      throw err;
    }
  }

  private result<T>(res: Anthropic.Message, data: T | null): LlmResult<T> {
    const text = res.content.map((b) => (b.type === "text" ? b.text : "")).join("");
    return { text, data, model: res.model, provider: this.name, inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens };
  }
}
