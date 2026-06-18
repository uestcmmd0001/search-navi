import { MenuCandidate, MenuRecord, NavigationRootCandidate, ScanInstruction, TargetRegion } from "../types/domain.js";
import { BrowserRunner, BrowserSession } from "./browser-runner.js";
import { HeuristicLlmAnalyzer, LlmAnalyzer, OpenAiLlmAnalyzer } from "./llm-analyzer.js";
import { LlmClient } from "./llm-client.js";
import { LoginHandler } from "./login-handler.js";
import { EntryNavigationResult, NavigationExtractor, PageStateSnapshot } from "./navigation-extractor.js";
import { SystemStore } from "./system-store.js";
import { UrlVerifier } from "./url-verifier.js";

const DEFAULT_MAX_VERIFY_ITEMS = 120;
const DEFAULT_TIMEOUT_MS = 180000;

export interface NavigationScanOptions {
  verify?: boolean;
  maxVerifyItems?: number;
  maxItems?: number;
  maxDepth?: number;
  maxExpandTriggers?: number;
  maxBranchExpandTriggers?: number;
  expandMenus?: boolean;
  skipEntry?: boolean;
  scanMode?: "navigation" | "snapshot";
  targetRegion?: TargetRegion;
  timeoutMs?: number;
  debugRoots?: boolean;
}

export type NavigationRootDebug = Omit<NavigationRootCandidate, "avgTextLength" | "shortTextRatio" | "numericTextRatio" | "duplicateTextRatio" | "viewportAreaRatio" | "score"> & {
  avgTextLength: number;
  shortTextRatio: number;
  numericTextRatio: number;
  duplicateTextRatio: number;
  viewportAreaRatio: number;
  score?: number;
};

export type EntryNavigationDebug = Omit<EntryNavigationResult, "popupPage" | "before" | "after"> & {
  before?: PageStateSnapshot;
  after?: PageStateSnapshot;
};

export type NavigationScanResult =
  | {
      status: "success";
      intent: ScanInstruction;
      scanRunId: number;
      rootSelector?: string | null;
      effectiveRegion?: TargetRegion | null;
      entryResult?: EntryNavigationDebug;
      rootCandidates?: NavigationRootDebug[];
      menus: MenuRecord[];
      savedCount: number;
    }
  | { status: "not_found"; intent: ScanInstruction; reason: string }
  | {
      status: "failed";
      intent: ScanInstruction;
      scanRunId?: number;
      reason: string;
      effectiveRegion?: TargetRegion | null;
      entryResult?: EntryNavigationDebug;
      rootCandidates?: NavigationRootDebug[];
    };

export class NavigationScanService {
  constructor(
    private readonly store = new SystemStore(),
    private readonly browserRunner = new BrowserRunner(),
    private readonly loginHandler = new LoginHandler(),
    private readonly navigationExtractor = new NavigationExtractor(),
    private readonly urlVerifier = new UrlVerifier(),
    private readonly llmAnalyzer: LlmAnalyzer = new LlmClient().enabled
      ? new OpenAiLlmAnalyzer()
      : new HeuristicLlmAnalyzer()
  ) {}

  async scanNavigation(command: string, options: NavigationScanOptions = {}): Promise<NavigationScanResult> {
    const systems = this.store.listSystems();
    const intent = await this.llmAnalyzer.parseScanInstruction(command, systems);
    if (intent.systemId == null || !intent.systemName) {
      return { status: "not_found", intent, reason: `未识别到已注册的系统：${command}` };
    }

    const system = this.store.getSystemById(intent.systemId);
    if (!system) {
      return { status: "not_found", intent, reason: `系统不存在：${intent.systemName}` };
    }

    const scanRun = this.store.createScanRun(system.id, command, intent.targetNavigation ?? "navigation");
    let session: BrowserSession | undefined;
    let finished = false;
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let timeout: NodeJS.Timeout | undefined;
    try {
      session = await this.browserRunner.open(system);
      const closeSession = async () => {
        if (session) {
          await session.close().catch(() => undefined);
          session = undefined;
        }
      };
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          void closeSession();
          reject(new Error(`navigation scan timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      });
      const result = await Promise.race([this.executeScan(scanRun.id, command, intent, system, session, options), timeoutPromise]);
      finished = true;
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!finished) {
        this.store.finishScanRun(scanRun.id, "failed", message);
      }
      return { status: "failed", intent, scanRunId: scanRun.id, reason: message };
    } finally {
      if (timeout) clearTimeout(timeout);
      await session?.close();
    }
  }

  private async executeScan(
    scanRunId: number,
    command: string,
    intent: ScanInstruction,
    system: NonNullable<ReturnType<SystemStore["getSystemById"]>>,
    session: BrowserSession,
    options: NavigationScanOptions
  ): Promise<NavigationScanResult> {
    await this.loginHandler.loginIfNeeded(session.page, system);
    let pageForScan = session.page;
    let entryResult: EntryNavigationResult | undefined;
    if (intent.entryText && !options.skipEntry && options.scanMode !== "snapshot") {
      entryResult = await this.navigationExtractor.enterByText(pageForScan, intent.entryText);
      if (entryResult.popupPage && entryResult.changed) {
        pageForScan = entryResult.popupPage;
      }
      if (!entryResult.clicked || !entryResult.changed) {
        const reason = !entryResult.clicked
          ? `entry text not found or not clickable: ${intent.entryText}`
          : `entry click did not produce a verifiable page change: ${entryResult.reason}`;
        this.store.finishScanRun(scanRunId, "failed", reason);
        return {
          status: "failed",
          intent,
          scanRunId,
          reason,
          entryResult: this.sanitizeEntryResult(entryResult)
        };
      }
    }

    const rootCandidates = await this.navigationExtractor.getRootCandidates(pageForScan, system);
    const effectiveRegion = options.targetRegion ?? intent.targetRegion ?? undefined;
    const llmRoot = effectiveRegion ? null : await this.llmAnalyzer.chooseNavigationRoot(intent.targetNavigation, rootCandidates);
    const selectedRoot =
      system.navRootSelector ??
      (effectiveRegion
        ? this.navigationExtractor.chooseRegionRoot(rootCandidates, effectiveRegion)?.selector ?? null
        : llmRoot?.selector ?? this.navigationExtractor.chooseHeuristicRoot(rootCandidates, intent.targetNavigation)?.selector ?? null);

    if (this.requiresRegionRoot(effectiveRegion) && !selectedRoot) {
      const reason = `no matching navigation root for targetRegion=${effectiveRegion}`;
      this.store.finishScanRun(scanRunId, "failed", reason);
      return {
        status: "failed",
        intent,
        scanRunId,
        reason,
        effectiveRegion: effectiveRegion ?? null,
        ...(entryResult ? { entryResult: this.sanitizeEntryResult(entryResult) } : {}),
        ...(options.debugRoots ? { rootCandidates: this.sanitizeRootCandidates(rootCandidates) } : {})
      };
    }

    let candidates = await this.extractNavigationCandidates(pageForScan, system, selectedRoot, options, effectiveRegion);
    if (candidates.length === 0) {
      await pageForScan.waitForLoadState("domcontentloaded", { timeout: 5000 }).catch(() => undefined);
      await pageForScan.waitForTimeout(800).catch(() => undefined);
      candidates = await this.extractNavigationCandidates(pageForScan, system, selectedRoot, options, effectiveRegion);
    }
    if (candidates.length === 0) {
      this.store.finishScanRun(scanRunId, "failed", "no navigation candidates extracted");
      return {
        status: "failed",
        intent,
        scanRunId,
        reason: "未抓取到导航菜单候选",
        effectiveRegion: effectiveRegion ?? null,
        ...(entryResult ? { entryResult: this.sanitizeEntryResult(entryResult) } : {}),
        ...(options.debugRoots ? { rootCandidates: this.sanitizeRootCandidates(rootCandidates) } : {})
      };
    }

    const verified =
      options.verify === false
        ? candidates.map((candidate) => markUnverified(candidate, "verification_skipped"))
        : await this.verifyCandidates(pageForScan, system, candidates, options.maxVerifyItems ?? DEFAULT_MAX_VERIFY_ITEMS);
    const currentRun = this.store.getScanRun(scanRunId);
    if (currentRun?.status !== "running") {
      return {
        status: "failed",
        intent,
        scanRunId,
        reason: `scan run is no longer active: ${currentRun?.status ?? "missing"}`,
        effectiveRegion: effectiveRegion ?? null,
        ...(entryResult ? { entryResult: this.sanitizeEntryResult(entryResult) } : {}),
        ...(options.debugRoots ? { rootCandidates: this.sanitizeRootCandidates(rootCandidates) } : {})
      };
    }
    const saved = this.store.upsertMenus(system.id, verified, scanRunId);
    for (const menu of saved) {
      const aliases = await this.llmAnalyzer.generateAliases(menu).catch(() => []);
      for (const alias of aliases) {
        this.store.addAlias(menu.id, alias, menu.source, menu.confidence);
      }
    }
    this.store.finishScanRun(scanRunId, "success");
    return {
      status: "success",
      intent,
      scanRunId,
      rootSelector: selectedRoot,
      effectiveRegion: effectiveRegion ?? null,
      ...(entryResult ? { entryResult: this.sanitizeEntryResult(entryResult) } : {}),
      ...(options.debugRoots ? { rootCandidates: this.sanitizeRootCandidates(rootCandidates) } : {}),
      menus: saved,
      savedCount: saved.length
    };
  }

  private async extractNavigationCandidates(
    pageForScan: BrowserSession["page"],
    system: NonNullable<ReturnType<SystemStore["getSystemById"]>>,
    selectedRoot: string | null,
    options: NavigationScanOptions,
    effectiveRegion: TargetRegion | undefined
  ): Promise<MenuCandidate[]> {
    return this.navigationExtractor.extract(pageForScan, system, selectedRoot, {
      expandMenus: options.expandMenus ?? (options.verify !== false && options.scanMode !== "snapshot"),
      maxItems: options.maxItems ?? (options.verify === false || options.scanMode === "snapshot" ? 80 : undefined),
      maxDepth: options.maxDepth,
      maxExpandTriggers: options.maxExpandTriggers,
      maxBranchExpandTriggers: options.maxBranchExpandTriggers,
      targetRegion: effectiveRegion
    });
  }

  private requiresRegionRoot(region?: TargetRegion): boolean {
    return Boolean(region && region !== "all_visible");
  }

  private sanitizeEntryResult(result: EntryNavigationResult): EntryNavigationDebug {
    const { popupPage, ...safe } = result;
    void popupPage;
    return safe;
  }

  private sanitizeRootCandidates(candidates: Awaited<ReturnType<NavigationExtractor["getRootCandidates"]>>): NavigationRootDebug[] {
    return candidates.map((candidate) => ({
      index: candidate.index,
      selector: candidate.selector,
      itemCount: candidate.itemCount,
      visibleItemCount: candidate.visibleItemCount,
      avgTextLength: Number(candidate.avgTextLength.toFixed(2)),
      shortTextRatio: Number(candidate.shortTextRatio.toFixed(3)),
      numericTextRatio: Number(candidate.numericTextRatio.toFixed(3)),
      duplicateTextRatio: Number(candidate.duplicateTextRatio.toFixed(3)),
      depthScore: candidate.depthScore,
      locationHint: candidate.locationHint,
      layoutHint: candidate.layoutHint,
      roleHint: candidate.roleHint,
      viewportAreaRatio: Number(candidate.viewportAreaRatio.toFixed(3)),
      isBodyLike: candidate.isBodyLike,
      isScrollable: candidate.isScrollable,
      score: candidate.score == null ? undefined : Number(candidate.score.toFixed(2)),
      textSample: candidate.textSample.slice(0, 160)
    }));
  }

  private async verifyCandidates(
    page: Parameters<UrlVerifier["verify"]>[0],
    system: Parameters<UrlVerifier["verify"]>[1],
    candidates: MenuCandidate[],
    maxVerifyItems: number
  ): Promise<MenuCandidate[]> {
    const limit = Math.max(0, maxVerifyItems);
    const verificationQueue = buildVerificationQueue(candidates);
    const selectedIndexes = new Set(verificationQueue.slice(0, limit).map((item) => item.index));
    const verifiedByIndex = new Map<number, MenuCandidate>();

    for (const { index, candidate, priority } of verificationQueue.slice(0, limit)) {
      const result = await this.urlVerifier.verify(page, system, candidate, { allCandidates: candidates }).catch(() => ({
        ...candidate,
        verified: false,
        verificationReason: "verify_exception"
      }));
      verifiedByIndex.set(index, {
        ...candidate,
        ...result,
        confidence: result.verified ? Math.max(result.confidence, candidate.confidence) : candidate.confidence,
        rawPayload: mergeRawPayload(result.rawPayload ?? candidate.rawPayload, {
          verified: result.verified,
          verificationReason: result.verificationReason,
          verificationPriority: priority
        })
      });
    }

    return candidates.map((candidate, index) =>
      selectedIndexes.has(index)
        ? verifiedByIndex.get(index) ?? markUnverified(candidate, "verify_exception")
        : markUnverified(candidate, "verification_limit_skipped")
    );
  }
}

type VerificationPriority = "leaf_child" | "leaf_root" | "branch_child" | "branch_root";

function buildVerificationQueue(candidates: MenuCandidate[]): Array<{ index: number; candidate: MenuCandidate; priority: VerificationPriority }> {
  const parentPaths = new Set(candidates.map((candidate) => candidate.parentPath).filter((value): value is string => Boolean(value)));
  return candidates
    .map((candidate, index) => ({
      index,
      candidate,
      priority: getVerificationPriority(candidate, parentPaths)
    }))
    .sort((a, b) => {
      const priorityDiff = priorityRank(a.priority) - priorityRank(b.priority);
      if (priorityDiff !== 0) return priorityDiff;
      const levelDiff = (b.candidate.level ?? 0) - (a.candidate.level ?? 0);
      if (levelDiff !== 0) return levelDiff;
      const orderDiff = (a.candidate.orderIndex ?? a.index) - (b.candidate.orderIndex ?? b.index);
      if (orderDiff !== 0) return orderDiff;
      return a.index - b.index;
    });
}

function getVerificationPriority(candidate: MenuCandidate, parentPaths: Set<string>): VerificationPriority {
  const hasChildren = parentPaths.has(candidate.navPath);
  const isChild = candidate.level > 1 || Boolean(candidate.parentPath);
  if (isChild && !hasChildren) return "leaf_child";
  if (!isChild && !hasChildren) return "leaf_root";
  if (isChild) return "branch_child";
  return "branch_root";
}

function priorityRank(priority: VerificationPriority): number {
  switch (priority) {
    case "leaf_child":
      return 0;
    case "leaf_root":
      return 1;
    case "branch_child":
      return 2;
    case "branch_root":
      return 3;
  }
}

function markUnverified(candidate: MenuCandidate, reason: string): MenuCandidate {
  return {
    ...candidate,
    rawPayload: mergeRawPayload(candidate.rawPayload, {
      verified: false,
      verificationReason: reason
    })
  };
}

function mergeRawPayload(existing: string | null | undefined, extra: unknown): string {
  let payload: Record<string, unknown> = {};
  if (existing) {
    try {
      payload = JSON.parse(existing) as Record<string, unknown>;
    } catch {
      payload = { raw: existing };
    }
  }
  return JSON.stringify({ ...payload, verification: extra });
}
