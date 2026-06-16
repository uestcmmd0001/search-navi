import { Page } from "playwright";
import { MenuCandidate, SystemRecord, VerifiedMenuCandidate } from "../types/domain.js";
import { SafetyPolicy } from "./safety-policy.js";

export class UrlVerifier {
  constructor(private readonly safetyPolicy = new SafetyPolicy()) {}

  async verify(page: Page, system: SystemRecord, candidate: MenuCandidate): Promise<VerifiedMenuCandidate> {
    const fromAttributes = await this.readElementTargets(page, candidate);
    const merged: MenuCandidate = {
      ...candidate,
      url: candidate.url ?? fromAttributes.url,
      route: candidate.route ?? fromAttributes.route,
      rawPayload: candidate.rawPayload ?? fromAttributes.rawPayload
    };

    const directUrl = merged.url ? this.resolveUrl(merged.url, system.baseUrl) : null;
    if (directUrl && this.isAllowedUrl(directUrl, system)) {
      return {
        ...merged,
        url: merged.url,
        resolvedUrl: directUrl,
        openTarget: "same_page",
        verified: true,
        verificationReason: "candidate_url_present"
      };
    }

    if (!merged.selector || this.safetyPolicy.isDangerousText(merged.title)) {
      return {
        ...merged,
        verified: false,
        verificationReason: "missing_selector_or_dangerous_text"
      };
    }

    const before = await this.snapshot(page);
    const element = page.locator(merged.selector).first();
    const popupPromise = page.waitForEvent("popup", { timeout: 3000 }).catch(() => null);
    const clicked = await element
      .click({ timeout: 5000 })
      .then(() => true)
      .catch(() => false);
    const popup = await popupPromise;

    if (!clicked) {
      return {
        ...merged,
        verified: false,
        verificationReason: "click_failed"
      };
    }

    await page.waitForLoadState("domcontentloaded", { timeout: 10000 }).catch(() => undefined);
    await page.waitForTimeout(500);
    const after = await this.snapshot(page);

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
          verified: true,
          verificationReason: "popup_url_after_click"
        };
      }
    }

    if (after.pageUrl !== before.pageUrl && this.isAllowedUrl(after.pageUrl, system)) {
      return {
        ...merged,
        resolvedUrl: after.pageUrl,
        confidence: Math.max(merged.confidence, 0.86),
        openTarget: "same_page",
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
        verified: true,
        verificationReason: "iframe_url_changed_after_click"
      };
    }

    const route = merged.route ? this.resolveUrl(merged.route, system.baseUrl) : null;
    if (route && this.isAllowedUrl(route, system)) {
      return {
        ...merged,
        resolvedUrl: route,
        confidence: Math.max(merged.confidence, 0.8),
        openTarget: "unknown",
        verified: true,
        verificationReason: "route_resolved_from_attribute"
      };
    }

    return {
      ...merged,
      verified: false,
      verificationReason: after.pageUrl === before.pageUrl ? "url_and_iframe_unchanged_after_click" : "url_outside_system_after_click"
    };
  }

  private async readElementTargets(page: Page, candidate: MenuCandidate) {
    if (!candidate.selector) {
      return { url: null, route: null, rawPayload: null };
    }
    return page
      .locator(candidate.selector)
      .first()
      .evaluate((element) => {
        const href = element instanceof HTMLAnchorElement ? element.href : element.getAttribute("href");
        const route =
          element.getAttribute("to") ||
          element.getAttribute("data-route") ||
          element.getAttribute("data-path") ||
          element.getAttribute("data-url") ||
          null;
        const onclick = element.getAttribute("onclick");
        const onclickUrl = onclick?.match(/['"]([^'"]+(?:\.do|\.html|\.jsp|\/[A-Za-z0-9_-]+|\?)[^'"]*)['"]/i)?.[1] ?? null;
        return {
          url: href,
          route: route || onclickUrl,
          rawPayload: JSON.stringify({
            href,
            route,
            onclick
          })
        };
      })
      .catch(() => ({ url: null, route: null, rawPayload: null }));
  }

  private async snapshot(page: Page) {
    return {
      pageUrl: page.url(),
      iframeUrls: page.frames().map((frame) => frame.url()).filter((url) => url && url !== "about:blank")
    };
  }

  private resolveUrl(value: string, baseUrl: string): string | null {
    try {
      return new URL(value, baseUrl).toString();
    } catch {
      return null;
    }
  }

  private isAllowedUrl(url: string, system: SystemRecord): boolean {
    try {
      const target = new URL(url);
      const base = new URL(system.baseUrl);
      return target.origin === base.origin;
    } catch {
      return false;
    }
  }
}
