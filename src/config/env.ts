import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const envSchema = z.object({
  PORT: z.coerce.number().default(3100),
  DATABASE_PATH: z.string().default("./data/searchguige.sqlite"),
  PLAYWRIGHT_HEADLESS: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),
  PLAYWRIGHT_BROWSER_CHANNEL: z.string().optional(),

  // —— LLM 配置：支持 OpenAI(GPT)、Anthropic(Claude)、Qwen(千问) 三家 ——
  // OpenAI 兼容：走 {BASE_URL}/chat/completions
  OPENAI_BASE_URL: z.string().default("https://api.openai.com/v1"),
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_MODEL: z.string().default("gpt-4o-mini"),
  // Anthropic 原生：走 {BASE_URL}/messages，x-api-key + anthropic-version
  ANTHROPIC_BASE_URL: z.string().default("https://api.anthropic.com/v1"),
  ANTHROPIC_API_KEY: z.string().optional(),
  ANTHROPIC_MODEL: z.string().default("claude-opus-4-8"),
  ANTHROPIC_VERSION: z.string().default("2023-06-01"),
  ANTHROPIC_MAX_TOKENS: z.coerce.number().default(1024),
  // Qwen(千问)：OpenAI 兼容，走 {BASE_URL}/chat/completions
  QWEN_BASE_URL: z.string().optional(),
  QWEN_API_KEY: z.string().optional(),
  QWEN_MODEL: z.string().default("Qwen3.5-397B-A17B"),

  // 主用 provider；其余作为 failover。
  LLM_PROVIDER: z.enum(["openai", "anthropic", "qwen"]).default("openai"),
  // 显式开关。默认随是否配了任一 key 自动判定。
  LLM_ENABLED: z
    .enum(["true", "false"])
    .optional()
    .transform((value) => (value === undefined ? undefined : value === "true")),
  LLM_TIMEOUT_MS: z.coerce.number().default(15000)
});

const parsed = envSchema.parse(process.env);

export const env = {
  ...parsed,
  // 未显式设置 LLM_ENABLED 时，配了任一 provider 的 key 即启用。
  LLM_ENABLED:
    parsed.LLM_ENABLED ??
    Boolean(parsed.OPENAI_API_KEY || parsed.ANTHROPIC_API_KEY || parsed.QWEN_API_KEY)
};
