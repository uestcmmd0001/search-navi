export interface BrowserAddressResult {
  url: string | null;
  route: string | null;
  target: string | null;
  evidence: Record<string, unknown>;
}

export const BROWSER_ADDRESS_EXTRACTOR_SOURCE = String.raw`
(element) => {
  const isMeaningfulAttribute = (value) => {
    const trimmed = String(value || "").trim();
    if (!trimmed) return false;
    const lower = trimmed.toLowerCase();
    if (lower === "#" || lower === "javascript:;" || lower === "javascript:void(0)" || lower === "javascript:void(0);") {
      return false;
    }
    if (lower.startsWith("javascript:")) return false;
    if (trimmed.startsWith("#") && !trimmed.startsWith("#/") && !trimmed.startsWith("#!") && !trimmed.startsWith("#?")) {
      return false;
    }
    return true;
  };

  const absoluteHref = (node) => {
    const rawHref = node.getAttribute("href");
    if (!isMeaningfulAttribute(rawHref)) return null;
    return node instanceof HTMLAnchorElement ? node.href : rawHref;
  };

  const firstMeaningful = (values) => values.find((value) => isMeaningfulAttribute(value)) || null;
  const firstAttr = (node, names) => firstMeaningful(names.map((name) => node.getAttribute(name)));
  const onclickUrl = (node) => {
    const onclick = node.getAttribute("onclick");
    return onclick?.match(/['"]([^'"]+(?:\.do|\.html|\.jsp|\/[A-Za-z0-9_-]+|\?)[^'"]*)['"]/i)?.[1] || null;
  };

  const isExpandableContainer = (node) => {
    const className = String(node.getAttribute("class") || "");
    const ariaHasPopup = node.getAttribute("aria-haspopup");
    const ariaExpanded = node.getAttribute("aria-expanded");
    const ariaControls = node.getAttribute("aria-controls");
    const controlsElement = ariaControls ? document.getElementById(ariaControls) : null;
    const hasOwnedMenu = Boolean(node.querySelector(":scope > ul, :scope > ol, :scope > [role='menu'], :scope > [role='tree'], :scope > [role='list']"));
    return Boolean(
      hasOwnedMenu ||
        controlsElement ||
        ariaExpanded != null ||
        ariaHasPopup === "true" ||
        /submenu|dropdown|expand/i.test(className)
    );
  };

  const collectNodes = () => {
    const descendants = isExpandableContainer(element)
      ? []
      : Array.from(
          element.querySelectorAll("a[href], [data-href], [data-url], [to], [data-route], [data-path], [onclick]")
        );
    const ancestors = [];
    let current = element.parentElement;
    while (current && current !== document.body && ancestors.length < 3) {
      if (current.matches("a[href], [data-href], [data-url], [to], [data-route], [data-path], [onclick]")) {
        ancestors.push(current);
      }
      current = current.parentElement;
    }
    return [element, ...descendants, ...ancestors];
  };

  const nodes = collectNodes();
  let url = null;
  let route = null;
  let target = element.getAttribute("target");
  let source = null;
  const inspected = [];

  for (const node of nodes) {
    const nodeUrl = absoluteHref(node) || firstAttr(node, ["data-href", "data-url"]);
    const nodeRoute = firstAttr(node, ["to", "data-route", "data-path"]) || onclickUrl(node);
    inspected.push({
      tag: node.tagName.toLowerCase(),
      id: node.id || null,
      className: node.getAttribute("class"),
      href: node.getAttribute("href"),
      dataHref: node.getAttribute("data-href"),
      dataUrl: node.getAttribute("data-url"),
      to: node.getAttribute("to"),
      dataRoute: node.getAttribute("data-route"),
      dataPath: node.getAttribute("data-path"),
      target: node.getAttribute("target"),
      onclick: node.getAttribute("onclick"),
      onclickUrl: onclickUrl(node)
    });
    if (!target && node.getAttribute("target")) {
      target = node.getAttribute("target");
    }
    if (!url && nodeUrl) {
      url = nodeUrl;
      source = source || (node === element ? "self_url" : element.contains(node) ? "descendant_url" : "ancestor_url");
    }
    if (!route && nodeRoute) {
      route = nodeRoute;
      source = source || (node === element ? "self_route" : element.contains(node) ? "descendant_route" : "ancestor_route");
    }
    if (url && route) break;
  }

  return {
    url,
    route,
    target: target || null,
    evidence: {
      source,
      inspected: inspected.slice(0, 8)
    }
  };
}
`;
