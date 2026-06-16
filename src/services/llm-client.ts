import { env } from "../config/env.js";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

type Provider = "openai" | "anthropic" | "qwen";

/**
 * 多 provider LLM 客户端，公共接口保持不变（enabled / chatJson）。
 * - openai/qwen : OpenAI 兼容，走 {BASE_URL}/chat/completions，Bearer，支持 response_format=json_object
 * - anthropic   : 原生，走 {BASE_URL}/messages，x-api-key + anthropic-version，无 json_object
 * 主用 provider 失败时按顺序 failover 到其余已配置的 provider。任一可用即 enabled。
 * 所有失败最终抛出，由上层 analyzer 捕获后走启发式降级。
 */
export class LlmClient {
  private hasOpenAi(): boolean {
    return Boolean(env.OPENAI_API_KEY);
  }
  private hasAnthropic(): boolean {
    return Boolean(env.ANTHROPIC_API_KEY);
  }
  private hasQwen(): boolean {
    return Boolean(env.QWEN_API_KEY && env.QWEN_BASE_URL);
  }
  private has(p: Provider): boolean {
    return p === "openai" ? this.hasOpenAi() : p === "anthropic" ? this.hasAnthropic() : this.hasQwen();
  }

  get enabled(): boolean {
    return env.LLM_ENABLED && (this.hasOpenAi() || this.hasAnthropic() || this.hasQwen());
  }

  /** 主用 + failover 的尝试顺序（只含已配置的）。 */
  private providerOrder(): Provider[] {
    const all: Provider[] = ["openai", "anthropic", "qwen"];
    const primary = env.LLM_PROVIDER as Provider;
    const order = [primary, ...all.filter((p) => p !== primary)];
    return order.filter((p) => this.has(p));
  }

  async chatJson<T = unknown>(messages: ChatMessage[]): Promise<T> {
    const providers = this.providerOrder();
    if (providers.length === 0) {
      throw new Error("No LLM provider configured");
    }

    let lastError: unknown;
    for (const provider of providers) {
      try {
        const content =
          provider === "anthropic"
            ? await this.callAnthropic(messages)
            : await this.callOpenAiCompatible(provider, messages);
        return JSON.parse(extractJson(content)) as T;
      } catch (error) {
        lastError = error;
        // 继续尝试下一个 provider（failover）
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private async withTimeout(fn: (signal: AbortSignal) => Promise<Response>): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), env.LLM_TIMEOUT_MS);
    try {
      return await fn(controller.signal);
    } finally {
      clearTimeout(timer);
    }
  }

  /** OpenAI 兼容 provider（openai / qwen），请求结构一致，仅 URL/key/model 不同。 */
  private async callOpenAiCompatible(provider: "openai" | "qwen", messages: ChatMessage[]): Promise<string> {
    const cfg =
      provider === "openai"
        ? { baseUrl: env.OPENAI_BASE_URL, apiKey: env.OPENAI_API_KEY, model: env.OPENAI_MODEL }
        : { baseUrl: env.QWEN_BASE_URL as string, apiKey: env.QWEN_API_KEY, model: env.QWEN_MODEL };

    const response = await this.withTimeout((signal) =>
      fetch(`${cfg.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${cfg.apiKey}`
        },
        body: JSON.stringify({
          model: cfg.model,
          temperature: 0,
          response_format: { type: "json_object" },
          messages
        }),
        signal
      })
    );

    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(`${provider} HTTP ${response.status}: ${detail.slice(0, 300)}`);
    }
    const payload = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = payload.choices?.[0]?.message?.content;
    if (!content) throw new Error(`${provider} response missing content`);
    return content;
  }

  private async callAnthropic(messages: ChatMessage[]): Promise<string> {
    // Anthropic 把 system 提到顶层；其余消息按 user/assistant 传。
    const system = messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n\n");
    const rest = messages
      .filter((m) => m.role !== "system")
      .map((m) => ({ role: m.role, content: m.content }));

    const response = await this.withTimeout((signal) =>
      fetch(`${env.ANTHROPIC_BASE_URL}/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": env.ANTHROPIC_API_KEY as string,
          "anthropic-version": env.ANTHROPIC_VERSION
        },
        body: JSON.stringify({
          model: env.ANTHROPIC_MODEL,
          max_tokens: env.ANTHROPIC_MAX_TOKENS,
          temperature: 0,
          // 无 json_object，靠 system 指令约束输出 JSON；extractJson 再兜底剥离。
          system: `${system}\n\n只输出 JSON，不要任何额外文字、解释或 markdown 代码块。`.trim(),
          messages: rest
        }),
        signal
      })
    );

    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(`Anthropic HTTP ${response.status}: ${detail.slice(0, 300)}`);
    }
    const payload = (await response.json()) as {
      content?: Array<{ type?: string; text?: string }>;
    };
    const content = payload.content?.find((c) => c.type === "text")?.text ?? payload.content?.[0]?.text;
    if (!content) throw new Error("Anthropic response missing content");
    return content;
  }
}

/** 从模型输出里剥出 JSON：去掉 ```json 围栏、截取首个 { 到末个 }。 */
function extractJson(raw: string): string {
  let text = raw.trim();
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) text = fence[1].trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) {
    return text.slice(start, end + 1);
  }
  return text;
}
