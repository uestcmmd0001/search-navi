import { z } from "zod";
import { SystemRecord } from "../types/domain.js";
import { LlmClient } from "./llm-client.js";
import { scoreMatch } from "./text-match.js";

export interface IntentResult {
  systemId: number | null;
  systemName: string | null;
  targetMenu: string;
  intent: "find_menu_url";
  source: "llm" | "heuristic";
}

const llmIntentSchema = z.object({
  systemId: z.number().int().nullable(),
  targetMenu: z.string(),
  intent: z.literal("find_menu_url").catch("find_menu_url")
});

/**
 * 意图抽取。优先用 LLM 做 grounded 抽取（systemId 必须落在传入系统清单内），
 * 失败 / 未启用 / id 越界则降级到关键词匹配。绝不凭空生成系统。
 */
export class IntentAnalyzer {
  constructor(private readonly llm = new LlmClient()) {}

  async analyze(command: string, systems: SystemRecord[]): Promise<IntentResult> {
    const text = command.trim();

    if (this.llm.enabled) {
      try {
        return await this.analyzeWithLlm(text, systems);
      } catch {
        // 落到下面的启发式降级
      }
    }

    return this.heuristicFallback(text, systems);
  }

  private async analyzeWithLlm(text: string, systems: SystemRecord[]): Promise<IntentResult> {
    const catalog = systems.map((s) => ({ id: s.id, name: s.name, code: s.code }));
    const raw = await this.llm.chatJson<unknown>([
      {
        role: "system",
        content:
          "你是网页导航助手。从用户命令中识别：1) 用户指的是哪个已注册系统 2) 想找的菜单/功能。" +
          "systemId 必须从给定系统清单里选，找不到对应系统则返回 null，不要编造。" +
          'targetMenu 用用户的原话或贴近的功能描述。只输出 JSON：{"systemId": number|null, "targetMenu": string, "intent": "find_menu_url"}。'
      },
      {
        role: "user",
        content: `系统清单：${JSON.stringify(catalog)}\n用户命令：${text}`
      }
    ]);

    const parsed = llmIntentSchema.parse(raw);

    // 防幻觉闸门：systemId 必须在清单内，否则视为未识别。
    const matched = parsed.systemId == null ? undefined : systems.find((s) => s.id === parsed.systemId);
    if (!matched) {
      return this.heuristicFallback(text, systems);
    }

    return {
      systemId: matched.id,
      systemName: matched.name,
      targetMenu: parsed.targetMenu.trim() || text,
      intent: "find_menu_url",
      source: "llm"
    };
  }

  /** 关键词降级：用真实系统名/code 去匹配，最相关者命中。 */
  heuristicFallback(text: string, systems: SystemRecord[]): IntentResult {
    let best: { system: SystemRecord; score: number } | undefined;
    for (const system of systems) {
      const score = Math.max(scoreMatch(system.name, text), scoreMatch(system.code, text));
      if (score > 0.5 && (!best || score > best.score)) {
        best = { system, score };
      }
    }

    const matched = best?.system;
    let targetMenu = text;
    if (matched) {
      // 用真实名字/code 精确剥离，再去掉常见动词前缀和尾部修饰词。
      targetMenu = text
        .replace(matched.name, "")
        .replace(matched.code, "")
        .replace(/^(帮我|请|麻烦)?(打开|查询|查一下|找到|获取|进入|看一?下)?/, "")
        .replace(/^(的|里的?|里面的?|中的?)/, "")
        .replace(/(的)?(菜单|栏目|地址|入口|网址|页面|链接)$/g, "")
        .trim();
    }

    return {
      systemId: matched?.id ?? null,
      systemName: matched?.name ?? null,
      targetMenu: targetMenu || text,
      intent: "find_menu_url",
      source: "heuristic"
    };
  }
}
