import { Locator, Page } from "playwright";
import { MenuCandidate, SystemRecord, VerifiedMenuCandidate } from "../types/domain.js";
import { BROWSER_ADDRESS_EXTRACTOR_SOURCE, BrowserAddressResult } from "./browser-address-extractor.js";
import { SafetyPolicy } from "./safety-policy.js";

const MENU_CLICK_TIMEOUT_MS = 1500;
const POPUP_WAIT_TIMEOUT_MS = 800;
const LOAD_STATE_TIMEOUT_MS = 3000;
const POST_CLICK_SETTLE_MS = 250;
const CONTEXT_HOVER_TIMEOUT_MS = 1200;
const CONTEXT_SETTLE_MS = 180;
const POST_CLICK_RESTORE_TIMEOUT_MS = 1200;
const CLICK_TARGET_SELECTOR =
  "a[href], button, [role='link'], [role='menuitem'], [role='button'], [data-route], [data-path], [data-url], [data-href], [onclick]";
// "强可点"目标：真正承载跳转的元素。优先于 li/[role=menuitem] 这类纯容器节点。
const STRONG_CLICK_TARGET_SELECTOR =
  "a[href], button, [role='link'], [role='button'], [data-route], [data-path], [data-url], [data-href], [onclick]";
const CLICK_TARGET_ATTR = "data-nav-click-target";

type ClickDiagnosis = "ok" | "selector_stale" | "hover_lost" | "not_clickable";

interface ClickPlan {
  clickable: boolean;
  diagnosis: ClickDiagnosis;
  locator?: Locator;
  nonce?: string | null;
  targetKind?: string;
}

export interface UrlVerificationContext {
  allCandidates?: MenuCandidate[];
}

interface ElementTargetSnapshot {
  url: string | null;
  route: string | null;
  target: string | null;
  isExpandable: boolean;
  identity: {
    dataKey: string | null;
    dataMenuId: string | null;
    ariaControls: string | null;
  };
  evidence: Record<string, unknown>;
}

interface InteractionContext {
  triggerSelector: string | null;
  triggerTitle: string | null;
  action: string | null;
}

interface NavigationIntent {
  kind: string;
  url: string;
  at: number;
}

export class UrlVerifier {
  constructor(private readonly safetyPolicy = new SafetyPolicy()) {}

  async verify(
    page: Page,
    system: SystemRecord,
    candidate: MenuCandidate,
    context: UrlVerificationContext = {}
  ): Promise<VerifiedMenuCandidate> {
    await this.ensureBrowserHelpers(page);
    await this.installNavigationIntentRecorder(page);
    const interactionContext = this.readInteractionContext(candidate);
    await this.restoreInteractionContext(page, interactionContext, candidate, context.allCandidates ?? []);
    const fromAttributes = await this.readElementTargets(page, candidate);
    const childCandidates = this.findChildren(candidate, context.allCandidates ?? []);
    const hasChildren = childCandidates.length > 0;
    const nodeKind = hasChildren || fromAttributes.isExpandable ? "expandable" : "leaf";
    const merged: MenuCandidate = {
      ...candidate,
      url: candidate.url ?? fromAttributes.url,
      route: candidate.route ?? fromAttributes.route,
      rawPayload: this.mergeRawPayload(candidate.rawPayload, {
        addressEvidence: {
          nodeKind,
          actionKind: "static_scan",
          static: fromAttributes.evidence,
          identity: fromAttributes.identity,
          hasChildren,
          childCount: childCandidates.length
        }
      })
    };

    const directUrl = merged.url && this.isMeaningfulAddress(merged.url) ? this.resolveUrl(merged.url, system.baseUrl) : null;
    if (directUrl && this.isAllowedUrl(directUrl, system)) {
      return {
        ...merged,
        url: merged.url,
        resolvedUrl: directUrl,
        openTarget: fromAttributes.target === "_blank" ? "new_page" : "same_page",
        rawPayload: this.mergeRawPayload(merged.rawPayload, {
          addressEvidence: {
            nodeKind,
            actionKind: nodeKind === "expandable" ? "own_page" : "leaf_page",
            source: "valid_static_url",
            confidence: 0.9
          }
        }),
        verified: true,
        verificationReason: "candidate_url_present"
      };
    }

    if (!merged.selector || this.safetyPolicy.isDangerousText(merged.title)) {
      return {
        ...merged,
        rawPayload: this.mergeRawPayload(merged.rawPayload, {
          addressEvidence: {
            nodeKind,
            actionKind: nodeKind === "expandable" ? "expand_only" : "unknown",
            source: "not_clickable_or_dangerous",
            confidence: 0.3
          }
        }),
        verified: false,
        verificationReason: "missing_selector_or_dangerous_text"
      };
    }

    const before = await this.snapshot(page);
    await this.clearNavigationIntents(page);
    await this.restoreInteractionContext(page, interactionContext, candidate, context.allCandidates ?? []);
    let plan = await this.planClick(page, merged.selector);
    if (!plan.clickable || !plan.locator) {
      const recoveredSelector = await this.recoverSelectorByContext(page, merged, interactionContext, context.allCandidates ?? []);
      if (recoveredSelector) {
        plan = await this.planClick(page, recoveredSelector);
      }
    }

    if (!plan.clickable || !plan.locator) {
      await this.clearClickTarget(page, plan.nonce);
      return {
        ...merged,
        rawPayload: this.mergeRawPayload(merged.rawPayload, {
          addressEvidence: {
            nodeKind,
            actionKind: nodeKind === "expandable" ? "expand_only" : "unknown",
            source: "click_failed",
            clickDiagnosis: plan.diagnosis,
            interactionContext,
            confidence: 0.35
          }
        }),
        verified: false,
        verificationReason: `click_failed:${plan.diagnosis}`
      };
    }

    const popupPromise = page.waitForEvent("popup", { timeout: POPUP_WAIT_TIMEOUT_MS }).catch(() => null);
    const clicked = await this.performClick(plan.locator);
    const popup = await popupPromise;
    await this.clearClickTarget(page, plan.nonce);

    if (!clicked) {
      return {
        ...merged,
        rawPayload: this.mergeRawPayload(merged.rawPayload, {
          addressEvidence: {
            nodeKind,
            actionKind: nodeKind === "expandable" ? "expand_only" : "unknown",
            source: "click_failed",
            clickDiagnosis: "not_clickable",
            clickTargetKind: plan.targetKind ?? null,
            interactionContext,
            confidence: 0.35
          }
        }),
        verified: false,
        verificationReason: "click_failed:not_clickable"
      };
    }

    await page.waitForLoadState("domcontentloaded", { timeout: LOAD_STATE_TIMEOUT_MS }).catch(() => undefined);
    await page.waitForTimeout(POST_CLICK_SETTLE_MS);
    const after = await this.snapshot(page);
    const intents = await this.readNavigationIntents(page, system.baseUrl);
    const allowedIntent = intents.find((intent) => this.isAllowedUrl(intent.url, system));

    if (popup) {
      await popup.waitForLoadState("domcontentloaded", { timeout: 5000 }).catch(() => undefined);
      const popupUrl = popup.url();
      await popup.close().catch(() => undefined);
      if (this.isAllowedUrl(popupUrl, system)) {
        return {
          ...merged,
          resolvedUrl: popupUrl,
          confidence: Math.max(merged.confidence, 0.86),
          openTarget: "new_page",
          rawPayload: this.mergeRawPayload(merged.rawPayload, {
          addressEvidence: this.actionEvidenceForChange(nodeKind, childCandidates, "popup_url_after_click", popupUrl)
          }),
          verified: true,
          verificationReason: "popup_url_after_click"
        };
      }
    }

    if (allowedIntent) {
      await this.restoreAfterNavigation(page, before.pageUrl, after.pageUrl, allowedIntent.url);
      return {
        ...merged,
        resolvedUrl: allowedIntent.url,
        confidence: Math.max(merged.confidence, 0.86),
        openTarget: allowedIntent.kind === "window.open" ? "new_page" : "same_page",
        rawPayload: this.mergeRawPayload(merged.rawPayload, {
          addressEvidence: this.actionEvidenceForChange(nodeKind, childCandidates, `navigation_intent:${allowedIntent.kind}`, allowedIntent.url)
        }),
        verified: true,
        verificationReason: `navigation_intent:${allowedIntent.kind}`
      };
    }

    if (this.isMeaningfulUrlChange(before.pageUrl, after.pageUrl) && this.isAllowedUrl(after.pageUrl, system)) {
      await this.restoreAfterNavigation(page, before.pageUrl, after.pageUrl, after.pageUrl);
      return {
        ...merged,
        resolvedUrl: after.pageUrl,
        confidence: Math.max(merged.confidence, 0.86),
        openTarget: "same_page",
        rawPayload: this.mergeRawPayload(merged.rawPayload, {
          addressEvidence: this.actionEvidenceForChange(nodeKind, childCandidates, "url_changed_after_click", after.pageUrl)
        }),
        verified: true,
        verificationReason: "url_changed_after_click"
      };
    }

    const changedIframe = after.iframeUrls.find((url) => !before.iframeUrls.includes(url));
    if (changedIframe && this.isAllowedUrl(changedIframe, system)) {
      return {
        ...merged,
        iframeUrl: changedIframe,
        resolvedUrl: changedIframe,
        confidence: Math.max(merged.confidence, 0.84),
        openTarget: "iframe",
        rawPayload: this.mergeRawPayload(merged.rawPayload, {
          addressEvidence: this.actionEvidenceForChange(nodeKind, childCandidates, "iframe_url_changed_after_click", changedIframe)
        }),
        verified: true,
        verificationReason: "iframe_url_changed_after_click"
      };
    }

    const route = merged.route && this.isMeaningfulAddress(merged.route) ? this.resolveUrl(merged.route, system.baseUrl) : null;
    if (route && this.isAllowedUrl(route, system)) {
      return {
        ...merged,
        resolvedUrl: route,
        confidence: Math.max(merged.confidence, 0.8),
        openTarget: "unknown",
        rawPayload: this.mergeRawPayload(merged.rawPayload, {
          addressEvidence: {
            nodeKind,
            actionKind: nodeKind === "expandable" ? "own_page" : "leaf_page",
            source: "route_resolved_from_attribute",
            confidence: 0.75
          }
        }),
        verified: true,
        verificationReason: "route_resolved_from_attribute"
      };
    }

    return {
      ...merged,
      rawPayload: this.mergeRawPayload(merged.rawPayload, {
        addressEvidence: {
          nodeKind,
          actionKind: nodeKind === "expandable" ? "expand_only" : "unknown",
          source: after.pageUrl === before.pageUrl ? "url_and_iframe_unchanged_after_click" : "url_outside_system_after_click",
          interactionContext,
          confidence: nodeKind === "expandable" ? 0.7 : 0.35
        }
      }),
      verified: false,
      verificationReason: after.pageUrl === before.pageUrl ? "url_and_iframe_unchanged_after_click" : "url_outside_system_after_click"
    };
  }

  private readInteractionContext(candidate: MenuCandidate): InteractionContext {
    if (!candidate.rawPayload) {
      return { triggerSelector: null, triggerTitle: null, action: null };
    }
    try {
      const payload = JSON.parse(candidate.rawPayload) as {
        discovery?: {
          action?: unknown;
          triggerSelector?: unknown;
          parentTitle?: unknown;
          surface?: { triggerSelector?: unknown; triggerTitle?: unknown } | null;
          relation?: { parentSelector?: unknown; parentTitle?: unknown } | null;
        };
      };
      const discovery = payload.discovery;
      const triggerSelector =
        typeof discovery?.triggerSelector === "string"
          ? discovery.triggerSelector
          : typeof discovery?.surface?.triggerSelector === "string"
            ? discovery.surface.triggerSelector
            : typeof discovery?.relation?.parentSelector === "string"
              ? discovery.relation.parentSelector
              : null;
      const triggerTitle =
        typeof discovery?.parentTitle === "string"
          ? discovery.parentTitle
          : typeof discovery?.surface?.triggerTitle === "string"
            ? discovery.surface.triggerTitle
            : typeof discovery?.relation?.parentTitle === "string"
              ? discovery.relation.parentTitle
              : null;
      const action = typeof discovery?.action === "string" ? discovery.action : null;
      return { triggerSelector, triggerTitle, action };
    } catch {
      return { triggerSelector: null, triggerTitle: null, action: null };
    }
  }

  private async restoreInteractionContext(
    page: Page,
    context: InteractionContext,
    candidate?: MenuCandidate,
    allCandidates: MenuCandidate[] = []
  ): Promise<void> {
    const selectors = this.buildAncestorHoverSelectors(candidate, allCandidates);
    if (context.triggerSelector && !selectors.includes(context.triggerSelector)) {
      selectors.push(context.triggerSelector);
    }
    for (const selector of selectors) {
      const trigger = page.locator(selector).first();
      await trigger.scrollIntoViewIfNeeded({ timeout: CONTEXT_HOVER_TIMEOUT_MS }).catch(() => undefined);
      await trigger.hover({ timeout: CONTEXT_HOVER_TIMEOUT_MS }).catch(() => undefined);
      await page.waitForTimeout(CONTEXT_SETTLE_MS).catch(() => undefined);
    }
  }

  private buildAncestorHoverSelectors(candidate?: MenuCandidate, allCandidates: MenuCandidate[] = []): string[] {
    if (!candidate?.navPath) return [];
    const ancestorPaths = candidate.navPath
      .split("/")
      .slice(0, -1)
      .map((_, index, parts) => parts.slice(0, index + 1).join("/"));
    const byPath = new Map(allCandidates.map((item) => [item.navPath, item]));
    const selectors: string[] = [];
    for (const path of ancestorPaths) {
      const ancestor = byPath.get(path);
      if (!ancestor?.selector || this.safetyPolicy.isDangerousText(ancestor.title)) continue;
      if (!selectors.includes(ancestor.selector)) selectors.push(ancestor.selector);
    }
    return selectors;
  }

  private async recoverSelectorByContext(
    page: Page,
    candidate: MenuCandidate,
    context: InteractionContext,
    allCandidates: MenuCandidate[] = []
  ): Promise<string | null> {
    if (!candidate.title || this.safetyPolicy.isDangerousText(candidate.title)) {
      return null;
    }
    await this.restoreInteractionContext(page, context, candidate, allCandidates);
    return page
      .evaluate(
        ({ title, clickTargetSelector }) => {
          const normalize = (value: string): string => value.replace(/\s+/g, " ").trim();
          const targetTitle = normalize(title);
          const isVisible = (element: Element): boolean => {
            const rect = element.getBoundingClientRect();
            const style = window.getComputedStyle(element);
            return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
          };
          const textOf = (element: Element): string =>
            normalize(element.textContent || element.getAttribute("aria-label") || element.getAttribute("title") || "");
          const cssPath = (element: Element): string => {
            const parts: string[] = [];
            let current: Element | null = element;
            while (current && current !== document.body && parts.length < 8) {
              const tag = current.tagName.toLowerCase();
              if (current.id) {
                parts.unshift(`${tag}#${CSS.escape(current.id)}`);
                break;
              }
              const cls = Array.from(current.classList)
                .slice(0, 2)
                .map((name) => `.${CSS.escape(name)}`)
                .join("");
              const siblings = Array.from(current.parentElement?.children ?? []).filter(
                (sibling) => sibling.tagName === current?.tagName
              );
              const nth = siblings.length > 1 ? `:nth-of-type(${siblings.indexOf(current) + 1})` : "";
              parts.unshift(`${tag}${cls}${nth}`);
              current = current.parentElement;
            }
            return parts.join(" > ") || "body";
          };
          const candidates = Array.from(document.querySelectorAll(clickTargetSelector))
            .filter(isVisible)
            .map((element) => {
              const text = textOf(element);
              const exact = text === targetTitle;
              const contains = text.includes(targetTitle) || targetTitle.includes(text);
              const rect = element.getBoundingClientRect();
              const menuDepth = element.closest("ul, ol, [role='menu'], [role='menubar'], [role='list']") ? 1 : 0;
              return {
                element,
                score: (exact ? 100 : contains ? 40 : 0) + menuDepth * 10 - Math.max(0, text.length - targetTitle.length)
                  - Math.max(0, rect.top < 0 ? 20 : 0)
              };
            })
            .filter((item) => item.score > 0)
            .sort((a, b) => b.score - a.score);
          return candidates[0] ? cssPath(candidates[0].element) : null;
        },
        { title: candidate.title, clickTargetSelector: CLICK_TARGET_SELECTOR }
      )
      .catch(() => null);
  }

  /**
   * 诊断节点是否真正可点，并解析"真正可点的目标"。
   * - selector 无匹配          -> selector_stale
   * - 匹配但不可见/detached     -> hover_lost
   * - 可见但向内/向外都找不到可点目标 -> not_clickable
   * 命中时，给真正的可点元素打上一次性 nonce 属性，返回基于该属性的稳定 locator。
   */
  private async planClick(page: Page, selector: string): Promise<ClickPlan> {
    const nonce = `nav_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const result = await page
      .evaluate(
        ({ selector, clickTargetSelector, strongClickTargetSelector, markerAttr, nonce }) => {
          const anchor = document.querySelector(selector);
          if (!anchor) {
            return { diagnosis: "selector_stale" as const, targetKind: null };
          }
          const isVisible = (element: Element): boolean => {
            const rect = element.getBoundingClientRect();
            const style = window.getComputedStyle(element);
            return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
          };
          if (!isVisible(anchor)) {
            return { diagnosis: "hover_lost" as const, targetKind: null };
          }
          const isActionable = (element: Element): boolean => {
            if (element.matches(clickTargetSelector)) return true;
            const style = window.getComputedStyle(element);
            return style.cursor === "pointer" || element.hasAttribute("onclick") || element.hasAttribute("tabindex");
          };
          const isExpandableContainer = (element: Element): boolean => {
            const className = String(element.getAttribute("class") || "");
            const ariaHasPopup = element.getAttribute("aria-haspopup");
            const ariaExpanded = element.getAttribute("aria-expanded");
            const ariaControls = element.getAttribute("aria-controls");
            const controlsElement = ariaControls ? document.getElementById(ariaControls) : null;
            const hasOwnedMenu = Boolean(
              element.querySelector(":scope > ul, :scope > ol, :scope > [role='menu'], :scope > [role='tree'], :scope > [role='list']")
            );
            return Boolean(
              hasOwnedMenu ||
                controlsElement ||
                ariaExpanded != null ||
                ariaHasPopup === "true" ||
                /submenu|dropdown|expand/i.test(className)
            );
          };
          const allowDescendantTarget = !isExpandableContainer(anchor);
          // 1) 向内优先找"强可点"子孙（真正承载跳转的 a[href]/button/[data-route] 等），
          //    避免点在 li/[role=menuitem] 这类容器的空白内边距上。
          if (allowDescendantTarget) {
            const strongDescendant = Array.from(anchor.querySelectorAll(strongClickTargetSelector)).find(
              (element) => isVisible(element)
            );
            if (strongDescendant) {
              strongDescendant.setAttribute(markerAttr, nonce);
              return { diagnosis: "ok" as const, targetKind: "strong_descendant" };
            }
          }
          // 2) 锚点自身就是可点元素（如它本身是 a/button）
          if (anchor.matches(strongClickTargetSelector)) {
            anchor.setAttribute(markerAttr, nonce);
            return { diagnosis: "ok" as const, targetKind: "self" };
          }
          // 3) 任意可点子孙（cursor:pointer / role=menuitem 等弱信号）
          if (allowDescendantTarget) {
            const descendant = Array.from(anchor.querySelectorAll(clickTargetSelector)).find(
              (element) => isVisible(element) && isActionable(element)
            );
            if (descendant) {
              descendant.setAttribute(markerAttr, nonce);
              return { diagnosis: "ok" as const, targetKind: "descendant" };
            }
          }
          // 4) 锚点自身可点（弱信号：cursor:pointer / role=menuitem）
          if (isActionable(anchor)) {
            anchor.setAttribute(markerAttr, nonce);
            return { diagnosis: "ok" as const, targetKind: "self_weak" };
          }
          // 5) 向外找：最近的可点祖先（不超出 document.body）
          let current: Element | null = anchor.parentElement;
          while (current && current !== document.body) {
            if (isActionable(current) && isVisible(current)) {
              current.setAttribute(markerAttr, nonce);
              return { diagnosis: "ok" as const, targetKind: "ancestor" };
            }
            current = current.parentElement;
          }
          // 6) 兜底：锚点可见但找不到更合适的可点目标，仍尝试点锚点本身
          anchor.setAttribute(markerAttr, nonce);
          return { diagnosis: "not_clickable" as const, targetKind: "anchor_fallback" };
        },
        {
          selector,
          clickTargetSelector: CLICK_TARGET_SELECTOR,
          strongClickTargetSelector: STRONG_CLICK_TARGET_SELECTOR,
          markerAttr: CLICK_TARGET_ATTR,
          nonce
        }
      )
      .catch(() => null);

    if (!result) {
      return { clickable: false, diagnosis: "selector_stale" };
    }
    if (result.diagnosis === "selector_stale" || result.diagnosis === "hover_lost") {
      return { clickable: false, diagnosis: result.diagnosis };
    }
    const locator = page.locator(`[${CLICK_TARGET_ATTR}="${nonce}"]`).first();
    return {
      clickable: true,
      diagnosis: "ok",
      locator,
      nonce,
      targetKind: result.targetKind ?? undefined
    };
  }

  /**
   * 点击解析出的目标。
   * 1) 优先 Playwright 真实点击（最接近用户行为，能触发完整事件链与导航）。
   * 2) 失败时回退到页内原生 element.click()：不移动真实鼠标，避免 hover 弹层在鼠标离开时收起，
   *    这对 CSS :hover 控制显隐的下拉菜单是必要的兜底。
   */
  private async performClick(locator: Locator): Promise<boolean> {
    const realClick = await locator
      .click({ timeout: MENU_CLICK_TIMEOUT_MS })
      .then(() => true)
      .catch(() => false);
    if (realClick) {
      return true;
    }
    return locator
      .first()
      .evaluate((element) => {
        if (element instanceof HTMLElement) {
          element.click();
          return true;
        }
        return false;
      })
      .catch(() => false);
  }

  private async clearClickTarget(page: Page, nonce?: string | null): Promise<void> {
    if (!nonce) return;
    await page
      .evaluate(
        ({ markerAttr, nonce }) => {
          document.querySelectorAll(`[${markerAttr}="${nonce}"]`).forEach((element) => element.removeAttribute(markerAttr));
        },
        { markerAttr: CLICK_TARGET_ATTR, nonce }
      )
      .catch(() => undefined);
  }

  private async installNavigationIntentRecorder(page: Page): Promise<void> {
    await page
      .evaluate(() => {
        const global = globalThis as typeof globalThis & {
          __navIntentInstalled?: boolean;
          __navIntents?: Array<{ kind: string; url: string; at: number }>;
        };
        global.__navIntents = global.__navIntents || [];
        if (global.__navIntentInstalled) return;
        global.__navIntentInstalled = true;
        const record = (kind: string, value: unknown) => {
          if (typeof value !== "string" || !value.trim()) return;
          global.__navIntents?.push({ kind, url: value, at: Date.now() });
        };
        const originalOpen = window.open.bind(window);
        window.open = ((url?: string | URL, target?: string, features?: string) => {
          if (url != null) record("window.open", String(url));
          return originalOpen(url as string | URL | undefined, target, features);
        }) as typeof window.open;
        const originalPushState = history.pushState.bind(history);
        history.pushState = ((data: unknown, unused: string, url?: string | URL | null) => {
          if (url != null) record("history.pushState", String(url));
          return originalPushState(data, unused, url);
        }) as typeof history.pushState;
        const originalReplaceState = history.replaceState.bind(history);
        history.replaceState = ((data: unknown, unused: string, url?: string | URL | null) => {
          if (url != null) record("history.replaceState", String(url));
          return originalReplaceState(data, unused, url);
        }) as typeof history.replaceState;
        document.addEventListener(
          "submit",
          (event) => {
            const form = event.target instanceof HTMLFormElement ? event.target : null;
            if (form?.action) record("form.submit", form.action);
          },
          true
        );
        document.addEventListener(
          "click",
          (event) => {
            const target = event.target instanceof Element ? event.target.closest("a[href]") : null;
            if (target instanceof HTMLAnchorElement) record("anchor.click", target.href);
          },
          true
        );
      })
      .catch(() => undefined);
  }

  private async clearNavigationIntents(page: Page): Promise<void> {
    await page
      .evaluate(() => {
        (globalThis as typeof globalThis & { __navIntents?: unknown[] }).__navIntents = [];
      })
      .catch(() => undefined);
  }

  private async readNavigationIntents(page: Page, baseUrl: string): Promise<NavigationIntent[]> {
    return page
      .evaluate((base) => {
        const values = ((globalThis as typeof globalThis & { __navIntents?: NavigationIntent[] }).__navIntents || []).slice(-12);
        return values
          .map((item) => {
            try {
              return { ...item, url: new URL(item.url, base).toString() };
            } catch {
              return null;
            }
          })
          .filter((item): item is NavigationIntent => Boolean(item));
      }, baseUrl)
      .then((intents) => intents.filter((intent) => this.isMeaningfulIntentUrl(intent.url, baseUrl)))
      .catch(() => []);
  }

  private isMeaningfulIntentUrl(url: string, baseUrl: string): boolean {
    try {
      const target = new URL(url);
      const base = new URL(baseUrl);
      const sameDocument = target.origin === base.origin && target.pathname === base.pathname && target.search === base.search;
      if (sameDocument && (!target.hash || target.hash === "#")) {
        return false;
      }
      if (sameDocument && target.hash) {
        return this.isMeaningfulAddress(target.hash);
      }
      return this.isMeaningfulAddress(url);
    } catch {
      return false;
    }
  }

  private async restoreAfterNavigation(page: Page, beforeUrl: string, afterUrl: string, resolvedUrl: string): Promise<void> {
    if (afterUrl === beforeUrl || resolvedUrl === beforeUrl) return;
    await page.goto(beforeUrl, { waitUntil: "domcontentloaded", timeout: POST_CLICK_RESTORE_TIMEOUT_MS }).catch(() => undefined);
    await page.waitForTimeout(CONTEXT_SETTLE_MS).catch(() => undefined);
  }

  private async readElementTargets(page: Page, candidate: MenuCandidate): Promise<ElementTargetSnapshot> {
    if (!candidate.selector) {
      return {
        url: null,
        route: null,
        target: null,
        isExpandable: false,
        identity: { dataKey: null, dataMenuId: null, ariaControls: null },
        evidence: {}
      };
    }
    return page
      .locator(candidate.selector)
      .first()
      .evaluate((element, addressExtractorSource) => {
        const extractAddress = eval(addressExtractorSource) as (element: Element) => BrowserAddressResult;
        const address = extractAddress(element);
        const target = address.target;
        const onclick = element.getAttribute("onclick");
        const ariaControls = element.getAttribute("aria-controls");
        const ariaExpanded = element.getAttribute("aria-expanded");
        const ariaHasPopup = element.getAttribute("aria-haspopup");
        const role = element.getAttribute("role");
        const className = String(element.getAttribute("class") || "");
        const controlsElement = ariaControls ? document.getElementById(ariaControls) : null;
        const hasOwnedMenu = Boolean(element.querySelector("ul, ol, [role='menu'], [role='tree']"));
        const isExpandable = Boolean(
          hasOwnedMenu ||
            controlsElement ||
            ariaExpanded != null ||
            ariaHasPopup === "true" ||
            /submenu|dropdown|expand/i.test(className)
        );
        return {
          url: address.url,
          route: address.route,
          target,
          isExpandable,
          identity: {
            dataKey: element.getAttribute("data-key"),
            dataMenuId: element.getAttribute("data-menu-id"),
            ariaControls
          },
          evidence: {
            address: address.evidence,
            target,
            onclick,
            role,
            className,
            ariaControls,
            ariaExpanded,
            ariaHasPopup,
            isExpandable
          }
        };
      }, BROWSER_ADDRESS_EXTRACTOR_SOURCE)
      .catch(() => ({
        url: null,
        route: null,
        target: null,
        isExpandable: false,
        identity: { dataKey: null, dataMenuId: null, ariaControls: null },
        evidence: {}
      }));
  }

  private async snapshot(page: Page) {
    const mainFrame = page.mainFrame();
    return {
      pageUrl: page.url(),
      iframeUrls: page
        .frames()
        .filter((frame) => frame !== mainFrame)
        .map((frame) => frame.url())
        .filter((url) => url && url !== "about:blank")
    };
  }

  private resolveUrl(value: string, baseUrl: string): string | null {
    try {
      return new URL(value, baseUrl).toString();
    } catch {
      return null;
    }
  }

  private isMeaningfulAddress(value: string): boolean {
    const trimmed = value.trim();
    if (!trimmed) return false;
    const lower = trimmed.toLowerCase();
    if (lower === "#" || lower === "javascript:;" || lower === "javascript:void(0)" || lower === "javascript:void(0);") {
      return false;
    }
    if (lower.startsWith("javascript:")) {
      return false;
    }
    if (trimmed.startsWith("#") && !trimmed.startsWith("#/") && !trimmed.startsWith("#!") && !trimmed.startsWith("#?")) {
      return false;
    }
    if (trimmed === "#/") {
      return false;
    }
    return true;
  }

  private isMeaningfulUrlChange(beforeUrl: string, afterUrl: string): boolean {
    if (beforeUrl === afterUrl) {
      return false;
    }
    try {
      const before = new URL(beforeUrl);
      const after = new URL(afterUrl);
      const sameDocument =
        before.origin === after.origin &&
        before.pathname === after.pathname &&
        before.search === after.search;
      if (!sameDocument) {
        return true;
      }
      if (!after.hash || after.hash === "#") {
        return false;
      }
      return this.isMeaningfulAddress(after.hash);
    } catch {
      return beforeUrl !== afterUrl;
    }
  }

  private findChildren(candidate: MenuCandidate, allCandidates: MenuCandidate[]): MenuCandidate[] {
    return allCandidates
      .filter((item) => item.parentPath === candidate.navPath)
      .sort((a, b) => (a.orderIndex ?? 0) - (b.orderIndex ?? 0));
  }

  private actionEvidenceForChange(
    nodeKind: "expandable" | "leaf",
    childCandidates: MenuCandidate[],
    source: string,
    resolvedUrl: string
  ): Record<string, unknown> {
    const defaultChild = childCandidates[0];
    return {
      nodeKind,
      actionKind: nodeKind === "expandable" && defaultChild ? "default_child" : "leaf_page",
      defaultChildPath: nodeKind === "expandable" ? defaultChild?.navPath ?? null : null,
      source,
      resolvedUrl,
      confidence: nodeKind === "expandable" && defaultChild ? 0.82 : 0.86
    };
  }

  private mergeRawPayload(existing: string | null | undefined, extra: Record<string, unknown>): string {
    let payload: Record<string, unknown> = {};
    if (existing) {
      try {
        payload = JSON.parse(existing) as Record<string, unknown>;
      } catch {
        payload = { raw: existing };
      }
    }
    return JSON.stringify({ ...payload, ...extra });
  }

  private isAllowedUrl(url: string, system: SystemRecord): boolean {
    try {
      const target = new URL(url);
      const base = new URL(system.baseUrl);
      const allowed = new Set([base.origin, ...(system.allowedOrigins ?? []).map((origin) => new URL(origin).origin)]);
      return allowed.has(target.origin);
    } catch {
      return false;
    }
  }

  private async ensureBrowserHelpers(page: Page): Promise<void> {
    await page.evaluate("globalThis.__name = globalThis.__name || ((fn) => fn)").catch(() => undefined);
  }
}
