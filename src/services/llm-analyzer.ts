import { z } from "zod";
import { MenuCandidate, NavigationRootCandidate, ScanInstruction, SystemRecord, TargetRegion } from "../types/domain.js";
import { LlmClient } from "./llm-client.js";
import { scoreMatch } from "./text-match.js";

export interface LlmAnalyzer {
  rerankMenus(targetMenu: string, candidates: MenuCandidate[]): Promise<MenuCandidate[]>;
  generateAliases(menu: MenuCandidate): Promise<string[]>;
  parseScanInstruction(command: string, systems: SystemRecord[]): Promise<ScanInstruction>;
  chooseNavigationRoot(hint: string | null | undefined, candidates: NavigationRootCandidate[]): Promise<NavigationRootCandidate | null>;
}

/**
 * 启发式实现。作为 LLM 的降级方案，也用于未配置 key 的环境。
 * 用分层打分（scoreMatch）替代原先的"单字符重合"粗糙打分。
 */
export class HeuristicLlmAnalyzer implements LlmAnalyzer {
  async rerankMenus(targetMenu: string, candidates: MenuCandidate[]): Promise<MenuCandidate[]> {
    return [...candidates]
      .map((candidate) => {
        const score = scoreMatch(targetMenu, `${candidate.title} ${candidate.navPath}`);
        return {
          ...candidate,
          confidence: Math.min(0.99, candidate.confidence + score * 0.4)
        };
      })
      .sort((a, b) => b.confidence - a.confidence);
  }

  async generateAliases(menu: MenuCandidate): Promise<string[]> {
    return Array.from(
      new Set([menu.title, menu.navPath.split("/").at(-1)?.trim()].filter(Boolean) as string[])
    );
  }

  async parseScanInstruction(command: string, systems: SystemRecord[]): Promise<ScanInstruction> {
    let matched: SystemRecord | undefined;
    let bestScore = 0;
    for (const system of systems) {
      const score = Math.max(scoreMatch(system.name, command), scoreMatch(system.code, command));
      if (score > bestScore) {
        matched = system;
        bestScore = score;
      }
    }
    const entryMatch = command.match(/(?:点击|进入|打开)\s*([^，,。；; ]{2,20})/);
    return {
      systemId: bestScore > 0.5 ? matched?.id ?? null : null,
      systemName: bestScore > 0.5 ? matched?.name ?? null : null,
      entryText: entryMatch?.[1] ?? null,
      targetNavigation: "navigation",
      targetRegion: null,
      intent: "scan_navigation",
      source: "heuristic"
    };
  }

  async chooseNavigationRoot(
    hint: string | null | undefined,
    candidates: NavigationRootCandidate[]
  ): Promise<NavigationRootCandidate | null> {
    if (candidates.length === 0) return null;
    return [...candidates]
      .map((candidate) => ({
        candidate,
        score: scoreRootStructurally(candidate, hint)
      }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score)[0].candidate;
  }
}

const rerankSchema = z.object({
  index: z.number().int(),
  confidence: z.number().min(0).max(1),
  reason: z.string().default("")
});

const scanInstructionSchema = z.object({
  systemId: z.number().int().nullable(),
  entryText: z.string().nullable().optional(),
  targetNavigation: z.string().nullable().optional(),
  targetRegion: z.enum(["top_nav", "quick_entry", "side_nav", "main_menu", "all_visible"]).nullable().optional(),
  intent: z.literal("scan_navigation").catch("scan_navigation")
});

const rootChoiceSchema = z.object({
  index: z.number().int().nullable(),
  confidence: z.number().min(0).max(1).default(0),
  reason: z.string().default("")
});

/**
 * LLM 实现。grounded：在传入的候选集（Top-N）里按 index 选择，
 * 越界 index 直接丢弃并降级到启发式。选中项被提到第一位并保留 reason。
 */
export class OpenAiLlmAnalyzer implements LlmAnalyzer {
  constructor(
    private readonly llm = new LlmClient(),
    private readonly fallback = new HeuristicLlmAnalyzer()
  ) {}

  async rerankMenus(targetMenu: string, candidates: MenuCandidate[]): Promise<MenuCandidate[]> {
    if (!this.llm.enabled || candidates.length === 0) {
      return this.fallback.rerankMenus(targetMenu, candidates);
    }

    try {
      const catalog = candidates.map((c, index) => ({
        index,
        title: c.title,
        navPath: c.navPath
      }));

      const raw = await this.llm.chatJson<unknown>([
        {
          role: "system",
          content:
            "你是网页导航助手。用户想找某个菜单，请从候选菜单清单里选出语义最匹配的一条。" +
            "index 必须是清单中的下标，找不到合适的就选最接近的并给低 confidence。" +
            'reason 说明为什么选它（提到候选的完整路径）。只输出 JSON：{"index": number, "confidence": 0~1, "reason": string}。'
        },
        {
          role: "user",
          content: `用户想找：${targetMenu}\n候选菜单：${JSON.stringify(catalog)}`
        }
      ]);

      const { index, confidence, reason } = rerankSchema.parse(raw);

      // 防幻觉闸门：index 越界 → 降级。
      if (index < 0 || index >= candidates.length) {
        return this.fallback.rerankMenus(targetMenu, candidates);
      }

      const chosen: MenuCandidate = {
        ...candidates[index],
        confidence,
        source: "llm",
        reason
      };
      const rest = candidates.filter((_, i) => i !== index);
      return [chosen, ...rest];
    } catch {
      return this.fallback.rerankMenus(targetMenu, candidates);
    }
  }

  async generateAliases(menu: MenuCandidate): Promise<string[]> {
    return this.fallback.generateAliases(menu);
  }

  async parseScanInstruction(command: string, systems: SystemRecord[]): Promise<ScanInstruction> {
    if (!this.llm.enabled) {
      return this.fallback.parseScanInstruction(command, systems);
    }

    try {
      const catalog = systems.map((system) => ({ id: system.id, name: system.name, code: system.code }));
      const raw = await this.llm.chatJson<unknown>([
        {
          role: "system",
          content:
            "你是网页/OA 导航扫描助手。从用户命令中识别已注册系统、进入入口文本和目标导航。" +
            "systemId 必须从系统清单里选；找不到返回 null。entryText 必须是用户要求点击/进入的页面文字，没有则 null。" +
            "再根据用户语义判断目标区域 targetRegion：top_nav=top navigation, side_nav=side navigation, quick_entry=entry/application grid, main_menu=main menu, all_visible=all visible clickable areas, uncertain=null。" +
            '只输出 JSON：{"systemId": number|null, "entryText": string|null, "targetNavigation": string|null, "targetRegion": "top_nav"|"side_nav"|"quick_entry"|"main_menu"|"all_visible"|null, "intent": "scan_navigation"}。'
        },
        {
          role: "user",
          content: `系统清单：${JSON.stringify(catalog)}\n用户命令：${command}`
        }
      ]);
      const parsed = scanInstructionSchema.parse(raw);
      const system = parsed.systemId == null ? undefined : systems.find((item) => item.id === parsed.systemId);
      if (!system) {
        return this.fallback.parseScanInstruction(command, systems);
      }
      return {
        systemId: system.id,
        systemName: system.name,
        entryText: parsed.entryText?.trim() || null,
        targetNavigation: parsed.targetNavigation?.trim() || "navigation",
        targetRegion: parsed.targetRegion ?? null,
        intent: "scan_navigation",
        source: "llm"
      };
    } catch {
      return this.fallback.parseScanInstruction(command, systems);
    }
  }

  async chooseNavigationRoot(
    hint: string | null | undefined,
    candidates: NavigationRootCandidate[]
  ): Promise<NavigationRootCandidate | null> {
    if (!this.llm.enabled || candidates.length === 0) {
      return this.fallback.chooseNavigationRoot(hint, candidates);
    }

    try {
      const catalog = candidates.map((candidate, index) => ({
        index,
        selector: candidate.selector,
        itemCount: candidate.itemCount,
        visibleItemCount: candidate.visibleItemCount,
        avgTextLength: candidate.avgTextLength,
        shortTextRatio: candidate.shortTextRatio,
        numericTextRatio: candidate.numericTextRatio,
        duplicateTextRatio: candidate.duplicateTextRatio,
        locationHint: candidate.locationHint,
        layoutHint: candidate.layoutHint,
        roleHint: candidate.roleHint,
        viewportAreaRatio: candidate.viewportAreaRatio,
        isBodyLike: candidate.isBodyLike,
        isScrollable: candidate.isScrollable,
        textSample: candidate.textSample
      }));
      const raw = await this.llm.chatJson<unknown>([
        {
          role: "system",
          content:
            "你是网页导航区域选择助手。请从候选导航容器中选择最可能符合目标语义和结构特征的容器。" +
            "只能返回候选 index；无法判断返回 null。不要编造 selector。" +
            '只输出 JSON：{"index": number|null, "confidence": 0~1, "reason": string}。'
        },
        {
          role: "user",
          content: `目标：${hint ?? "navigation"}\n候选：${JSON.stringify(catalog)}`
        }
      ]);
      const parsed = rootChoiceSchema.parse(raw);
      if (parsed.index == null || parsed.index < 0 || parsed.index >= candidates.length || parsed.confidence < 0.5) {
        return this.fallback.chooseNavigationRoot(hint, candidates);
      }
      return candidates[parsed.index];
    } catch {
      return this.fallback.chooseNavigationRoot(hint, candidates);
    }
  }
}

function scoreRootStructurally(candidate: NavigationRootCandidate, hint?: string | null): number {
  const itemScore = candidate.visibleItemCount >= 2 && candidate.visibleItemCount <= 40 ? 10 : -8;
  const textScore = candidate.shortTextRatio * 10 - candidate.numericTextRatio * 8 - candidate.duplicateTextRatio * 6;
  const roleScore =
    candidate.roleHint === "nav" || candidate.roleHint === "menu"
      ? 12
      : candidate.roleHint === "tree" || candidate.roleHint === "table"
        ? -12
        : 0;
  const layoutScore =
    candidate.layoutHint === "horizontal" || candidate.layoutHint === "grid"
      ? 8
      : candidate.layoutHint === "tree" || candidate.layoutHint === "table"
        ? -10
        : 0;
  const locationScore = candidate.locationHint === "top" ? 8 : candidate.locationHint === "side" ? 5 : 0;
  const bodyPenalty = candidate.isBodyLike ? -20 : 0;
  const areaPenalty = candidate.viewportAreaRatio > 0.8 ? -8 : 0;
  return (
    itemScore +
    textScore +
    roleScore +
    layoutScore +
    locationScore +
    bodyPenalty +
    areaPenalty +
    (hint ? scoreMatch(hint, candidate.textSample) * 8 : 0)
  );
}
