import { Page } from "playwright";
import { MenuCandidate } from "../types/domain.js";
import { SafetyPolicy } from "./safety-policy.js";

export interface BranchTraversalNode {
  candidate: MenuCandidate;
  parentPath?: string | null;
  children: BranchTraversalNode[];
}

export interface BranchTraversalResult {
  roots: BranchTraversalNode[];
  candidates: MenuCandidate[];
}

export interface BranchPrimaryNavItem {
  title: string;
  selector: string;
  identityKey: string;
  orderIndex: number;
}

export interface BranchPrimaryNavSnapshot {
  rootSelector: string | null;
  rootIdentity: string | null;
  items: BranchPrimaryNavItem[];
}

export interface BranchTraversalDelegate {
  capturePageState(page: Page): Promise<{ structureHash: string }>;
  visibleClickableKeys(page: Page): Promise<string[]>;
  visibleMenuContainerKeys(page: Page): Promise<string[]>;
  closeTransientMenus(page: Page): Promise<void>;
  collectSubmenuCandidatesForTrigger(input: {
    page: Page;
    selectedRoot: string | null;
    trigger: MenuCandidate;
    triggerSelector: string;
    beforeVisibleKeys: string[];
    beforeContainerKeys: string[];
    claimedSurfaceKeys: string[];
    primarySnapshot: BranchPrimaryNavSnapshot;
    maxItems: number;
    maxDepth: number;
  }): Promise<MenuCandidate[]>;
  collectNearbyVisibleMenuCandidates(input: {
    page: Page;
    selectedRoot: string | null;
    trigger: MenuCandidate;
    triggerSelector: string;
    beforeVisibleKeys: string[];
    beforeContainerKeys: string[];
    claimedSurfaceKeys: string[];
    primarySnapshot: BranchPrimaryNavSnapshot;
    maxItems: number;
    maxDepth: number;
  }): Promise<MenuCandidate[]>;
}

export interface MenuBranchTraverserOptions {
  maxExpandTriggers: number;
  maxBranchExpandTriggers?: number;
  safetyPolicy?: SafetyPolicy;
}

export class MenuBranchTraverser {
  private readonly safetyPolicy: SafetyPolicy;

  constructor(
    private readonly delegate: BranchTraversalDelegate,
    options: MenuBranchTraverserOptions
  ) {
    this.safetyPolicy = options.safetyPolicy ?? new SafetyPolicy();
    this.maxExpandTriggers = options.maxExpandTriggers;
    this.maxBranchExpandTriggers = options.maxBranchExpandTriggers ?? options.maxExpandTriggers;
  }

  private readonly maxExpandTriggers: number;
  private readonly maxBranchExpandTriggers: number;

  async traverse(input: {
    page: Page;
    selectedRoot: string | null;
    baseCandidates: MenuCandidate[];
    maxItems: number;
    maxDepth: number;
  }): Promise<BranchTraversalResult> {
    const primarySnapshot = this.buildPrimaryNavSnapshot(input.selectedRoot, input.baseCandidates);
    const triggers = input.baseCandidates
      .filter((candidate) => candidate.selector && candidate.level === 1 && !this.safetyPolicy.isDangerousText(candidate.title))
      .slice(0, this.maxExpandTriggers);
    const rows: MenuCandidate[] = [];
    const claimedSurfaces = new Set<string>();

    for (const trigger of triggers) {
      if (rows.length >= input.maxItems) break;
      const branchProcessed = new Set<string>();
      await this.expandBranch({
        ...input,
        trigger,
        rows,
        allCandidates: input.baseCandidates,
        claimedSurfaces,
        primarySnapshot,
        processed: branchProcessed
      });
    }

    await input.page.keyboard.press("Escape").catch(() => undefined);
    return {
      roots: this.buildResultTree(input.baseCandidates, rows),
      candidates: rows
    };
  }

  private async expandBranch(input: {
    page: Page;
    selectedRoot: string | null;
    baseCandidates: MenuCandidate[];
    allCandidates: MenuCandidate[];
    trigger: MenuCandidate;
    rows: MenuCandidate[];
    claimedSurfaces: Set<string>;
    primarySnapshot: BranchPrimaryNavSnapshot;
    processed: Set<string>;
    maxItems: number;
    maxDepth: number;
  }): Promise<void> {
    if (!input.trigger.selector || input.rows.length >= input.maxItems) return;
    if (input.trigger.level >= input.maxDepth) return;
    if (input.processed.size >= this.maxBranchExpandTriggers) return;
    const triggerIdentity = this.candidateIdentityKey(input.trigger);
    if (input.processed.has(triggerIdentity)) return;
    input.processed.add(triggerIdentity);

    await this.delegate.closeTransientMenus(input.page);
    await this.restoreAncestorHoverChain(input.page, input.trigger, input.allCandidates);

    const expanded = await this.expandTriggerWithKnownElementFallback(input);
    input.rows.push(...expanded);
    input.allCandidates.push(...expanded);

    for (const row of expanded) {
      const claim = this.claimFromCandidate(row);
      if (claim) {
        input.claimedSurfaces.add(claim.key);
      }
    }

    for (const row of expanded) {
      if (input.rows.length >= input.maxItems) break;
      if (!this.shouldPrioritizeBranchExpansion(row, input.maxDepth)) continue;
      await this.expandBranch({
        ...input,
        trigger: row
      });
    }
  }

  private async expandTrigger(input: {
    page: Page;
    selectedRoot: string | null;
    trigger: MenuCandidate;
    rows: MenuCandidate[];
    claimedSurfaces: Set<string>;
    primarySnapshot: BranchPrimaryNavSnapshot;
    maxItems: number;
    maxDepth: number;
  }): Promise<MenuCandidate[]> {
    if (!input.trigger.selector) return [];
    const triggerSelector = input.trigger.selector;
    const locator = input.page.locator(triggerSelector).first();
    const before = await this.delegate.capturePageState(input.page).catch(() => null);
    const beforeVisibleKeys = await this.delegate.visibleClickableKeys(input.page).catch(() => []);
    const beforeContainerKeys = await this.delegate.visibleMenuContainerKeys(input.page).catch(() => []);
    await this.hoverInteractable(locator, 1200);
    await input.page.waitForTimeout(250);
    const afterHover = await this.delegate.capturePageState(input.page).catch(() => null);

    let expanded = await this.delegate.collectSubmenuCandidatesForTrigger({
      page: input.page,
      selectedRoot: input.selectedRoot,
      trigger: input.trigger,
      triggerSelector,
      beforeVisibleKeys,
      beforeContainerKeys,
      claimedSurfaceKeys: [...input.claimedSurfaces],
      primarySnapshot: input.primarySnapshot,
      maxItems: input.maxItems - input.rows.length,
      maxDepth: input.maxDepth
    });

    if (expanded.length === 0 && before && afterHover && before.structureHash === afterHover.structureHash) {
      await locator.focus({ timeout: 800 }).catch(() => undefined);
      await input.page.waitForTimeout(150);
      expanded = await this.delegate.collectSubmenuCandidatesForTrigger({
        page: input.page,
        selectedRoot: input.selectedRoot,
        trigger: input.trigger,
        triggerSelector,
        beforeVisibleKeys,
        beforeContainerKeys,
        claimedSurfaceKeys: [...input.claimedSurfaces],
        primarySnapshot: input.primarySnapshot,
        maxItems: input.maxItems - input.rows.length,
        maxDepth: input.maxDepth
      });
    }

    if (expanded.length === 0) {
      expanded = await this.delegate.collectNearbyVisibleMenuCandidates({
        page: input.page,
        selectedRoot: input.selectedRoot,
        trigger: input.trigger,
        triggerSelector,
        beforeVisibleKeys,
        beforeContainerKeys,
        claimedSurfaceKeys: [...input.claimedSurfaces],
        primarySnapshot: input.primarySnapshot,
        maxItems: input.maxItems - input.rows.length,
        maxDepth: input.maxDepth
      });
    }

    return expanded;
  }

  private async expandTriggerWithKnownElementFallback(input: {
    page: Page;
    selectedRoot: string | null;
    trigger: MenuCandidate;
    rows: MenuCandidate[];
    allCandidates: MenuCandidate[];
    claimedSurfaces: Set<string>;
    primarySnapshot: BranchPrimaryNavSnapshot;
    maxItems: number;
    maxDepth: number;
  }): Promise<MenuCandidate[]> {
    const rawExpanded = this.filterCandidatesForTrigger(await this.expandTrigger(input), input.trigger);
    const expanded = this.filterAlreadyKnownElements(rawExpanded, input.allCandidates);
    if (expanded.length > 0 || rawExpanded.length === 0 || !input.trigger.selector) {
      return expanded;
    }

    const triggerSelector = input.trigger.selector;
    const beforeVisibleKeys = await this.delegate.visibleClickableKeys(input.page).catch(() => []);
    const beforeContainerKeys = await this.delegate.visibleMenuContainerKeys(input.page).catch(() => []);
    const fallback = this.filterCandidatesForTrigger(
      await this.delegate.collectNearbyVisibleMenuCandidates({
        page: input.page,
        selectedRoot: input.selectedRoot,
        trigger: input.trigger,
        triggerSelector,
        beforeVisibleKeys,
        beforeContainerKeys,
        claimedSurfaceKeys: [...input.claimedSurfaces],
        primarySnapshot: input.primarySnapshot,
        maxItems: input.maxItems - input.rows.length,
        maxDepth: input.maxDepth
      }),
      input.trigger
    );
    return this.filterAlreadyKnownElements(fallback, input.allCandidates);
  }

  private filterCandidatesForTrigger(candidates: MenuCandidate[], trigger: MenuCandidate): MenuCandidate[] {
    return candidates.filter((candidate) => {
      if (!candidate.rawPayload || !trigger.selector) return true;
      try {
        const payload = JSON.parse(candidate.rawPayload) as { discovery?: { triggerSelector?: unknown } };
        const triggerSelector = payload.discovery?.triggerSelector;
        return typeof triggerSelector !== "string" || triggerSelector === trigger.selector;
      } catch {
        return true;
      }
    });
  }

  private filterAlreadyKnownElements(candidates: MenuCandidate[], knownCandidates: MenuCandidate[]): MenuCandidate[] {
    const knownByElement = new Map<string, string>();
    for (const candidate of knownCandidates) {
      const key = this.elementIdentityKey(candidate);
      if (key) knownByElement.set(key, candidate.navPath);
    }
    return candidates.filter((candidate) => {
      const key = this.elementIdentityKey(candidate);
      if (!key) return true;
      const knownPath = knownByElement.get(key);
      return !knownPath || knownPath === candidate.navPath;
    });
  }

  private async restoreAncestorHoverChain(page: Page, trigger: MenuCandidate, candidates: MenuCandidate[]): Promise<void> {
    const ancestorPaths = trigger.navPath
      .split("/")
      .slice(0, -1)
      .map((_, index, parts) => parts.slice(0, index + 1).join("/"));
    for (const navPath of ancestorPaths) {
      const ancestor = candidates.find((candidate) => candidate.navPath === navPath && candidate.selector);
      if (!ancestor?.selector) continue;
      await this.hoverInteractable(page.locator(ancestor.selector).first(), 900);
      await page.waitForTimeout(120).catch(() => undefined);
    }
  }

  private async hoverInteractable(locator: ReturnType<Page["locator"]>, timeout: number): Promise<void> {
    await locator.scrollIntoViewIfNeeded({ timeout }).catch(() => undefined);
    await locator.hover({ timeout }).catch(() => undefined);
  }

  private buildPrimaryNavSnapshot(selectedRoot: string | null, baseCandidates: MenuCandidate[]): BranchPrimaryNavSnapshot {
    const items = baseCandidates
      .filter((candidate) => candidate.selector && candidate.level === 1)
      .map((candidate) => ({
        title: candidate.title,
        selector: candidate.selector as string,
        identityKey: this.candidateIdentityKey(candidate),
        orderIndex: candidate.orderIndex ?? 0
      }))
      .sort((a, b) => a.orderIndex - b.orderIndex);
    return {
      rootSelector: selectedRoot,
      rootIdentity: selectedRoot ? `root|${selectedRoot}` : null,
      items
    };
  }

  private isPotentialExpandableCandidate(candidate: MenuCandidate): boolean {
    if (!candidate.selector) return false;
    if (!candidate.rawPayload) return true;
    try {
      const payload = JSON.parse(candidate.rawPayload) as {
        className?: unknown;
        role?: unknown;
        ariaHaspopup?: unknown;
        ariaExpanded?: unknown;
        ariaControls?: unknown;
        childMenuCount?: unknown;
      };
      const className = typeof payload.className === "string" ? payload.className : "";
      if (/submenu|dropdown|expand|has-children|parent/i.test(className)) return true;
      if (payload.ariaHaspopup === "true" || payload.ariaHaspopup === "menu") return true;
      if (payload.ariaExpanded === "true" || payload.ariaExpanded === "false") return true;
      if (typeof payload.ariaControls === "string" && payload.ariaControls.length > 0) return true;
      if (typeof payload.childMenuCount === "number" && payload.childMenuCount > 0) return true;
      return false;
    } catch {
      return true;
    }
  }

  private shouldPrioritizeBranchExpansion(candidate: MenuCandidate, maxDepth: number): boolean {
    if (!candidate.selector || candidate.level >= maxDepth) return false;
    if (!this.isPotentialExpandableCandidate(candidate)) return false;
    if (!candidate.rawPayload) return true;
    try {
      const payload = JSON.parse(candidate.rawPayload) as { discovery?: { action?: unknown } };
      return payload.discovery?.action === "hover" || payload.discovery?.action === "nearby_scan";
    } catch {
      return true;
    }
  }

  private claimFromCandidate(candidate: MenuCandidate): { key: string; score: number } | null {
    if (!candidate.rawPayload) {
      return null;
    }
    try {
      const payload = JSON.parse(candidate.rawPayload) as {
        discovery?: {
          surface?: { contentSignature?: unknown } | null;
          relation?: { score?: unknown } | null;
        };
      };
      const key = payload.discovery?.surface?.contentSignature;
      if (typeof key !== "string" || !key) {
        return null;
      }
      const score = typeof payload.discovery?.relation?.score === "number" ? payload.discovery.relation.score : candidate.confidence;
      return { key, score };
    } catch {
      return null;
    }
  }

  private candidateIdentityKey(candidate: Pick<MenuCandidate, "title" | "selector">): string {
    return `${candidate.selector ?? ""}|${candidate.title.replace(/\s+/g, " ").trim()}`;
  }

  private elementIdentityKey(candidate: Pick<MenuCandidate, "title" | "selector">): string | null {
    if (!candidate.selector) return null;
    return `${candidate.selector}|${candidate.title.replace(/\s+/g, " ").trim()}`;
  }

  private buildResultTree(baseCandidates: MenuCandidate[], expandedCandidates: MenuCandidate[]): BranchTraversalNode[] {
    const byPath = new Map<string, BranchTraversalNode>();
    for (const candidate of [...baseCandidates, ...expandedCandidates]) {
      byPath.set(candidate.navPath, {
        candidate,
        parentPath: candidate.parentPath ?? null,
        children: []
      });
    }
    const roots: BranchTraversalNode[] = [];
    for (const node of byPath.values()) {
      const parent = node.parentPath ? byPath.get(node.parentPath) : undefined;
      if (parent && parent !== node) {
        parent.children.push(node);
      } else if (node.candidate.level === 1) {
        roots.push(node);
      }
    }
    const sortNodes = (nodes: BranchTraversalNode[]) => {
      nodes.sort((a, b) => (a.candidate.orderIndex ?? 0) - (b.candidate.orderIndex ?? 0));
      for (const node of nodes) sortNodes(node.children);
    };
    sortNodes(roots);
    return roots;
  }
}
