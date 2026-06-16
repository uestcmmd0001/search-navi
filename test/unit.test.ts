import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";
import { scoreMatch } from "../src/services/text-match.js";
import { IntentAnalyzer } from "../src/services/intent-analyzer.js";
import { OpenAiLlmAnalyzer, HeuristicLlmAnalyzer } from "../src/services/llm-analyzer.js";
import { buildMenuTree } from "../src/services/system-store.js";
import { NavigationExtractor } from "../src/services/navigation-extractor.js";
import { NavigationScanService } from "../src/services/navigation-scan-service.js";
import { UrlVerifier } from "../src/services/url-verifier.js";
import type { SystemRecord, MenuCandidate, MenuRecord, NavigationRootCandidate } from "../src/types/domain.js";

function fakeLlm(opts: { enabled: boolean; reply?: unknown; throws?: boolean }) {
  return {
    enabled: opts.enabled,
    async chatJson() {
      if (opts.throws) throw new Error("boom");
      return opts.reply;
    }
  } as any;
}

const systems: SystemRecord[] = [
  {
    id: 1,
    name: "财务平台",
    code: "finance",
    baseUrl: "https://f.example.com",
    loginType: "none",
    createdAt: "",
    updatedAt: ""
  },
  {
    id: 2,
    name: "人力资源系统",
    code: "hr",
    baseUrl: "https://hr.example.com",
    loginType: "none",
    createdAt: "",
    updatedAt: ""
  }
];

// —— text-match 分层打分 ——
test("scoreMatch: 完整包含 > 连续子串 > 单字符兜底", () => {
  const full = scoreMatch("报销", "费用报销单");
  const sub = scoreMatch("报销单据", "费用报销表");
  const charOnly = scoreMatch("订单", "单据"); // 仅共享"单"字
  assert.ok(full > sub, `full(${full}) 应 > sub(${sub})`);
  assert.ok(sub > charOnly, `sub(${sub}) 应 > charOnly(${charOnly})`);
  assert.ok(charOnly < 0.2, `单字符重合应被压到最低: ${charOnly}`);
});

// —— IntentAnalyzer 降级：名为"财务平台"不再被错拼成"财务系统" ——
test("heuristicFallback: 匹配真实系统名（含非'系统'后缀）", () => {
  const analyzer = new IntentAnalyzer(fakeLlm({ enabled: false }));
  const r = analyzer.heuristicFallback("查一下财务平台的报销菜单", systems);
  assert.equal(r.systemId, 1);
  assert.equal(r.systemName, "财务平台");
  assert.equal(r.targetMenu, "报销");
});

// —— IntentAnalyzer: LLM 失败回退到启发式 ——
test("analyze: LLM 抛错时降级到关键词匹配", async () => {
  const analyzer = new IntentAnalyzer(fakeLlm({ enabled: true, throws: true }));
  const r = await analyzer.analyze("进入人力资源系统的请假入口", systems);
  assert.equal(r.source, "heuristic");
  assert.equal(r.systemId, 2);
});

// —— IntentAnalyzer: 防幻觉，LLM 返回越界 systemId → null ——
test("analyze: LLM 返回不存在的 systemId 被视为未识别", async () => {
  const analyzer = new IntentAnalyzer(
    fakeLlm({ enabled: true, reply: { systemId: 999, targetMenu: "报销", intent: "find_menu_url" } })
  );
  const r = await analyzer.analyze("xxx", systems);
  assert.equal(r.systemId, null);
  assert.equal(r.source, "heuristic");
});

// —— OpenAiLlmAnalyzer: index 越界 → 降级到启发式，不崩 ——
test("rerankMenus: LLM 返回越界 index 时降级", async () => {
  const candidates: MenuCandidate[] = [
    { title: "首页", navPath: "首页", level: 1, confidence: 0.7, source: "heuristic" },
    { title: "费用报销单", navPath: "费用管理/费用报销单", level: 2, confidence: 0.72, source: "heuristic" }
  ];
  const analyzer = new OpenAiLlmAnalyzer(
    fakeLlm({ enabled: true, reply: { index: 99, confidence: 0.9, reason: "x" } }),
    new HeuristicLlmAnalyzer()
  );
  const ranked = await analyzer.rerankMenus("报销", candidates);
  // 降级后启发式应把"费用报销单"排到前面
  assert.equal(ranked[0].title, "费用报销单");
});

// —— OpenAiLlmAnalyzer: 正常选择，选中项提到第一位并带 reason ——
test("rerankMenus: 合法 index 选中项置顶并保留 reason", async () => {
  const candidates: MenuCandidate[] = [
    { title: "首页", navPath: "首页", level: 1, confidence: 0.7, source: "heuristic" },
    { title: "费用报销单", navPath: "费用管理/费用报销单", level: 2, confidence: 0.72, source: "heuristic" }
  ];
  const analyzer = new OpenAiLlmAnalyzer(
    fakeLlm({ enabled: true, reply: { index: 1, confidence: 0.93, reason: "用户说报销，路径为费用管理/费用报销单" } })
  );
  const ranked = await analyzer.rerankMenus("报销", candidates);
  assert.equal(ranked[0].title, "费用报销单");
  assert.equal(ranked[0].source, "llm");
  assert.equal(ranked[0].confidence, 0.93);
  assert.match(ranked[0].reason ?? "", /费用管理/);
});

test("buildMenuTree: 根据 parentPath 构建树并按 orderIndex 排序", () => {
  const records: MenuRecord[] = [
    menuRecord({ id: 2, title: "二级菜单", navPath: "一级菜单/二级菜单", parentPath: "一级菜单", level: 2, orderIndex: 2 }),
    menuRecord({ id: 1, title: "一级菜单", navPath: "一级菜单", level: 1, orderIndex: 1 }),
    menuRecord({ id: 3, title: "首页", navPath: "首页", level: 1, orderIndex: 0 })
  ];
  const tree = buildMenuTree(records);
  assert.equal(tree[0].title, "首页");
  assert.equal(tree[1].title, "一级菜单");
  assert.equal(tree[1].children[0].title, "二级菜单");
});

test("NavigationExtractor: 生成 navPath 和 parentPath", async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  try {
    await page.setContent(`
      <nav class="top-nav">
        <ul>
          <li>
            <button>一级菜单</button>
            <ul>
              <li><a href="/todo">二级菜单</a></li>
            </ul>
          </li>
        </ul>
      </nav>
    `);
    const extractor = new NavigationExtractor();
    const rows = await extractor.extract(page, systems[0], ".top-nav");
    const item = rows.find((row) => row.title === "二级菜单");
    assert.equal(item?.navPath, "一级菜单/二级菜单");
    assert.equal(item?.parentPath, "一级菜单");
  } finally {
    await browser.close();
  }
});

test("NavigationExtractor: hover 展开后采集子菜单并生成父子路径", async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  try {
    await page.setContent(`
      <style>
        .submenu { display: none; position: absolute; top: 40px; left: 0; }
        .nav-item:hover .submenu { display: block; }
      </style>
      <nav class="top-nav">
        <ul role="menu">
          <li class="nav-item" role="menuitem">
            <span>一级菜单</span>
            <ul class="submenu" role="menu">
              <li><a href="/child-a">子菜单A</a></li>
              <li><a href="/child-b">子菜单B</a></li>
            </ul>
          </li>
        </ul>
      </nav>
    `);
    const extractor = new NavigationExtractor();
    const rows = await extractor.extract(page, systems[0], ".top-nav", { expandMenus: true });
    const child = rows.find((row) => row.title === "子菜单A");
    assert.equal(child?.navPath, "一级菜单/子菜单A");
    assert.equal(child?.parentPath, "一级菜单");
    assert.match(child?.url ?? "", /\/child-a$/);
    const payload = JSON.parse(child?.rawPayload ?? "{}");
    assert.equal(payload.discovery?.relation?.parentTitle, "一级菜单");
    assert.ok(payload.discovery?.relation?.relationTypes?.includes("interaction_revealed"));
    assert.equal(payload.discovery?.surface?.source, "hover");
  } finally {
    await browser.close();
  }
});

test("NavigationExtractor: hover 后挂到 body 的 popup 菜单按交互关系归属", async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  try {
    await page.setContent(`
      <style>
        .top-nav { position: relative; }
        .nav-item { display: inline-block; padding: 8px 16px; }
        .portal-menu { display: none; position: absolute; top: 44px; left: 16px; }
        body:has(.nav-item:hover) .portal-menu { display: block; }
      </style>
      <nav class="top-nav">
        <ul role="menu">
          <li class="nav-item" role="menuitem"><span>一级菜单</span></li>
        </ul>
      </nav>
      <ul class="portal-menu" role="menu">
        <li><a href="/portal-child">门户子菜单</a></li>
      </ul>
    `);
    const extractor = new NavigationExtractor();
    const rows = await extractor.extract(page, systems[0], ".top-nav", { expandMenus: true });
    const child = rows.find((row) => row.title === "门户子菜单");
    assert.equal(child?.navPath, "一级菜单/门户子菜单");
    assert.equal(child?.parentPath, "一级菜单");
    const payload = JSON.parse(child?.rawPayload ?? "{}");
    assert.equal(payload.discovery?.surface?.type, "popup");
    assert.equal(payload.discovery?.relation?.parentTitle, "一级菜单");
    assert.ok(payload.discovery?.relation?.score >= 0.38);
  } finally {
    await browser.close();
  }
});

test("NavigationExtractor: hover 展开不会把原本可见的主体链接挂成子菜单", async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  try {
    await page.setContent(`
      <style>
        .submenu { display: none; position: absolute; top: 40px; left: 0; }
        .nav-item:hover .submenu { display: block; }
      </style>
      <nav class="top-nav">
        <ul role="menu">
          <li class="nav-item" role="menuitem">
            <span>一级菜单</span>
            <ul class="submenu" role="menu">
              <li><a href="/child-a">子菜单A</a></li>
            </ul>
          </li>
        </ul>
      </nav>
      <main>
        <ul>
          <li><a href="/news">主体新闻链接</a></li>
        </ul>
      </main>
    `);
    const extractor = new NavigationExtractor();
    const rows = await extractor.extract(page, systems[0], ".top-nav", { expandMenus: true });
    assert.ok(rows.some((row) => row.navPath === "一级菜单/子菜单A"));
    assert.ok(!rows.some((row) => row.navPath === "一级菜单/主体新闻链接"));
  } finally {
    await browser.close();
  }
});

test("NavigationExtractor: 每个母导航只采集当前 hover 打开的最近子菜单容器", async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  try {
    await page.setContent(`
      <style>
        .nav { display: flex; gap: 24px; }
        .nav-item { position: relative; padding: 8px; }
        .submenu { display: none; position: absolute; top: 36px; left: 0; width: 120px; }
        .nav-item:hover .submenu { display: block; }
      </style>
      <nav class="top-nav">
        <ul class="nav" role="menu">
          <li class="nav-item" role="menuitem">
            <span>母菜单A</span>
            <ul class="submenu" role="menu">
              <li><a href="/a">子菜单A</a></li>
            </ul>
          </li>
          <li class="nav-item" role="menuitem">
            <span>母菜单B</span>
            <ul class="submenu" role="menu">
              <li><a href="/b">子菜单B</a></li>
            </ul>
          </li>
        </ul>
      </nav>
    `);
    const extractor = new NavigationExtractor();
    const rows = await extractor.extract(page, systems[0], ".top-nav", { expandMenus: true });
    assert.ok(rows.some((row) => row.navPath === "母菜单A/子菜单A"));
    assert.ok(rows.some((row) => row.navPath === "母菜单B/子菜单B"));
    assert.ok(!rows.some((row) => row.navPath === "母菜单B/子菜单A"));
  } finally {
    await browser.close();
  }
});

test("NavigationExtractor: hover 后顶部母导航根变化不会被当成子菜单", async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  try {
    await page.setContent(`
      <style>
        .top-nav { position: relative; width: 720px; overflow: visible; }
        .nav-root { display: flex; gap: 24px; width: 1400px; transition: none; }
        .nav-root:hover { transform: translateX(-80px); }
        .nav-item { display: inline-block; padding: 8px; }
        .popup { display: none; position: absolute; top: 42px; left: 120px; width: 120px; }
        .nav-item:nth-child(2):hover .popup { display: block; }
      </style>
      <nav class="top-nav">
        <ul class="nav-root" role="menu">
          <li class="nav-item" role="menuitem"><span>母菜单A</span></li>
          <li class="nav-item" role="menuitem">
            <span>母菜单B</span>
            <ul class="popup" role="menu">
              <li><a href="/b-child">子菜单B</a></li>
            </ul>
          </li>
          <li class="nav-item" role="menuitem"><span>母菜单C</span></li>
          <li class="nav-item" role="menuitem"><span>母菜单D</span></li>
          <li class="nav-item" role="menuitem"><span>母菜单E</span></li>
          <li class="nav-item" role="menuitem"><span>母菜单F</span></li>
          <li class="nav-item" role="menuitem"><span>母菜单G</span></li>
          <li class="nav-item" role="menuitem"><span>母菜单H</span></li>
          <li class="nav-item" role="menuitem"><span>母菜单I</span></li>
          <li class="nav-item" role="menuitem"><span>母菜单J</span></li>
          <li class="nav-item" role="menuitem"><span>母菜单K</span></li>
          <li class="nav-item" role="menuitem"><span>母菜单L</span></li>
        </ul>
      </nav>
    `);
    const extractor = new NavigationExtractor();
    const rows = await extractor.extract(page, systems[0], ".top-nav", { expandMenus: true });
    assert.ok(rows.some((row) => row.navPath === "母菜单B/子菜单B"));
    assert.ok(!rows.some((row) => row.navPath === "母菜单B/母菜单A"));
    assert.ok(!rows.some((row) => row.navPath === "母菜单B/母菜单C"));
  } finally {
    await browser.close();
  }
});

test("NavigationExtractor: 复用同一个 portal popup 时不会重复归属给后续母导航", async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  try {
    await page.setContent(`
      <style>
        .nav { display: flex; gap: 24px; }
        .nav-item { padding: 8px 16px; }
        .portal-menu { display: none; position: absolute; top: 44px; left: 16px; width: 160px; }
      </style>
      <nav class="top-nav">
        <ul class="nav" role="menu">
          <li class="nav-item" role="menuitem" onmouseenter="window.showSharedPortal(this)"><span>母菜单A</span></li>
          <li class="nav-item" role="menuitem" onmouseenter="window.showSharedPortal(this)"><span>母菜单B</span></li>
        </ul>
      </nav>
      <ul class="portal-menu" role="menu">
        <li><a href="/shared-a">共享子菜单A</a></li>
        <li><a href="/shared-b">共享子菜单B</a></li>
      </ul>
      <script>
        window.showSharedPortal = function (trigger) {
          const menu = document.querySelector(".portal-menu");
          const rect = trigger.getBoundingClientRect();
          menu.style.display = "block";
          menu.style.left = Math.round(rect.left) + "px";
          menu.style.top = "44px";
        };
      </script>
    `);
    const extractor = new NavigationExtractor();
    const rows = await extractor.extract(page, systems[0], ".top-nav", { expandMenus: true });
    assert.ok(rows.some((row) => row.navPath === "母菜单A/共享子菜单A"));
    assert.ok(rows.some((row) => row.navPath === "母菜单A/共享子菜单B"));
    assert.ok(!rows.some((row) => row.navPath === "母菜单B/共享子菜单A"));
    assert.ok(!rows.some((row) => row.navPath === "母菜单B/共享子菜单B"));
  } finally {
    await browser.close();
  }
});

test("NavigationExtractor: popup 中无地址的一级母导航同名项不会泄漏为子菜单", async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  try {
    await page.setContent(`
      <style>
        .nav { display: flex; gap: 24px; }
        .nav-item { padding: 8px 16px; }
        .portal-menu { display: none; position: absolute; top: 44px; left: 16px; width: 180px; }
      </style>
      <nav class="top-nav">
        <ul class="nav" role="menu">
          <li class="nav-item" role="menuitem" onmouseenter="document.querySelector('.portal-menu').style.display='block'">
            <span>母菜单A</span>
          </li>
          <li class="nav-item" role="menuitem"><span>母菜单B</span></li>
        </ul>
      </nav>
      <ul class="portal-menu" role="menu">
        <li role="menuitem">母菜单B</li>
        <li><a href="/real-child">真实子菜单</a></li>
      </ul>
    `);
    const extractor = new NavigationExtractor();
    const rows = await extractor.extract(page, systems[0], ".top-nav", { expandMenus: true });
    assert.ok(rows.some((row) => row.navPath === "母菜单A/真实子菜单"));
    assert.ok(!rows.some((row) => row.navPath === "母菜单A/母菜单B"));
  } finally {
    await browser.close();
  }
});

test("NavigationExtractor: 同 class 同级菜单生成唯一 selector", async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  try {
    await page.setContent(`
      <nav class="top-nav">
        <ul>
          <li class="same" role="menuitem">一级菜单A</li>
          <li class="same" role="menuitem">一级菜单B</li>
        </ul>
      </nav>
    `);
    const extractor = new NavigationExtractor();
    const rows = await extractor.extract(page, systems[0], ".top-nav", { expandMenus: false });
    const selectors = rows.map((row) => row.selector);
    assert.equal(new Set(selectors).size, selectors.length);
    assert.ok(selectors.some((selector) => selector?.includes(":nth-of-type(1)")));
    assert.ok(selectors.some((selector) => selector?.includes(":nth-of-type(2)")));
  } finally {
    await browser.close();
  }
});

test("chooseNavigationRoot: LLM 越界时降级到启发式", async () => {
  const analyzer = new OpenAiLlmAnalyzer(
    fakeLlm({ enabled: true, reply: { index: 99, confidence: 0.9, reason: "x" } }),
    new HeuristicLlmAnalyzer()
  );
  const candidates: NavigationRootCandidate[] = [
    rootCandidate({ index: 0, selector: ".noise", textSample: "欢迎页", itemCount: 1, visibleItemCount: 1, depthScore: 0, locationHint: "unknown" }),
    rootCandidate({
      index: 1,
      selector: ".main-nav",
      textSample: "首页 菜单 项目",
      itemCount: 6,
      visibleItemCount: 6,
      depthScore: 2,
      locationHint: "top",
      layoutHint: "horizontal",
      roleHint: "nav"
    })
  ];
  const chosen = await analyzer.chooseNavigationRoot("主导航", candidates);
  assert.equal(chosen?.selector, ".main-nav");
});

test("UrlVerifier: 识别 hash route 和 iframe URL", async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  try {
    await page.route("https://f.example.com/**", async (route) => {
      await route.fulfill({ status: 200, body: "<html><body></body></html>", contentType: "text/html" });
    });
    await page.goto("https://f.example.com/");
    await page.setContent(`
      <a id="hash" href="#/todo">待办事项</a>
      <button id="frame" onclick="document.querySelector('iframe').src='/frame/todo.html'">框架待办</button>
      <iframe src="about:blank"></iframe>
    `);
    const verifier = new UrlVerifier();
    const hash = await verifier.verify(page, systems[0], {
      title: "待办事项",
      navPath: "待办事项",
      selector: "#hash",
      level: 1,
      confidence: 0.7,
      source: "heuristic"
    });
    assert.equal(hash.verified, true);
    assert.match(hash.resolvedUrl ?? "", /#\/todo$/);

    const frame = await verifier.verify(page, systems[0], {
      title: "框架待办",
      navPath: "框架待办",
      selector: "#frame",
      level: 1,
      confidence: 0.7,
      source: "heuristic"
    });
    assert.equal(frame.verified, true);
    assert.match(frame.iframeUrl ?? "", /\/frame\/todo\.html$/);
  } finally {
    await browser.close();
  }
});

test("NavigationExtractor.enterByText: click 成功但页面状态不变时不视为进入成功", async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  try {
    await page.setContent(`<button id="entry">入口</button>`);
    const extractor = new NavigationExtractor();
    const result = await extractor.enterByText(page, "入口");
    assert.equal(result.clicked, true);
    assert.equal(result.changed, false);
    assert.equal(result.reason, "unchanged_after_click");
  } finally {
    await browser.close();
  }
});

test("NavigationExtractor.enterByText: hash route 变化视为进入成功", async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  try {
    await page.setContent(`<a id="entry" href="#/next">入口</a>`);
    const extractor = new NavigationExtractor();
    const result = await extractor.enterByText(page, "入口");
    assert.equal(result.clicked, true);
    assert.equal(result.changed, true);
    assert.equal(result.reason, "page_url_changed_after_click");
  } finally {
    await browser.close();
  }
});

test("NavigationExtractor.enterByText: iframe URL 变化视为进入成功", async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  try {
    await page.route("https://f.example.com/**", async (route) => {
      await route.fulfill({ status: 200, body: "<html><body></body></html>", contentType: "text/html" });
    });
    await page.goto("https://f.example.com/");
    await page.setContent(`
      <button id="entry" onclick="document.querySelector('iframe').src='/frame/next.html'">入口</button>
      <iframe src="about:blank"></iframe>
    `);
    const extractor = new NavigationExtractor();
    const result = await extractor.enterByText(page, "入口");
    assert.equal(result.clicked, true);
    assert.equal(result.changed, true);
    assert.equal(result.reason, "iframe_url_changed_after_click");
  } finally {
    await browser.close();
  }
});

function menuRecord(input: Partial<MenuRecord> & { id: number; title: string; navPath: string; level: number }): MenuRecord {
  return {
    systemId: 1,
    confidence: 0.8,
    source: "heuristic",
    createdAt: "",
    updatedAt: "",
    ...input
  };
}

function rootCandidate(input: Partial<NavigationRootCandidate> & { index: number; selector: string; textSample: string }): NavigationRootCandidate {
  return {
    itemCount: 0,
    visibleItemCount: 0,
    avgTextLength: 0,
    shortTextRatio: 0,
    numericTextRatio: 0,
    duplicateTextRatio: 0,
    depthScore: 0,
    locationHint: "unknown",
    layoutHint: "unknown",
    roleHint: "unknown",
    viewportAreaRatio: 0,
    isBodyLike: false,
    isScrollable: false,
    ...input
  };
}

test("HeuristicLlmAnalyzer.parseScanInstruction: 不硬编码区域词表", async () => {
  const analyzer = new HeuristicLlmAnalyzer();
  const r = await analyzer.parseScanInstruction("登录财务平台，点击入口，获取顶部导航结构树", systems);
  assert.equal(r.targetRegion, null);
  assert.equal(r.entryText, "入口");
  assert.equal(r.targetNavigation, "navigation");
});

test("OpenAiLlmAnalyzer.parseScanInstruction: 目标区域由 LLM 语义判断", async () => {
  const analyzer = new OpenAiLlmAnalyzer(
    fakeLlm({
      enabled: true,
      reply: { systemId: 1, entryText: "入口", targetNavigation: "导航", targetRegion: "main_menu", intent: "scan_navigation" }
    })
  );
  const r = await analyzer.parseScanInstruction("看看财务平台的导航", systems);
  assert.equal(r.targetRegion, "main_menu");
  assert.equal(r.source, "llm");
});

test("OpenAiLlmAnalyzer.parseScanInstruction: 无明确词时采用 LLM 判断", async () => {
  const analyzer = new OpenAiLlmAnalyzer(
    fakeLlm({
      enabled: true,
      reply: { systemId: 1, entryText: null, targetNavigation: "导航", targetRegion: "side_nav", intent: "scan_navigation" }
    })
  );
  const r = await analyzer.parseScanInstruction("看看财务平台的菜单", systems);
  assert.equal(r.targetRegion, "side_nav");
});

test("NavigationExtractor: 大规模相似列表不会压过结构化顶部导航", () => {
  const extractor = new NavigationExtractor();
  const candidates: NavigationRootCandidate[] = [
    rootCandidate({
      index: 0,
      selector: ".large-list",
      textSample: "项目 项目 项目 项目",
      itemCount: 200,
      visibleItemCount: 200,
      avgTextLength: 3,
      shortTextRatio: 0.95,
      numericTextRatio: 0.02,
      duplicateTextRatio: 0.82,
      locationHint: "main",
      layoutHint: "tree",
      roleHint: "table",
      viewportAreaRatio: 0.92,
      isBodyLike: true,
      isScrollable: true
    }),
    rootCandidate({
      index: 1,
      selector: ".top-nav",
      textSample: "首页 菜单 设置",
      itemCount: 8,
      visibleItemCount: 8,
      avgTextLength: 3,
      shortTextRatio: 1,
      numericTextRatio: 0,
      duplicateTextRatio: 0.05,
      depthScore: 1,
      locationHint: "top",
      layoutHint: "horizontal",
      roleHint: "nav",
      viewportAreaRatio: 0.18,
      isBodyLike: false,
      isScrollable: false
    })
  ];
  assert.equal(extractor.chooseHeuristicRoot(candidates, "主导航")?.selector, ".top-nav");
});

test("NavigationExtractor: 区域选择使用布局结构信号", () => {
  const extractor = new NavigationExtractor();
  const candidates: NavigationRootCandidate[] = [
    rootCandidate({
      index: 0,
      selector: ".grid",
      textSample: "A B C D",
      itemCount: 12,
      visibleItemCount: 12,
      avgTextLength: 2,
      shortTextRatio: 1,
      numericTextRatio: 0,
      duplicateTextRatio: 0,
      locationHint: "main",
      layoutHint: "grid",
      roleHint: "list",
      viewportAreaRatio: 0.25,
      isBodyLike: false,
      isScrollable: false
    }),
    rootCandidate({
      index: 1,
      selector: ".side",
      textSample: "A B C D",
      itemCount: 12,
      visibleItemCount: 12,
      avgTextLength: 2,
      shortTextRatio: 1,
      numericTextRatio: 0,
      duplicateTextRatio: 0,
      locationHint: "side",
      layoutHint: "vertical",
      roleHint: "menu",
      viewportAreaRatio: 0.25,
      isBodyLike: false,
      isScrollable: false
    })
  ];
  assert.equal(extractor.chooseRegionRoot(candidates, "quick_entry")?.selector, ".grid");
  assert.equal(extractor.chooseRegionRoot(candidates, "side_nav")?.selector, ".side");
});

test("NavigationScanService: 指定区域找不到合格根时失败且不落库", async () => {
  const system = systems[0];
  let upsertCalled = false;
  let extractCalled = false;
  let finished: { status: string; error?: string } | undefined;
  const scanner = new NavigationScanService(
    {
      listSystems: () => [system],
      getSystemById: () => system,
      createScanRun: () => ({ id: 101, systemId: system.id, status: "running", startedAt: "" }),
      finishScanRun: (_id: number, status: string, error?: string) => {
        finished = { status, error };
      },
      upsertMenus: () => {
        upsertCalled = true;
        return [];
      },
      addAlias: () => undefined
    } as any,
    {
      open: async () => ({ page: {} as any, close: async () => undefined })
    } as any,
    { loginIfNeeded: async () => undefined } as any,
    {
      getRootCandidates: async () => [
        rootCandidate({
          index: 0,
          selector: ".large-tree",
          textSample: "A B C",
          itemCount: 200,
          visibleItemCount: 200,
          locationHint: "side",
          layoutHint: "tree",
          roleHint: "tree",
          viewportAreaRatio: 0.8,
          isScrollable: true
        })
      ],
      chooseRegionRoot: () => undefined,
      chooseHeuristicRoot: () => undefined,
      extract: async () => {
        extractCalled = true;
        return [];
      }
    } as any,
    {} as any,
    {
      parseScanInstruction: async () => ({
        systemId: system.id,
        systemName: system.name,
        entryText: null,
        targetNavigation: "navigation",
        targetRegion: "top_nav",
        intent: "scan_navigation",
        source: "llm"
      }),
      chooseNavigationRoot: async () => null,
      generateAliases: async () => [],
      rerankMenus: async (_target: string, candidates: MenuCandidate[]) => candidates
    } as any
  );

  const result = await scanner.scanNavigation("scan", { targetRegion: "top_nav", debugRoots: true });
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.reason : "", /targetRegion=top_nav/);
  assert.equal(extractCalled, false);
  assert.equal(upsertCalled, false);
  assert.equal(finished?.status, "failed");
});

test("NavigationScanService: 入口点击后无状态变化时失败且不落库", async () => {
  const system = systems[0];
  let rootCandidatesCalled = false;
  let upsertCalled = false;
  const scanner = new NavigationScanService(
    {
      listSystems: () => [system],
      getSystemById: () => system,
      createScanRun: () => ({ id: 102, systemId: system.id, status: "running", startedAt: "" }),
      finishScanRun: () => undefined,
      upsertMenus: () => {
        upsertCalled = true;
        return [];
      },
      addAlias: () => undefined
    } as any,
    {
      open: async () => ({ page: {} as any, close: async () => undefined })
    } as any,
    { loginIfNeeded: async () => undefined } as any,
    {
      enterByText: async () => ({ clicked: true, changed: false, reason: "unchanged_after_click" }),
      getRootCandidates: async () => {
        rootCandidatesCalled = true;
        return [];
      }
    } as any,
    {} as any,
    {
      parseScanInstruction: async () => ({
        systemId: system.id,
        systemName: system.name,
        entryText: "入口",
        targetNavigation: "navigation",
        targetRegion: "top_nav",
        intent: "scan_navigation",
        source: "llm"
      }),
      chooseNavigationRoot: async () => null,
      generateAliases: async () => [],
      rerankMenus: async (_target: string, candidates: MenuCandidate[]) => candidates
    } as any
  );

  const result = await scanner.scanNavigation("scan", { targetRegion: "top_nav" });
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.reason : "", /did not produce a verifiable page change/);
  assert.equal(rootCandidatesCalled, false);
  assert.equal(upsertCalled, false);
});

async function launchBrowser() {
  try {
    return await chromium.launch({ headless: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes("Executable doesn't exist")) {
      throw error;
    }
    return chromium.launch({ headless: true, channel: "chrome" });
  }
}
