import { Locator, Page } from "playwright";
import {
  MenuCandidate,
  NavigationRelation,
  NavigationRootCandidate,
  NavigationSurface,
  SystemRecord,
  TargetRegion
} from "../types/domain.js";
import { SafetyPolicy } from "./safety-policy.js";
import { scoreMatch } from "./text-match.js";
import { BROWSER_ADDRESS_EXTRACTOR_SOURCE, BrowserAddressResult } from "./browser-address-extractor.js";
import { BranchPrimaryNavSnapshot, MenuBranchTraverser } from "./menu-branch-traverser.js";

const ROOT_SELECTOR =
  "nav, aside, header, main, [role='navigation'], [role='menu'], [role='menubar'], [role='tree'], [role='list'], ul, ol, .menu, .nav, .navbar, .sidebar, .sider, .ant-menu, .el-menu, .arco-menu, .layui-nav";
const CLICKABLE_SELECTOR =
  "a, button, [role='menuitem'], [role='link'], [data-menu-id], [data-menu-key], [data-route], [data-path], [data-url]";
const EXPANDABLE_SELECTOR =
  ".ant-menu-submenu-title, .el-sub-menu__title, .arco-menu-inline-header, .layui-nav-item, [aria-haspopup='true'], [aria-expanded='false']";
const MAX_ROOTS = 8;
const MAX_EXPANDABLES = 240;
const MAX_ITEMS = 1000;
const MAX_DEPTH = 8;
const MAX_EXPAND_TRIGGERS = 240;
const MAX_BRANCH_EXPAND_TRIGGERS = 80;
const ENTRY_POPUP_WAIT_MS = 1200;

export interface PageStateSnapshot {
  pageUrl: string;
  frameUrls: string[];
  visibleClickableCount: number;
  rootCandidateCount: number;
  structureHash: string;
  rootStructureHash: string;
}

export interface EntryNavigationResult {
  clicked: boolean;
  changed: boolean;
  reason: string;
  matchedSelector?: string | null;
  popupUrl?: string | null;
  before?: PageStateSnapshot;
  after?: PageStateSnapshot;
  popupPage?: Page | null;
}

type SurfaceEvidence = NavigationSurface;
type RelationEvidence = NavigationRelation;

export class NavigationExtractor {
  constructor(private readonly safetyPolicy = new SafetyPolicy()) {}

  async capturePageState(page: Page): Promise<PageStateSnapshot> {
    await this.ensureBrowserHelpers(page);
    const dom = await page.evaluate(
      ({ rootSelector, clickableSelector }) => {
        const cssPath = (element: Element): string => {
          const parts: string[] = [];
          let current: Element | null = element;
          while (current && current !== document.body && parts.length < 5) {
            const tag = current.tagName.toLowerCase();
            const id = current.id ? `#${CSS.escape(current.id)}` : "";
            const cls = Array.from(current.classList)
              .slice(0, 2)
              .map((name) => `.${CSS.escape(name)}`)
              .join("");
            parts.unshift(`${tag}${id}${cls}`);
            current = current.parentElement;
          }
          return parts.join(" > ") || "body";
        };

        const isVisible = (element: Element): boolean => {
          const rect = element.getBoundingClientRect();
          const style = window.getComputedStyle(element);
          return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
        };

        const textOf = (element: Element): string => {
          return (element.textContent || element.getAttribute("aria-label") || element.getAttribute("title") || "")
            .replace(/\s+/g, " ")
            .trim();
        };

        const hash = (input: string): string => {
          let value = 2166136261;
          for (let index = 0; index < input.length; index += 1) {
            value ^= input.charCodeAt(index);
            value = Math.imul(value, 16777619);
          }
          return (value >>> 0).toString(16);
        };

        const clickables = Array.from(document.querySelectorAll(clickableSelector)).filter(isVisible);
        const clickableSignature = clickables
          .slice(0, 160)
          .map((element) => {
            const rect = element.getBoundingClientRect();
            const href = element.getAttribute("href") || element.getAttribute("data-url") || element.getAttribute("data-route") || "";
            return [
              cssPath(element),
              textOf(element).slice(0, 48),
              href.slice(0, 96),
              Math.round(rect.left / 16),
              Math.round(rect.top / 16),
              Math.round(rect.width / 16),
              Math.round(rect.height / 16)
            ].join("|");
          })
          .join("\n");

        const roots = Array.from(document.querySelectorAll(rootSelector)).filter(isVisible);
        const rootSignature = roots
          .slice(0, 80)
          .map((element) => {
            const rect = element.getBoundingClientRect();
            const role = element.getAttribute("role") || "";
            const clickableCount = element.querySelectorAll(clickableSelector).length;
            return [
              cssPath(element),
              role,
              clickableCount,
              Math.round(rect.left / 24),
              Math.round(rect.top / 24),
              Math.round(rect.width / 24),
              Math.round(rect.height / 24)
            ].join("|");
          })
          .join("\n");

        return {
          visibleClickableCount: clickables.length,
          rootCandidateCount: roots.length,
          structureHash: hash(clickableSignature),
          rootStructureHash: hash(rootSignature)
        };
      },
      { rootSelector: ROOT_SELECTOR, clickableSelector: CLICKABLE_SELECTOR }
    );

    const frameUrls = page
      .frames()
      .map((frame) => frame.url())
      .filter((url) => url && url !== "about:blank");
    return {
      pageUrl: page.url(),
      frameUrls,
      ...dom
    };
  }

  async getRootCandidates(page: Page, system: SystemRecord): Promise<NavigationRootCandidate[]> {
    await this.ensureBrowserHelpers(page);
    const candidates = await page.evaluate(
      ({ rootSelector, configuredSelector, clickableSelector }) => {
        const cssPath = (element: Element): string => {
          const parts: string[] = [];
          let current: Element | null = element;
          while (current && current !== document.body && parts.length < 6) {
            const tag = current.tagName.toLowerCase();
            const id = current.id ? `#${CSS.escape(current.id)}` : "";
            const classes = Array.from(current.classList)
              .slice(0, 2)
              .map((name) => `.${CSS.escape(name)}`)
              .join("");
            parts.unshift(`${tag}${id}${classes}`);
            current = current.parentElement;
          }
          return parts.join(" > ") || "body";
        };

        const textOf = (element: Element): string => (element.textContent || "").replace(/\s+/g, " ").trim();

        const fallbackRoot = document.body ?? document.documentElement;
        if (!fallbackRoot) {
          return [];
        }
        function isVisible(element: Element): boolean {
          const rect = element.getBoundingClientRect();
          const style = window.getComputedStyle(element);
          return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
        }

        const numericRatio = (text: string): number => {
          if (!text) return 0;
          const chars = Array.from(text.replace(/\s+/g, ""));
          if (chars.length === 0) return 0;
          return chars.filter((char) => /\d/.test(char)).length / chars.length;
        };

        const layoutHint = (element: Element): "horizontal" | "vertical" | "grid" | "tree" | "table" | "unknown" => {
          const role = element.getAttribute("role") || "";
          const tag = element.tagName.toLowerCase();
          const cls = String(element.className || "").toLowerCase();
          if (tag === "table" || element.querySelector("table") || role === "table" || role === "grid") return "table";
          if (role === "tree" || cls.includes("tree")) return "tree";
          const items = Array.from(element.querySelectorAll(clickableSelector)).filter(isVisible).slice(0, 20);
          if (items.length < 2) return "unknown";
          const rects = items.map((item) => item.getBoundingClientRect());
          const distinctRows = new Set(rects.map((rect) => Math.round(rect.top / 16))).size;
          const distinctCols = new Set(rects.map((rect) => Math.round(rect.left / 16))).size;
          if (distinctRows >= 2 && distinctCols >= 2) return "grid";
          if (distinctRows <= 2 && distinctCols > distinctRows) return "horizontal";
          if (distinctCols <= 2 && distinctRows > distinctCols) return "vertical";
          return "unknown";
        };

        const roleHint = (element: Element): "nav" | "menu" | "list" | "tree" | "table" | "unknown" => {
          const role = element.getAttribute("role") || "";
          const tag = element.tagName.toLowerCase();
          const cls = String(element.className || "").toLowerCase();
          if (tag === "nav" || role === "navigation") return "nav";
          if (role === "menu" || cls.includes("menu")) return "menu";
          if (role === "tree" || cls.includes("tree")) return "tree";
          if (tag === "table" || role === "table" || role === "grid" || element.querySelector("table")) return "table";
          if (["ul", "ol"].includes(tag) || role === "list") return "list";
          return "unknown";
        };

        const roots = configuredSelector
          ? Array.from(document.querySelectorAll(configuredSelector))
          : Array.from(document.querySelectorAll(rootSelector));
        const rootSet = Array.from(new Set(roots.length > 0 ? roots : [fallbackRoot]));
        const viewportArea = Math.max(1, window.innerWidth * window.innerHeight);

        return rootSet.map((root, index) => {
          const rect = root.getBoundingClientRect();
          const clickables = Array.from(root.querySelectorAll(clickableSelector));
          const visibleClickables = clickables.filter(isVisible);
          const texts = visibleClickables.map(textOf).filter(Boolean);
          const uniqueTextCount = new Set(texts).size;
          const avgTextLength = texts.length ? texts.reduce((sum, text) => sum + text.length, 0) / texts.length : 0;
          const textSample = textOf(root).slice(0, 240);
          const centerY = rect.top + rect.height / 2;
          const centerX = rect.left + rect.width / 2;
          const locationHint: "top" | "side" | "main" | "unknown" =
            rect.top < 180
              ? "top"
              : rect.left < 260
                ? "side"
                : centerY < window.innerHeight && centerX < window.innerWidth
                  ? "main"
                  : "unknown";
          const depthScore = root.querySelectorAll("ul ul, ol ol, [role='menu'] [role='menu']").length;
          return {
            index,
            selector: cssPath(root),
            textSample,
            itemCount: clickables.length,
            visibleItemCount: visibleClickables.length,
            avgTextLength,
            shortTextRatio: texts.length ? texts.filter((text) => text.length <= 20).length / texts.length : 0,
            numericTextRatio: numericRatio(texts.join(" ")),
            duplicateTextRatio: texts.length ? 1 - uniqueTextCount / texts.length : 0,
            depthScore,
            locationHint,
            layoutHint: layoutHint(root),
            roleHint: roleHint(root),
            viewportAreaRatio: Math.min(1, Math.max(0, (rect.width * rect.height) / viewportArea)),
            isBodyLike: root === document.body || root === document.documentElement,
            isScrollable: root.scrollHeight > root.clientHeight + 20 || root.scrollWidth > root.clientWidth + 20
          };
        }).filter((candidate) => candidate.visibleItemCount > 0 || candidate.isBodyLike);
      },
      { rootSelector: ROOT_SELECTOR, configuredSelector: system.navRootSelector ?? null, clickableSelector: CLICKABLE_SELECTOR }
    );
    return candidates
      .map((candidate) => ({
        ...candidate,
        score: this.scoreGenericRoot(candidate)
      }))
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
      .slice(0, MAX_ROOTS);
  }

  async extract(
    page: Page,
    system: SystemRecord,
    rootSelector?: string | null,
    options: {
      expandMenus?: boolean;
      maxItems?: number;
      maxDepth?: number;
      maxExpandTriggers?: number;
      maxBranchExpandTriggers?: number;
      targetRegion?: TargetRegion;
    } = {}
  ): Promise<MenuCandidate[]> {
    await this.ensureBrowserHelpers(page);

    const roots = await this.getRootCandidates(page, {
      ...system,
      navRootSelector: rootSelector ?? system.navRootSelector
    });
    const regionRoot = await this.findRegionRootSelector(page, options.targetRegion);
    const selectedRoot =
      rootSelector ??
      regionRoot ??
      this.chooseRegionRoot(roots, options.targetRegion, system.navRootSelector)?.selector ??
      this.chooseHeuristicRoot(roots)?.selector ??
      system.navRootSelector ??
      null;

    const maxItems = Math.min(options.maxItems ?? MAX_ITEMS, MAX_ITEMS);
    const maxDepth = Math.min(options.maxDepth ?? MAX_DEPTH, MAX_DEPTH);
    const baseCandidates = this.disambiguateSiblingPaths(
      await this.collectVisibleMenuCandidates(page, selectedRoot, maxItems, maxDepth)
    );
    const expandedCandidates =
      options.expandMenus === false
        ? []
        : await this.collectExpandedMenuCandidates(page, selectedRoot, baseCandidates, maxItems, maxDepth, {
            maxExpandTriggers: options.maxExpandTriggers,
            maxBranchExpandTriggers: options.maxBranchExpandTriggers
          });
    const candidates = this.dedupeCandidates(this.disambiguateSiblingPaths([...baseCandidates, ...expandedCandidates])).slice(0, maxItems);

    return candidates.filter((candidate) => this.matchesTargetRegion(candidate, options.targetRegion, maxDepth));
  }

  private async collectVisibleMenuCandidates(
    page: Page,
    selectedRoot: string | null,
    maxItems: number,
    maxDepth: number
  ): Promise<MenuCandidate[]> {
    return page.evaluate(
      ({ configuredSelector, rootSelector, clickableSelector, maxItems, maxDepth, addressExtractorSource }) => {
        const extractAddress = eval(addressExtractorSource) as (element: Element) => BrowserAddressResult;
        type RawCandidate = {
          title: string;
          navPath: string;
          parentPath: string | null;
          url: string | null;
          route: string | null;
          selector: string | null;
          level: number;
          orderIndex: number;
          confidence: number;
          source: "heuristic";
          rawPayload: string;
          qualityScore: number;
        };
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

        const textOf = (element: Element): string =>
          (element.textContent || element.getAttribute("aria-label") || element.getAttribute("title") || "")
            .replace(/\s+/g, " ")
            .trim();

        const ownText = (element: Element): string => {
          const clone = element.cloneNode(true) as Element;
          clone.querySelectorAll("ul, ol, [role='menu'], [role='menubar'], [role='list']").forEach((child) => child.remove());
          return textOf(clone) || textOf(element);
        };

        const directMenuParent = (element: Element, root: Element): Element => {
          let current: Element | null = element.parentElement;
          while (current && current !== root) {
            if (["LI", "UL", "OL"].includes(current.tagName) || current.getAttribute("role") === "menuitem") {
              return current;
            }
            current = current.parentElement;
          }
          return element.parentElement ?? root;
        };

        const pathOf = (element: Element, root: Element, title: string): string[] => {
          const isMenuContainer = (node: Element): boolean => {
            const role = node.getAttribute("role");
            return (
              node.tagName === "UL" ||
              node.tagName === "OL" ||
              role === "menu" ||
              role === "menubar" ||
              role === "tree" ||
              role === "list"
            );
          };

          const directChildContaining = (container: Element, target: Element): Element | null => {
            return Array.from(container.children).find((child) => child.contains(target)) ?? null;
          };

          const labels: string[] = [];
          let current: Element | null = element;
          while (current && current !== root && labels.length < maxDepth - 1) {
            const parent: Element | null = current.parentElement;
            if (!parent) break;
            let container: Element | null = parent;
            while (container && container !== root && !isMenuContainer(container)) {
              container = container.parentElement;
            }
            if (!container || container === root && !isMenuContainer(container)) {
              current = parent;
              continue;
            }
            const item = directChildContaining(container, current);
            const label = item ? ownText(item) : "";
            if (label && label !== title && !labels.includes(label) && label.length <= 80) {
              labels.unshift(label);
            }
            current = container;
          }
          labels.push(title);
          return labels.filter(Boolean).slice(-maxDepth);
        };

        const orderOf = (element: Element, root: Element): number => {
          const parent = directMenuParent(element, root);
          return Array.from(parent.parentElement?.children ?? []).indexOf(parent);
        };

        const isVisible = (element: Element): boolean => {
          const rect = element.getBoundingClientRect();
          const style = window.getComputedStyle(element);
          return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
        };

        const stableClassName = (element: Element): string =>
          Array.from(element.classList)
            .filter((name) => !/(^|[-_])(active|selected|select|open|opened|current|focus|focused|hover|expanded)([-_]|$)/i.test(name))
            .join(" ");

        const childMenuCount = (element: Element): number =>
          element.querySelectorAll("ul, ol, [role='menu'], [role='menubar'], [role='list']").length;

        const qualityOf = (element: Element, title: string, href: string | null, route: string | null): number => {
          const rect = element.getBoundingClientRect();
          const numericRatio = title.length ? Array.from(title).filter((char) => /\d/.test(char)).length / title.length : 0;
          const textScore = title.length <= 24 ? 10 : title.length <= 60 ? 2 : -10;
          const numericPenalty = numericRatio > 0.45 ? -10 : 0;
          const visibilityScore = rect.width > 0 && rect.height > 0 ? 6 : -20;
          const targetScore = href || route ? 4 : 0;
          return textScore + numericPenalty + visibilityScore + targetScore;
        };

        const isNoisyMenuElement = (element: Element, title: string, href: string | null, route: string | null): boolean => {
          const compact = title.replace(/\s+/g, "");
          if (!href && !route && /^\d{1,3}$/.test(compact)) return true;
          return Boolean(element.closest(".slick-dots, .ant-carousel, [class*='carousel' i], [class*='pagination' i]"));
        };

        const fallbackRoot = document.body ?? document.documentElement;
        if (!fallbackRoot) {
          return [];
        }
        const roots = configuredSelector
          ? Array.from(document.querySelectorAll(configuredSelector))
          : Array.from(document.querySelectorAll(rootSelector));
        const rootSet = roots.length > 0 ? roots : [fallbackRoot];
        const seen = new Set<string>();
        const rows: RawCandidate[] = [];

        for (const root of rootSet.slice(0, 8)) {
          const clickable = Array.from(root.querySelectorAll(clickableSelector));
          for (const element of clickable) {
            if (!isVisible(element)) continue;
            const title = ownText(element);
            if (!title || title.length > 80) continue;
            const parts = pathOf(element, root, title);
            const navPath = parts.join("/");
            const parentPath = parts.length > 1 ? parts.slice(0, -1).join("/") : null;
            const address = extractAddress(element);
            const href = address.url;
            const route = address.route;
            if (isNoisyMenuElement(element, title, href, route)) continue;
            const selector = cssPath(element);
            const key = `${navPath}|${href || route || selector}`;
            if (seen.has(key)) continue;
            seen.add(key);
            const qualityScore = qualityOf(element, title, href, route);
            if (qualityScore <= -10) continue;
            rows.push({
              title,
              navPath,
              parentPath,
              url: href,
              route: route && route !== href ? route : null,
              selector,
              level: parts.length,
              orderIndex: Math.max(0, orderOf(element, root)),
              confidence: href || route ? 0.72 : 0.55,
              source: "heuristic",
              rawPayload: JSON.stringify({
                tag: element.tagName.toLowerCase(),
                id: element.id || null,
                className: stableClassName(element) || null,
                role: element.getAttribute("role"),
                ariaHaspopup: element.getAttribute("aria-haspopup"),
                ariaExpanded: element.getAttribute("aria-expanded"),
                ariaControls: element.getAttribute("aria-controls"),
                childMenuCount: childMenuCount(element),
                onclick: element.getAttribute("onclick"),
                href,
                route,
                addressEvidence: address.evidence,
                discovery: {
                  action: "visible_scan",
                  qualityScore
                }
              }),
              qualityScore
            });
          }
        }
        return rows.sort((a, b) => b.qualityScore - a.qualityScore).slice(0, maxItems);
      },
      {
        configuredSelector: selectedRoot,
        rootSelector: ROOT_SELECTOR,
        clickableSelector: CLICKABLE_SELECTOR,
        maxItems,
        maxDepth,
        addressExtractorSource: BROWSER_ADDRESS_EXTRACTOR_SOURCE
      }
    );
  }

  private async collectExpandedMenuCandidates(
    page: Page,
    selectedRoot: string | null,
    baseCandidates: MenuCandidate[],
    maxItems: number,
    maxDepth: number,
    options: { maxExpandTriggers?: number; maxBranchExpandTriggers?: number } = {}
  ): Promise<MenuCandidate[]> {
    const traverser = new MenuBranchTraverser(
      {
        capturePageState: (targetPage) => this.capturePageState(targetPage),
        visibleClickableKeys: (targetPage) => this.visibleClickableKeys(targetPage),
        visibleMenuContainerKeys: (targetPage) => this.visibleMenuContainerKeys(targetPage),
        closeTransientMenus: (targetPage) => this.closeTransientMenus(targetPage),
        collectSubmenuCandidatesForTrigger: (input) =>
          this.collectSubmenuCandidatesForTrigger(
            input.page,
            input.selectedRoot,
            input.trigger,
            input.triggerSelector,
            input.beforeVisibleKeys,
            input.beforeContainerKeys,
            input.claimedSurfaceKeys,
            input.primarySnapshot,
            input.maxItems,
            input.maxDepth
          ),
        collectNearbyVisibleMenuCandidates: (input) =>
          this.collectNearbyVisibleMenuCandidates(
            input.page,
            input.selectedRoot,
            input.trigger,
            input.triggerSelector,
            input.beforeVisibleKeys,
            input.beforeContainerKeys,
            input.claimedSurfaceKeys,
            input.primarySnapshot,
            input.maxItems,
            input.maxDepth
          )
      },
      {
        maxExpandTriggers: Math.min(options.maxExpandTriggers ?? MAX_EXPAND_TRIGGERS, MAX_EXPAND_TRIGGERS),
        maxBranchExpandTriggers: Math.min(options.maxBranchExpandTriggers ?? MAX_BRANCH_EXPAND_TRIGGERS, MAX_BRANCH_EXPAND_TRIGGERS),
        safetyPolicy: this.safetyPolicy
      }
    );
    const result = await traverser.traverse({
      page,
      selectedRoot,
      baseCandidates,
      maxItems,
      maxDepth
    });
    return result.candidates;
  }

  private async collectNearbyVisibleMenuCandidates(
    page: Page,
    selectedRoot: string | null,
    trigger: MenuCandidate,
    triggerSelector: string,
    beforeVisibleKeys: string[],
    beforeContainerKeys: string[],
    claimedSurfaceKeys: string[],
    primarySnapshot: BranchPrimaryNavSnapshot,
    maxItems: number,
    maxDepth: number
  ): Promise<MenuCandidate[]> {
    return page.evaluate(
      ({ configuredSelector, clickableSelector, triggerSelector, beforeVisibleKeys, beforeContainerKeys, claimedSurfaceKeys, primarySnapshot, parentNavPath, parentTitle, parentLevel, maxItems, maxDepth, addressExtractorSource }) => {
        const extractAddress = eval(addressExtractorSource) as (element: Element) => BrowserAddressResult;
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

        const textOf = (element: Element): string =>
          (element.textContent || element.getAttribute("aria-label") || element.getAttribute("title") || "")
            .replace(/\s+/g, " ")
            .trim();

        const ownText = (element: Element): string => {
          const clone = element.cloneNode(true) as Element;
          clone
            .querySelectorAll("ul, ol, [role='menu'], [role='menubar'], [role='list'], [role='menuitem']")
            .forEach((child) => child.remove());
          return textOf(clone) || textOf(element);
        };

        const isVisible = (element: Element): boolean => {
          const rect = element.getBoundingClientRect();
          const style = window.getComputedStyle(element);
          return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
        };

        const stableClassName = (element: Element): string =>
          Array.from(element.classList)
            .filter((name) => !/(^|[-_])(active|selected|select|open|opened|current|focus|focused|hover|expanded)([-_]|$)/i.test(name))
            .join(" ");

        const childMenuCount = (element: Element): number =>
          element.querySelectorAll("ul, ol, [role='menu'], [role='menubar'], [role='list']").length;

        const anchor = document.querySelector(triggerSelector);
        if (!anchor) return [];
        const triggerElement = anchor as Element;
        const root = configuredSelector ? document.querySelector(configuredSelector) : null;
        const triggerRect = triggerElement.getBoundingClientRect();
        const rootRect = root?.getBoundingClientRect() ?? triggerRect;
        const parentParts = (parentNavPath ? parentNavPath.split("/") : []).filter(Boolean).slice(0, maxDepth - 1);
        const beforeKeys = new Set(beforeVisibleKeys);
        const beforeContainers = new Set(beforeContainerKeys);
        const claimedSurfaces = new Set(claimedSurfaceKeys);
        const rows: Array<{
          title: string;
          navPath: string;
          parentPath: string | null;
          url: string | null;
          route: string | null;
          selector: string | null;
          level: number;
          orderIndex: number;
          confidence: number;
          source: "heuristic";
          rawPayload: string;
          qualityScore: number;
        }> = [];
        const seen = new Set<string>();

        const containerKey = (element: Element): string => [
          cssPath(element),
          element.tagName.toLowerCase(),
          element.getAttribute("role") || "",
          element.id || "",
          Array.from(element.classList).slice(0, 4).join(".")
        ].join("|");

        const candidateContainers = Array.from(document.querySelectorAll("div, ul, ol, [role='menu'], [role='menubar'], [role='list']"))
          .filter(isVisible)
          .filter((container) => !beforeContainers.has(containerKey(container)))
          .filter((container) => {
            const rect = container.getBoundingClientRect();
            const dx = Math.max(0, rect.left - triggerRect.right, triggerRect.left - rect.right);
            const dy = Math.max(0, rect.top - triggerRect.bottom, triggerRect.top - rect.bottom);
            return rect.top < rootRect.bottom + window.innerHeight * 0.55 && rect.left < triggerRect.right + window.innerWidth * 0.55 && dx < 420 && dy < 420;
          });

        const fallbackContainers = candidateContainers.length > 0 ? candidateContainers : [root ?? document.body].filter(Boolean) as Element[];
        const elements = Array.from(
          new Set(
            fallbackContainers.flatMap((container) =>
              Array.from(container.querySelectorAll(clickableSelector)).filter(isVisible)
            )
          )
        );

        const computeQuality = (element: Element, title: string, href: string | null, route: string | null): number => {
          const rect = element.getBoundingClientRect();
          const textScore = title.length <= 24 ? 10 : title.length <= 60 ? 2 : -10;
          const visibilityScore = rect.width > 0 && rect.height > 0 ? 6 : -20;
          const targetScore = href || route ? 4 : 0;
          return textScore + visibilityScore + targetScore;
        };

        const isNoisyMenuElement = (element: Element, title: string, href: string | null, route: string | null): boolean => {
          const compact = title.replace(/\s+/g, "");
          if (!href && !route && /^\d{1,3}$/.test(compact)) return true;
          return Boolean(element.closest(".slick-dots, .ant-carousel, [class*='carousel' i], [class*='pagination' i]"));
        };

        const isPrimaryNavLeak = (element: Element): boolean => {
          const selector = cssPath(element);
          return primarySnapshot.items.some((item) => selector === item.selector);
        };

        const elementKey = (element: Element): string => {
          const href = element.getAttribute("href") || element.getAttribute("data-url") || element.getAttribute("data-route") || "";
          const role = element.getAttribute("role") || "";
          return [cssPath(element), textOf(element).slice(0, 80), href.slice(0, 120), element.tagName.toLowerCase(), role].join("|");
        };

        for (const element of elements) {
          if (rows.length >= maxItems) break;
          if (element === triggerElement) continue;
          if (beforeKeys.has(elementKey(element))) continue;
          if (isPrimaryNavLeak(element)) continue;
          const title = ownText(element);
          if (!title || title.length > 80) continue;
          const address = extractAddress(element);
          const href = address.url;
          const route = address.route;
          if (isNoisyMenuElement(element, title, href, route)) continue;
          const selector = cssPath(element);
          const parts = parentParts.concat(title).slice(-maxDepth);
          const navPath = parts.join("/");
          const currentParentPath = parts.length > 1 ? parts.slice(0, -1).join("/") : null;
          const key = `${navPath}|${href || route || selector}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const qualityScore = computeQuality(element, title, href, route);
          if (qualityScore <= -10) continue;
          rows.push({
            title,
            navPath,
            parentPath: currentParentPath,
            url: href,
            route: route && route !== href ? route : null,
            selector,
            level: Math.min(maxDepth, parentLevel + 1),
            orderIndex: Array.from(element.parentElement?.children ?? []).indexOf(element),
            confidence: href || route ? 0.62 : 0.5,
            source: "heuristic",
            rawPayload: JSON.stringify({
              tag: element.tagName.toLowerCase(),
              id: element.id || null,
              className: stableClassName(element) || null,
              role: element.getAttribute("role"),
              ariaHaspopup: element.getAttribute("aria-haspopup"),
              ariaExpanded: element.getAttribute("aria-expanded"),
              ariaControls: element.getAttribute("aria-controls"),
              childMenuCount: childMenuCount(element),
              onclick: element.getAttribute("onclick"),
              href,
              route,
              discovery: {
                action: "nearby_scan",
                parentTitle,
                triggerSelector
              }
            }),
            qualityScore
          });
        }
        return rows.sort((a, b) => b.qualityScore - a.qualityScore).slice(0, maxItems);
      },
      {
        configuredSelector: selectedRoot,
        clickableSelector: CLICKABLE_SELECTOR,
        triggerSelector,
        beforeVisibleKeys,
        beforeContainerKeys,
        claimedSurfaceKeys,
        primarySnapshot,
        parentNavPath: trigger.navPath,
        parentTitle: trigger.title,
        parentLevel: trigger.level,
        maxItems,
        maxDepth,
        addressExtractorSource: BROWSER_ADDRESS_EXTRACTOR_SOURCE
      }
    );
  }

  private async collectSubmenuCandidatesForTrigger(
    page: Page,
    selectedRoot: string | null,
    trigger: MenuCandidate,
    triggerSelector: string,
    beforeVisibleKeys: string[],
    beforeContainerKeys: string[],
    claimedSurfaceKeys: string[],
    primarySnapshot: BranchPrimaryNavSnapshot,
    maxItems: number,
    maxDepth: number
  ): Promise<MenuCandidate[]> {
    return page.evaluate(
      ({ configuredSelector, clickableSelector, triggerSelector, beforeVisibleKeys, beforeContainerKeys, claimedSurfaceKeys, primarySnapshot, parentNavPath, parentTitle, parentLevel, maxItems, maxDepth, addressExtractorSource }) => {
        const extractAddress = eval(addressExtractorSource) as (element: Element) => BrowserAddressResult;
        type RawCandidate = {
          title: string;
          navPath: string;
          parentPath: string | null;
          url: string | null;
          route: string | null;
          selector: string | null;
          level: number;
          orderIndex: number;
          confidence: number;
          source: "heuristic";
          rawPayload: string;
          qualityScore: number;
        };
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

        const textOf = (element: Element): string =>
          (element.textContent || element.getAttribute("aria-label") || element.getAttribute("title") || "")
            .replace(/\s+/g, " ")
            .trim();

        const stableClassName = (element: Element): string =>
          Array.from(element.classList)
            .filter((name) => !/(^|[-_])(active|selected|select|open|opened|current|focus|focused|hover|expanded)([-_]|$)/i.test(name))
            .join(" ");

        const elementKey = (element: Element): string => {
          const href = element.getAttribute("href") || element.getAttribute("data-url") || element.getAttribute("data-route") || "";
          const role = element.getAttribute("role") || "";
          return [cssPath(element), textOf(element).slice(0, 80), href.slice(0, 120), element.tagName.toLowerCase(), role, stableClassName(element)].join("|");
        };

        const ownText = (element: Element): string => {
          const clone = element.cloneNode(true) as Element;
          clone
            .querySelectorAll("ul, ol, [role='menu'], [role='menubar'], [role='list'], [role='menuitem']")
            .forEach((child) => child.remove());
          return textOf(clone) || textOf(element);
        };

        const isVisible = (element: Element): boolean => {
          const rect = element.getBoundingClientRect();
          const style = window.getComputedStyle(element);
          return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
        };

        const childMenuCount = (element: Element): number =>
          element.querySelectorAll("ul, ol, [role='menu'], [role='menubar'], [role='list']").length;

        const qualityOf = (element: Element, title: string, href: string | null, route: string | null): number => {
          const rect = element.getBoundingClientRect();
          const numericRatio = title.length ? Array.from(title).filter((char) => /\d/.test(char)).length / title.length : 0;
          const textScore = title.length <= 24 ? 10 : title.length <= 60 ? 2 : -10;
          const numericPenalty = numericRatio > 0.45 ? -10 : 0;
          const visibilityScore = rect.width > 0 && rect.height > 0 ? 6 : -20;
          const targetScore = href || route ? 4 : 0;
          return textScore + numericPenalty + visibilityScore + targetScore;
        };

        const isNoisyMenuElement = (element: Element, title: string, href: string | null, route: string | null): boolean => {
          const compact = title.replace(/\s+/g, "");
          if (!href && !route && /^\d{1,3}$/.test(compact)) return true;
          return Boolean(element.closest(".slick-dots, .ant-carousel, [class*='carousel' i], [class*='pagination' i]"));
        };

        const directOrder = (element: Element): number => {
          const parent = element.parentElement;
          return Math.max(0, Array.from(parent?.children ?? []).indexOf(element));
        };

        const containerKey = (element: Element): string => {
          return [
            cssPath(element),
            element.tagName.toLowerCase(),
            element.getAttribute("role") || "",
            element.id || "",
            stableClassName(element)
          ].join("|");
        };

        const stableRouteOf = (element: Element): string => {
          return (
            element.getAttribute("href") ||
            element.getAttribute("to") ||
            element.getAttribute("data-route") ||
            element.getAttribute("data-path") ||
            element.getAttribute("data-url") ||
            ""
          ).slice(0, 160);
        };

        const normalizeText = (value: string): string => {
          return value.replace(/\s+/g, " ").trim();
        };

        const hash = (input: string): string => {
          let value = 2166136261;
          for (let index = 0; index < input.length; index += 1) {
            value ^= input.charCodeAt(index);
            value = Math.imul(value, 16777619);
          }
          return (value >>> 0).toString(16);
        };

        const surfaceContentSignature = (container: Element): string => {
          const items = Array.from(container.querySelectorAll(clickableSelector))
            .filter(isVisible)
            .slice(0, 80)
            .map((element) => [cssPath(element), normalizeText(ownText(element)).slice(0, 80), stableRouteOf(element)].join("|"));
          return `${cssPath(container)}|${hash(items.join("\n"))}`;
        };

        const trigger = document.querySelector(triggerSelector);
        if (!trigger) return [];
        const triggerElement = trigger as Element;
        const root = configuredSelector ? document.querySelector(configuredSelector) : null;
        const triggerRect = triggerElement.getBoundingClientRect();
        const rootRect = root?.getBoundingClientRect() ?? triggerRect;
        const parentParts = (parentNavPath ? parentNavPath.split("/") : []).filter(Boolean).slice(0, maxDepth - 1);
        const rows: RawCandidate[] = [];
        const seen = new Set<string>();
        const beforeKeys = new Set(beforeVisibleKeys);
        const beforeContainers = new Set(beforeContainerKeys);
        const claimedSurfaces = new Set(claimedSurfaceKeys);

        const rectSnapshot = (element: Element) => {
          const rect = element.getBoundingClientRect();
          return {
            left: Math.round(rect.left),
            top: Math.round(rect.top),
            right: Math.round(rect.right),
            bottom: Math.round(rect.bottom),
            width: Math.round(rect.width),
            height: Math.round(rect.height)
          };
        };

        const relationFor = (container: Element): RelationEvidence => {
          const rect = container.getBoundingClientRect();
          const ariaTargetIds = [
          triggerElement.getAttribute("aria-controls"),
          triggerElement.getAttribute("aria-owns"),
          triggerElement.getAttribute("aria-describedby")
          ].filter(Boolean);
          const ariaEvidence = ariaTargetIds.some((id) => id && container.id === id) ? 1 : triggerElement.getAttribute("aria-expanded") === "true" ? 0.35 : 0;
          const domContainment = triggerElement.contains(container) ? 1 : 0;
          const dx = Math.max(0, rect.left - triggerRect.right, triggerRect.left - rect.right);
          const dy = Math.max(0, rect.top - triggerRect.bottom, triggerRect.top - rect.bottom);
          const distance = Math.sqrt(dx * dx + dy * dy);
          const geometryEvidence = Math.max(0, 1 - distance / Math.max(240, window.innerWidth * 0.25));
          const interactionEvidence = beforeContainers.has(containerKey(container)) ? 0 : 1;
          const evidence = {
            ariaEvidence,
            interactionEvidence,
            domContainment,
            geometryEvidence,
            semanticEvidence: 0
          };
          const score =
            evidence.interactionEvidence * 0.4 +
            evidence.ariaEvidence * 0.2 +
            evidence.domContainment * 0.2 +
            evidence.geometryEvidence * 0.15 +
            evidence.semanticEvidence * 0.05;
          const relationTypes: RelationEvidence["relationTypes"] = [];
          if (evidence.interactionEvidence >= 0.7) relationTypes.push("interaction_revealed");
          if (evidence.ariaEvidence >= 0.3) relationTypes.push("aria_controlled");
          if (evidence.domContainment >= 0.5) relationTypes.push("dom_descendant");
          if (evidence.geometryEvidence >= 0.35) relationTypes.push("geometry_related");
          return {
            parentSelector: triggerSelector,
            parentTitle,
            childSurfaceId: "",
            childSelector: cssPath(container),
            relationTypes,
            score,
            evidence
          };
        };

        const surfaceFor = (container: Element, relation: RelationEvidence, contentSignature: string): SurfaceEvidence => {
          const rect = container.getBoundingClientRect();
          const selector = cssPath(container);
          const clickableCount = container.querySelectorAll(clickableSelector).length;
          const textSample = textOf(container).slice(0, 240);
          const surfaceType =
            root && !root.contains(container)
              ? "popup"
              : rect.left < 260 && rect.height > rect.width
                ? "side_nav"
                : rect.top < 180
                  ? "top_nav"
                  : "unknown";
          return {
            id: `${selector}|${Math.round(rect.left)}|${Math.round(rect.top)}|${clickableCount}`,
            selector,
            type: surfaceType,
            source: "hover",
            triggerSelector,
            triggerTitle: parentTitle,
            rect: rectSnapshot(container),
            visibleItemCount: clickableCount,
            textSample,
            contentSignature,
            confidence: Math.max(0, Math.min(1, relation.score))
          };
        };

        const normalizedTitle = (value: string): string => {
          return value.replace(/\s+/g, " ").trim();
        };

        const compactTitle = (value: string): string => normalizedTitle(value).replace(/\s+/g, "");

        const commonPrefixLength = (left: string, right: string): number => {
          const a = compactTitle(left);
          const b = compactTitle(right);
          const max = Math.min(a.length, b.length);
          let count = 0;
          while (count < max && a[count] === b[count]) count += 1;
          return count;
        };

        const semanticAffinity = (container: Element): number => {
          const parent = compactTitle(parentTitle);
          if (!parent) return 0;
          const itemTitles = Array.from(container.querySelectorAll(clickableSelector))
            .filter(isVisible)
            .map((element) => ownText(element))
            .filter(Boolean)
            .slice(0, 40);
          if (itemTitles.length === 0) return 0;
          const directHits = itemTitles.filter((title) => {
            const compact = compactTitle(title);
            return compact.includes(parent) || parent.includes(compact);
          }).length;
          const prefixHits = itemTitles.filter((title) => commonPrefixLength(parentTitle, title) >= Math.min(2, parent.length)).length;
          return Math.min(1, (directHits * 1.5 + prefixHits) / Math.max(1, itemTitles.length));
        };

        const isOperationToolbar = (container: Element): boolean => {
          const values: string[] = [];
          let current: Element | null = container;
          while (current && current !== document.body && values.length < 12) {
            values.push(String(current.id || ""), String(current.getAttribute("class") || ""), String(current.getAttribute("role") || ""));
            current = current.parentElement;
          }
          const signature = values.join(" ").toLowerCase();
          return /\b(tool-?bar|optoolbar|action-?bar|operation|commands?)\b/.test(signature);
        };

        const overlapRatio = (values: string[], knownValues: string[]): number => {
          const known = new Set(knownValues.map(normalizedTitle).filter(Boolean));
          const uniqueValues = Array.from(new Set(values.map(normalizedTitle).filter(Boolean)));
          if (uniqueValues.length === 0 || known.size === 0) return 0;
          const overlap = uniqueValues.filter((value) => known.has(value)).length;
          return overlap / uniqueValues.length;
        };

        const itemIdentityKey = (element: Element): string => {
          return `${cssPath(element)}|${normalizedTitle(ownText(element))}|${stableClassName(element)}`;
        };

        const isPrimaryNavEcho = (container: Element, surface: SurfaceEvidence): boolean => {
          const rect = container.getBoundingClientRect();
          const primaryTitles = primarySnapshot.items.map((item) => item.title);
          const itemTitles = Array.from(container.querySelectorAll(clickableSelector))
            .filter(isVisible)
            .map((element) => ownText(element))
            .filter(Boolean);
          const titleOverlap = overlapRatio(itemTitles, primaryTitles);
          const matchesRoot = Boolean(root && (container === root || root.contains(container) && container.contains(triggerElement)));
          const isLargeTopBand =
            rect.top < 200 &&
            rect.height <= 140 &&
            rect.width > window.innerWidth * 0.65 &&
            surface.visibleItemCount > Math.max(12, primarySnapshot.items.length * 0.6);
          const isAncestorMenu = container.contains(triggerElement) && !triggerElement.contains(container);
          return (
            matchesRoot ||
            isAncestorMenu ||
            titleOverlap > 0.5 ||
            (isLargeTopBand && titleOverlap > 0.25) ||
            (surface.type === "top_nav" && surface.visibleItemCount > Math.max(12, primarySnapshot.items.length * 0.6))
          );
        };

        const isPrimaryNavLeak = (element: Element): boolean => {
          const identity = itemIdentityKey(element);
          return primarySnapshot.items.some((item) => {
            if (identity === item.identityKey || cssPath(element) === item.selector) return true;
            return false;
          });
        };

        const isAddresslessPrimaryTitleEcho = (element: Element, title: string, href: string | null, route: string | null): boolean => {
          if (href || route || childMenuCount(element) > 0) return false;
          const className = stableClassName(element);
          if (/submenu|dropdown|expand|has-children|parent/i.test(className)) return false;
          if (element.getAttribute("aria-haspopup") || element.getAttribute("aria-expanded") || element.getAttribute("aria-controls")) return false;
          const normalized = normalizedTitle(title);
          if (!normalized || normalized === normalizedTitle(parentTitle)) return false;
          if (!primarySnapshot.items.some((item) => normalizedTitle(item.title) === normalized)) return false;
          const surfaceRelation = surfaceByElement.get(element);
          const relationTypes = surfaceRelation?.relation.relationTypes ?? [];
          return relationTypes.includes("interaction_revealed") || relationTypes.includes("geometry_related");
        };
        const containers = Array.from(document.querySelectorAll("ul, ol, [role='menu'], [role='menubar'], [role='list']"))
          .filter(isVisible)
          .map((container) => {
            const rect = container.getBoundingClientRect();
            const text = textOf(container).replace(/\s+/g, "");
            const clickableCount = container.querySelectorAll(clickableSelector).length;
            const insideRoot = root ? root.contains(container) : false;
            const descendantOfTriggerParent = trigger.parentElement?.contains(container) ?? false;
            const outsideRoot = root ? !insideRoot : true;
            const belowOrAdjacentToRoot = rect.top >= rootRect.bottom - 6 || rect.left >= triggerRect.left - 6;
            const relation = relationFor(container);
            const contentSignature = surfaceContentSignature(container);
            const surface = surfaceFor(container, relation, contentSignature);
            const semanticScore = semanticAffinity(container);
            relation.childSurfaceId = surface.id;
            const primaryNavEcho = isPrimaryNavEcho(container, surface);
            const alreadyClaimed = claimedSurfaces.has(contentSignature);
            const existedBefore = beforeContainers.has(containerKey(container));
            const operationToolbar = isOperationToolbar(container);
            const strongCurrentRelation =
              relation.evidence.domContainment >= 0.5 ||
              relation.evidence.ariaEvidence >= 0.3 ||
              relation.evidence.geometryEvidence >= 0.55;
            const strongExistingRelation =
              relation.evidence.domContainment >= 0.5 ||
              relation.evidence.ariaEvidence >= 0.3 ||
              (relation.evidence.geometryEvidence >= 0.55 && !operationToolbar);
            const eligible =
              clickableCount > 0 &&
              clickableCount <= 240 &&
              text.length <= 1200 &&
              (descendantOfTriggerParent || outsideRoot || belowOrAdjacentToRoot) &&
              rect.top < rootRect.bottom + window.innerHeight * 0.55 &&
              rect.left < triggerRect.right + window.innerWidth * 0.55 &&
              (relation.score >= 0.38 || (existedBefore && strongExistingRelation)) &&
              !primaryNavEcho &&
              !alreadyClaimed &&
              (!existedBefore || strongExistingRelation);
            const dx = Math.max(0, rect.left - triggerRect.right, triggerRect.left - rect.right);
            const dy = Math.max(0, rect.top - triggerRect.bottom, triggerRect.top - rect.bottom);
            return {
              container,
              relation,
              surface,
              eligible,
              score:
                relation.score * 100 +
                semanticScore * 18 +
                (descendantOfTriggerParent ? 80 : 0) +
                (outsideRoot ? 30 : 0) +
                (belowOrAdjacentToRoot ? 20 : 0) -
                dx / 10 -
                dy / 10 -
                Math.max(0, clickableCount - 20)
            };
          })
          .filter((item) => item.eligible)
          .sort((a, b) => b.score - a.score)
          .slice(0, 1);
        const surfaceByElement = new Map<Element, { surface: SurfaceEvidence; relation: RelationEvidence }>();
        const elements = Array.from(
          new Set(
            containers.flatMap((item) =>
              Array.from(item.container.querySelectorAll(clickableSelector)).map((element) => {
                surfaceByElement.set(element, { surface: item.surface, relation: item.relation });
                return element;
              })
            )
          )
        ).filter(isVisible);

        for (const element of elements) {
          if (rows.length >= maxItems) break;
          if (element === trigger) continue;
          if (isPrimaryNavLeak(element)) continue;
          const title = ownText(element);
          if (!title || title.length > 80) continue;
          const address = extractAddress(element);
          const href = address.url;
          const route = address.route;
          if (isNoisyMenuElement(element, title, href, route)) continue;
          if (isAddresslessPrimaryTitleEcho(element, title, href, route)) continue;
          const selector = cssPath(element);
          const surfaceRelation = surfaceByElement.get(element);
          const relationTypes = surfaceRelation?.relation.relationTypes ?? [];
          const allowExistingVisibleElement =
            relationTypes.includes("dom_descendant") ||
            relationTypes.includes("aria_controlled") ||
            (surfaceRelation?.relation.evidence.geometryEvidence ?? 0) >= 0.55;
          if (beforeKeys.has(elementKey(element)) && !allowExistingVisibleElement) continue;
          const parts = parentParts.concat(title).slice(-maxDepth);
          const navPath = parts.join("/");
          const currentParentPath = parts.length > 1 ? parts.slice(0, -1).join("/") : null;
          const key = `${navPath}|${href || route || selector}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const qualityScore = qualityOf(element, title, href, route);
          if (qualityScore <= -10) continue;
          rows.push({
            title,
            navPath,
            parentPath: currentParentPath,
            url: href,
            route: route && route !== href ? route : null,
            selector,
            level: Math.min(maxDepth, parentLevel + 1),
            orderIndex: directOrder(element),
            confidence: href || route ? 0.74 : 0.58,
            source: "heuristic",
            rawPayload: JSON.stringify({
              tag: element.tagName.toLowerCase(),
              id: element.id || null,
              className: stableClassName(element) || null,
              role: element.getAttribute("role"),
              ariaHaspopup: element.getAttribute("aria-haspopup"),
              ariaExpanded: element.getAttribute("aria-expanded"),
              ariaControls: element.getAttribute("aria-controls"),
              childMenuCount: childMenuCount(element),
              onclick: element.getAttribute("onclick"),
              href,
              route,
              addressEvidence: address.evidence,
              discovery: {
                action: "hover",
                parentTitle,
                triggerSelector,
                surface: surfaceRelation?.surface ?? null,
                relation: surfaceRelation?.relation ?? null,
                qualityScore
              }
            }),
            qualityScore
          });
        }
        return rows.sort((a, b) => b.qualityScore - a.qualityScore).slice(0, maxItems);
      },
      {
        configuredSelector: selectedRoot,
        clickableSelector: CLICKABLE_SELECTOR,
        triggerSelector,
        beforeVisibleKeys,
        beforeContainerKeys,
        primarySnapshot,
        parentNavPath: trigger.navPath,
        parentTitle: trigger.title,
        parentLevel: trigger.level,
        claimedSurfaceKeys,
        maxItems,
        maxDepth,
        addressExtractorSource: BROWSER_ADDRESS_EXTRACTOR_SOURCE
      }
    );
  }

  private async visibleClickableKeys(page: Page): Promise<string[]> {
    return page.evaluate((clickableSelector) => {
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

      const textOf = (element: Element): string => {
        return (element.textContent || element.getAttribute("aria-label") || element.getAttribute("title") || "")
          .replace(/\s+/g, " ")
          .trim();
      };

      const isVisible = (element: Element): boolean => {
        const rect = element.getBoundingClientRect();
        const style = window.getComputedStyle(element);
        return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
      };

      const elementKey = (element: Element): string => {
        const href = element.getAttribute("href") || element.getAttribute("data-url") || element.getAttribute("data-route") || "";
        const role = element.getAttribute("role") || "";
        return [cssPath(element), textOf(element).slice(0, 80), href.slice(0, 120), element.tagName.toLowerCase(), role].join("|");
      };

      return Array.from(document.querySelectorAll(clickableSelector))
        .filter(isVisible)
        .map((element) => elementKey(element));
    }, CLICKABLE_SELECTOR);
  }

  private async closeTransientMenus(page: Page): Promise<void> {
    await page.keyboard.press("Escape").catch(() => undefined);
    const viewport = page.viewportSize();
    await page.mouse
      .move(Math.max(1, (viewport?.width ?? 1280) - 2), Math.max(1, (viewport?.height ?? 720) - 2))
      .catch(() => undefined);
    await page.waitForTimeout(120);
  }

  private async visibleMenuContainerKeys(page: Page): Promise<string[]> {
    return page.evaluate((clickableSelector) => {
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

      const textOf = (element: Element): string => {
        return (element.textContent || element.getAttribute("aria-label") || element.getAttribute("title") || "")
          .replace(/\s+/g, " ")
          .trim();
      };

      const isVisible = (element: Element): boolean => {
        const rect = element.getBoundingClientRect();
        const style = window.getComputedStyle(element);
        return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
      };

      return Array.from(document.querySelectorAll("ul, ol, [role='menu'], [role='menubar'], [role='list']"))
        .filter(isVisible)
        .filter((element) => element.querySelectorAll(clickableSelector).length > 0)
        .map((element) => {
          return [
            cssPath(element),
            element.tagName.toLowerCase(),
            element.getAttribute("role") || "",
            element.id || "",
            Array.from(element.classList).slice(0, 4).join(".")
          ].join("|");
        });
    }, CLICKABLE_SELECTOR);
  }

  private dedupeCandidates(candidates: MenuCandidate[]): MenuCandidate[] {
    const byPath = new Map<string, MenuCandidate>();
    for (const candidate of candidates) {
      const existing = byPath.get(candidate.navPath);
      if (!existing || this.rankCandidate(candidate) > this.rankCandidate(existing)) {
        byPath.set(candidate.navPath, candidate);
      }
    }
    return [...byPath.values()].sort(
      (a, b) => a.level - b.level || (a.orderIndex ?? 0) - (b.orderIndex ?? 0) || b.confidence - a.confidence
    );
  }

  private disambiguateSiblingPaths(candidates: MenuCandidate[]): MenuCandidate[] {
    const output = new Map<number, MenuCandidate>();
    const pathMap = new Map<string, string>();
    const siblingGroups = new Map<string, { nextCount: number; segmentByElement: Map<string, string> }>();
    const indexed = candidates.map((candidate, index) => ({ candidate, index }));

    indexed.sort(
      (a, b) =>
        a.candidate.level - b.candidate.level ||
        (a.candidate.parentPath ?? "").localeCompare(b.candidate.parentPath ?? "") ||
        (a.candidate.orderIndex ?? 0) - (b.candidate.orderIndex ?? 0) ||
        a.index - b.index
    );

    for (const { candidate, index } of indexed) {
      const originalParentPath = candidate.parentPath ?? null;
      const parentPath = originalParentPath ? pathMap.get(originalParentPath) ?? originalParentPath : null;
      const siblingKey = `${parentPath ?? ""}\u0000${candidate.title.replace(/\s+/g, " ").trim()}`;
      const group = siblingGroups.get(siblingKey) ?? { nextCount: 1, segmentByElement: new Map<string, string>() };
      siblingGroups.set(siblingKey, group);
      const elementKey = this.disambiguationElementKey(candidate);
      let segment = elementKey ? group.segmentByElement.get(elementKey) : undefined;
      if (!segment) {
        const count = group.nextCount++;
        segment = count === 1 ? candidate.title : `${candidate.title}[${count}]`;
        if (elementKey) {
          group.segmentByElement.set(elementKey, segment);
        }
      }
      const navPath = parentPath ? `${parentPath}/${segment}` : segment;
      const nextCandidate = navPath === candidate.navPath && parentPath === (candidate.parentPath ?? null)
        ? candidate
        : {
            ...candidate,
            navPath,
            parentPath
          };
      if (!pathMap.has(candidate.navPath)) {
        pathMap.set(candidate.navPath, navPath);
      }
      output.set(index, nextCandidate);
    }

    return candidates.map((_, index) => output.get(index) ?? candidates[index]);
  }

  private disambiguationElementKey(candidate: MenuCandidate): string | null {
    const normalizedTitle = candidate.title.replace(/\s+/g, " ").trim();
    if (candidate.selector) {
      return `selector:${candidate.selector}\u0000${normalizedTitle}`;
    }
    if (candidate.orderIndex !== undefined) {
      return `order:${candidate.orderIndex}\u0000${normalizedTitle}`;
    }
    return null;
  }

  private rankCandidate(candidate: MenuCandidate): number {
    return (
      candidate.confidence * 100 +
      (candidate.url ? 20 : 0) +
      (candidate.route ? 10 : 0) +
      (candidate.selector ? 2 : 0) -
      candidate.level
    );
  }

  chooseHeuristicRoot(candidates: NavigationRootCandidate[], hint?: string | null): NavigationRootCandidate | undefined {
    return [...candidates]
      .map((candidate) => ({
        candidate,
        score: this.scoreGenericRoot(candidate, hint)
      }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score)[0]?.candidate;
  }

  private scoreGenericRoot(candidate: NavigationRootCandidate, hint?: string | null): number {
    return this.scoreRootByStructure(candidate, undefined, hint);
  }

  chooseRegionRoot(
    candidates: NavigationRootCandidate[],
    targetRegion?: TargetRegion,
    configuredSelector?: string | null
  ): NavigationRootCandidate | undefined {
    if (configuredSelector || !targetRegion || targetRegion === "all_visible") {
      return undefined;
    }
    return [...candidates]
      .map((candidate) => ({
        candidate,
        score: this.scoreRegionRoot(candidate, targetRegion)
      }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score)[0]?.candidate;
  }

  private scoreRegionRoot(candidate: NavigationRootCandidate, targetRegion: TargetRegion): number {
    return this.scoreRootByStructure(candidate, targetRegion);
  }

  private scoreRootByStructure(candidate: NavigationRootCandidate, targetRegion?: TargetRegion, hint?: string | null): number {
    const itemScore = candidate.visibleItemCount >= 2 && candidate.visibleItemCount <= 40 ? 10 : -8;
    const textScore = candidate.shortTextRatio * 10 - candidate.numericTextRatio * 8 - candidate.duplicateTextRatio * 6;
    const roleScore =
      candidate.roleHint === "nav" || candidate.roleHint === "menu"
        ? 12
        : candidate.roleHint === "tree" || candidate.roleHint === "table"
          ? -14
          : 0;
    const layoutScore =
      candidate.layoutHint === "horizontal" || candidate.layoutHint === "grid"
        ? 8
        : candidate.layoutHint === "tree" || candidate.layoutHint === "table"
          ? -12
          : candidate.layoutHint === "vertical"
            ? 4
            : 0;
    const locationScore = candidate.locationHint === "top" ? 8 : candidate.locationHint === "side" ? 5 : 0;
    const bodyPenalty = candidate.isBodyLike ? -22 : 0;
    const areaPenalty = candidate.viewportAreaRatio > 0.8 ? -8 : 0;
    const overflowPenalty = candidate.visibleItemCount > 80 || candidate.avgTextLength > 60 ? -12 : 0;
    const regionScore =
      targetRegion === "top_nav"
        ? (candidate.locationHint === "top" ? 18 : -8) + (candidate.layoutHint === "horizontal" ? 10 : 0)
        : targetRegion === "side_nav"
          ? (candidate.locationHint === "side" ? 16 : -6) + (candidate.layoutHint === "vertical" ? 8 : 0)
          : targetRegion === "quick_entry"
            ? (candidate.layoutHint === "grid" ? 20 : -4) + (candidate.visibleItemCount <= 40 ? 8 : -12)
            : targetRegion === "main_menu"
              ? roleScore + layoutScore
              : 0;
    return itemScore + textScore + roleScore + layoutScore + locationScore + bodyPenalty + areaPenalty + overflowPenalty + regionScore + (hint ? scoreMatch(hint, candidate.textSample) * 8 : 0);
  }

  private matchesTargetRegion(candidate: MenuCandidate, targetRegion?: TargetRegion, maxDepth = MAX_DEPTH): boolean {
    if (!targetRegion || targetRegion === "all_visible") {
      return true;
    }
    const text = `${candidate.title} ${candidate.navPath}`;
    if (this.isStructurallyNoisyText(text)) {
      return false;
    }
    if (targetRegion === "quick_entry") {
      return candidate.level <= 2 && candidate.title.length <= 30;
    }
    if (targetRegion === "top_nav") {
      return candidate.level <= maxDepth && candidate.title.length <= 40;
    }
    if (targetRegion === "side_nav" || targetRegion === "main_menu") {
      return candidate.level <= maxDepth && candidate.title.length <= 60;
    }
    return true;
  }

  private async findRegionRootSelector(page: Page, targetRegion?: TargetRegion): Promise<string | null> {
    if (!targetRegion || targetRegion === "all_visible") {
      return null;
    }
    const roots = await this.getRootCandidates(page, { id: 0, name: "", code: "", baseUrl: page.url(), loginType: "none", createdAt: "", updatedAt: "" });
    return this.chooseRegionRoot(roots, targetRegion)?.selector ?? null;
  }

  private isStructurallyNoisyText(text: string): boolean {
    const compact = text.replace(/\s+/g, "");
    if (!compact) return true;
    const digits = Array.from(compact).filter((char) => /\d/.test(char)).length;
    return digits / compact.length > 0.45 || compact.length > 80;
  }

  async enterByText(page: Page, text?: string | null): Promise<EntryNavigationResult> {
    const target = text?.trim();
    if (!target || this.safetyPolicy.isDangerousText(target)) {
      return { clicked: false, changed: false, reason: "missing_or_dangerous_entry_text" };
    }
    const before = await this.capturePageState(page);
    const matchedSelector = await this.findActionableSelectorByText(page, target);
    const locator = matchedSelector ? page.locator(matchedSelector).first() : page.getByText(target, { exact: false }).first();
    if ((await locator.count().catch(() => 0)) === 0) {
      return { clicked: false, changed: false, reason: "entry_text_not_found", matchedSelector, before };
    }
    await locator.hover({ timeout: 5000 }).catch(() => undefined);
    const popupPromise = page.waitForEvent("popup", { timeout: ENTRY_POPUP_WAIT_MS }).catch(() => null);
    const clicked = await locator.click({ timeout: 5000 }).then(() => true).catch(() => false);
    if (!clicked) {
      return { clicked: false, changed: false, reason: "entry_click_failed", matchedSelector, before };
    }
    const popupPage = await popupPromise;
    await Promise.all([
      page.waitForLoadState("domcontentloaded", { timeout: 10000 }).catch(() => undefined),
      popupPage?.waitForLoadState("domcontentloaded", { timeout: 10000 }).catch(() => undefined)
    ]);
    await page.waitForTimeout(1000);
    const after = await this.capturePageState(page);
    const popupUrl = popupPage?.url() || null;
    const reason = this.changedReason(before, after, popupUrl);
    return {
      clicked: true,
      changed: reason !== "unchanged_after_click",
      reason,
      matchedSelector,
      popupUrl,
      popupPage,
      before,
      after
    };
  }

  private async findActionableSelectorByText(page: Page, target: string): Promise<string | null> {
    return page.evaluate(
      ({ text, clickableSelector }) => {
        const cssPath = (element: Element): string => {
          const parts: string[] = [];
          let current: Element | null = element;
          while (current && current !== document.body && parts.length < 6) {
            const tag = current.tagName.toLowerCase();
            const id = current.id ? `#${CSS.escape(current.id)}` : "";
            const cls = Array.from(current.classList)
              .slice(0, 2)
              .map((name) => `.${CSS.escape(name)}`)
              .join("");
            parts.unshift(`${tag}${id}${cls}`);
            current = current.parentElement;
          }
          return parts.join(" > ") || "body";
        };

        const isVisible = (element: Element): boolean => {
          const rect = element.getBoundingClientRect();
          const style = window.getComputedStyle(element);
          return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
        };

        const isActionable = (element: Element): boolean => {
          if (element.matches(clickableSelector)) return true;
          const style = window.getComputedStyle(element);
          return style.cursor === "pointer" || element.hasAttribute("onclick") || element.hasAttribute("tabindex");
        };

        const nearestActionable = (element: Element): Element => {
          let current: Element | null = element;
          while (current && current !== document.body) {
            if (isActionable(current)) return current;
            current = current.parentElement;
          }
          return element;
        };

        const matches = Array.from(document.querySelectorAll("body *"))
          .filter((element) => isVisible(element) && (element.textContent || "").replace(/\s+/g, " ").trim().includes(text))
          .map((element) => {
            const actionable = nearestActionable(element);
            const rect = actionable.getBoundingClientRect();
            const tag = actionable.tagName.toLowerCase();
            const role = actionable.getAttribute("role") || "";
            const actionScore = actionable.matches("a,button,[role='button'],[role='link'],[role='menuitem']") ? 20 : isActionable(actionable) ? 10 : 0;
            const sizePenalty = Math.max(0, (rect.width * rect.height) / Math.max(1, window.innerWidth * window.innerHeight)) * 8;
            return {
              selector: cssPath(actionable),
              score: actionScore - sizePenalty + (tag === "a" || tag === "button" ? 4 : 0) + (role ? 2 : 0)
            };
          })
          .sort((a, b) => b.score - a.score);

        return matches[0]?.selector ?? null;
      },
      { text: target, clickableSelector: CLICKABLE_SELECTOR }
    ).catch(() => null);
  }

  private changedReason(before: PageStateSnapshot, after: PageStateSnapshot, popupUrl?: string | null): string {
    if (popupUrl && popupUrl !== "about:blank") return "popup_opened_after_click";
    if (before.pageUrl !== after.pageUrl) return "page_url_changed_after_click";
    if (before.frameUrls.join("\n") !== after.frameUrls.join("\n")) return "iframe_url_changed_after_click";
    if (before.rootStructureHash !== after.rootStructureHash) return "root_structure_changed_after_click";
    if (before.structureHash !== after.structureHash) return "clickable_structure_changed_after_click";
    if (Math.abs(before.visibleClickableCount - after.visibleClickableCount) >= 3) return "clickable_count_changed_after_click";
    return "unchanged_after_click";
  }

  private async expandLikelyMenus(page: Page, system: SystemRecord, rootSelector?: string | null) {
    const root = this.rootLocator(page, rootSelector ?? system.navRootSelector);
    const expandable = root.locator(EXPANDABLE_SELECTOR);
    const count = Math.min(await expandable.count().catch(() => 0), MAX_EXPANDABLES);
    for (let index = 0; index < count; index += 1) {
      const item = expandable.nth(index);
      const text = await item.innerText({ timeout: 1000 }).catch(() => "");
      if (this.safetyPolicy.isDangerousText(text)) continue;
      await item.hover({ timeout: 1500 }).catch(() => undefined);
      await item.click({ timeout: 1500 }).catch(() => undefined);
      if (index % 10 === 0) await page.waitForTimeout(100);
    }
    await page.waitForTimeout(400);
  }

  private rootLocator(page: Page, selector?: string | null): Locator {
    return selector ? page.locator(selector).first() : page.locator("body");
  }

  private async ensureBrowserHelpers(page: Page) {
    await page.evaluate("globalThis.__name = globalThis.__name || ((fn) => fn)").catch(() => undefined);
  }
}
