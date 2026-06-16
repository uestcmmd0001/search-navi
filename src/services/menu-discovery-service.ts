import { MenuCandidate, MenuRecord } from "../types/domain.js";
import { BrowserRunner } from "./browser-runner.js";
import { IntentAnalyzer, IntentResult } from "./intent-analyzer.js";
import { HeuristicLlmAnalyzer, LlmAnalyzer, OpenAiLlmAnalyzer } from "./llm-analyzer.js";
import { LlmClient } from "./llm-client.js";
import { LoginHandler } from "./login-handler.js";
import { NavigationExtractor } from "./navigation-extractor.js";
import { SystemStore } from "./system-store.js";
import { scoreMatch } from "./text-match.js";
import { UrlVerifier } from "./url-verifier.js";

const CONFIDENCE_THRESHOLD = 0.85;
const RECALL_TOP_N = 20;

export type DiscoveryResult =
  | { status: "success"; intent: IntentResult; via: "alias" | "menu" | "alias_fuzzy" | "scan"; menu: MenuRecord; scanRunId?: number }
  | { status: "not_found"; intent: IntentResult; reason: string }
  | { status: "low_confidence"; intent: IntentResult; candidates: MenuCandidate[] }
  | { status: "unverified"; intent: IntentResult; reason: string; candidates: MenuCandidate[]; scanRunId?: number };

export class MenuDiscoveryService {
  constructor(
    private readonly store = new SystemStore(),
    private readonly intentAnalyzer = new IntentAnalyzer(),
    private readonly browserRunner = new BrowserRunner(),
    private readonly loginHandler = new LoginHandler(),
    private readonly navigationExtractor = new NavigationExtractor(),
    private readonly urlVerifier = new UrlVerifier(),
    private readonly llmAnalyzer: LlmAnalyzer = new LlmClient().enabled
      ? new OpenAiLlmAnalyzer()
      : new HeuristicLlmAnalyzer()
  ) {}

  async discover(command: string): Promise<DiscoveryResult> {
    const systems = this.store.listSystems();
    const intent = await this.intentAnalyzer.analyze(command, systems);

    if (intent.systemId == null || !intent.systemName) {
      return { status: "not_found", intent, reason: `未识别到已注册的系统：${command}` };
    }
    const system = this.store.getSystemById(intent.systemId);
    if (!system) {
      return { status: "not_found", intent, reason: `系统不存在：${intent.systemName}` };
    }

    // —— 四级缓存，前三级不触发 Playwright ——
    const aliasExact = this.store.findMenuByAliasExact(system.id, intent.targetMenu);
    if (aliasExact) {
      return this.cacheHit(command, intent, "alias", aliasExact);
    }
    const byTitle = this.store.findMenuByTitleContains(system.id, intent.targetMenu);
    if (byTitle && byTitle.confidence >= CONFIDENCE_THRESHOLD) {
      return this.cacheHit(command, intent, "menu", byTitle);
    }
    const aliasFuzzy = this.store.findMenuByAliasFuzzy(system.id, intent.targetMenu);
    if (aliasFuzzy) {
      return this.cacheHit(command, intent, "alias_fuzzy", aliasFuzzy);
    }

    // —— 第四级：浏览器扫描 ——
    const scanRun = this.store.createScanRun(system.id, command, intent.targetMenu);
    let session;
    try {
      session = await this.browserRunner.open(system);
      await this.loginHandler.loginIfNeeded(session.page, system);

      const candidates = await this.navigationExtractor.extract(session.page, system);
      // 关键词分层召回，收窄到 Top-N 控制 prompt 体积与成本。
      const recalled = [...candidates]
        .map((c) => ({ c, score: scoreMatch(intent.targetMenu, `${c.title} ${c.navPath}`) }))
        .sort((a, b) => b.score - a.score)
        .slice(0, RECALL_TOP_N)
        .map((x) => x.c);

      const pool = recalled.length > 0 ? recalled : candidates;
      const ranked = await this.llmAnalyzer.rerankMenus(intent.targetMenu, pool);
      const best = ranked[0];
      const topCandidates = ranked.slice(0, 5);

      if (!best) {
        this.store.finishScanRun(scanRun.id, "failed", "no candidates extracted");
        return { status: "not_found", intent, reason: `未抓取到任何菜单候选：${intent.targetMenu}` };
      }

      if (best.confidence < CONFIDENCE_THRESHOLD) {
        this.store.finishScanRun(scanRun.id, "failed", `low confidence: ${best.confidence}`);
        this.store.logResolve(command, system.name, intent.targetMenu, undefined, best.confidence);
        return { status: "low_confidence", intent, candidates: topCandidates };
      }

      const verified = await this.urlVerifier.verify(session.page, system, best);
      if (!verified.verified) {
        this.store.finishScanRun(scanRun.id, "failed", verified.verificationReason);
        this.store.logResolve(command, system.name, intent.targetMenu, undefined, verified.confidence);
        return {
          status: "unverified",
          intent,
          reason: verified.verificationReason,
          candidates: topCandidates,
          scanRunId: scanRun.id
        };
      }

      // 置信度达标：回写别名（用户原话→菜单），下次走缓存第 1/3 级。
      const saved = this.store.upsertMenu(system.id, verified);
      this.store.finishScanRun(scanRun.id, "success");
      this.store.addAlias(saved.id, intent.targetMenu, intent.source === "llm" ? "llm" : "heuristic", saved.confidence);
      this.store.logResolve(command, system.name, intent.targetMenu, saved.id, saved.confidence);

      return { status: "success", intent, via: "scan", menu: saved, scanRunId: scanRun.id };
    } catch (error) {
      // 真异常（Playwright 崩、网络等）：记失败并抛出，由路由层走 500。
      const message = error instanceof Error ? error.message : String(error);
      this.store.finishScanRun(scanRun.id, "failed", message);
      throw error;
    } finally {
      await session?.close();
    }
  }

  private cacheHit(
    command: string,
    intent: IntentResult,
    via: "alias" | "menu" | "alias_fuzzy",
    menu: MenuRecord
  ): DiscoveryResult {
    this.store.logResolve(command, intent.systemName ?? undefined, intent.targetMenu, menu.id, menu.confidence);
    return { status: "success", intent, via, menu };
  }
}
