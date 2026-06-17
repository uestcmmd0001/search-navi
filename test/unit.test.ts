import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";
import { scoreMatch } from "../src/services/text-match.js";
import { IntentAnalyzer } from "../src/services/intent-analyzer.js";
import { OpenAiLlmAnalyzer, HeuristicLlmAnalyzer } from "../src/services/llm-analyzer.js";
import { buildMenuTree, SystemStore } from "../src/services/system-store.js";
import { NavigationExtractor } from "../src/services/navigation-extractor.js";
import { NavigationScanService } from "../src/services/navigation-scan-service.js";
import { UrlVerifier } from "../src/services/url-verifier.js";
import { db, migrate } from "../src/db/database.js";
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

test("SystemStore: 本次候选无地址时继承旧地址并返回 effectiveUrl", () => {
  migrate();
  const store = new SystemStore();
  const suffix = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const system = store.createSystem({
    name: `地址继承系统_${suffix}`,
    code: `addr_inherit_${suffix}`,
    baseUrl: "https://f.example.com",
    loginType: "none"
  });
  try {
    const first = store.upsertMenu(system.id, {
      title: "子菜单",
      navPath: "父菜单/子菜单",
      parentPath: "父菜单",
      url: "/static",
      resolvedUrl: "https://f.example.com/static",
      route: "/route",
      level: 2,
      confidence: 0.8,
      source: "heuristic"
    });
    assert.equal(first.effectiveUrl, "https://f.example.com/static");

    const second = store.upsertMenu(system.id, {
      title: "子菜单",
      navPath: "父菜单/子菜单",
      parentPath: "父菜单",
      level: 2,
      confidence: 0.7,
      source: "heuristic",
      rawPayload: JSON.stringify({ verification: { verificationReason: "verification_limit_skipped" } })
    });
    assert.equal(second.url, "/static");
    assert.equal(second.resolvedUrl, "https://f.example.com/static");
    assert.equal(second.route, "/route");
    assert.equal(second.effectiveUrl, "https://f.example.com/static");
    assert.match(second.rawPayload ?? "", /inheritedAddress/);
  } finally {
    db.prepare("DELETE FROM systems WHERE id = ?").run(system.id);
  }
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

test("NavigationExtractor: 从菜单容器子孙元素提取地址并区分 url 和 route", async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  try {
    await page.setContent(`
      <nav class="top-nav">
        <ul>
          <li role="menuitem" id="container-url">
            <span>容器地址</span>
            <a href="/inner-url"></a>
          </li>
          <li role="menuitem" id="container-route">
            <span>容器路由</span>
            <span data-route="/inner-route"></span>
          </li>
        </ul>
      </nav>
    `);
    const extractor = new NavigationExtractor();
    const rows = await extractor.extract(page, systems[0], ".top-nav", { expandMenus: false });
    const urlItem = rows.find((row) => row.title === "容器地址");
    const routeItem = rows.find((row) => row.title === "容器路由");
    assert.match(urlItem?.url ?? "", /\/inner-url$/);
    assert.equal(urlItem?.route ?? null, null);
    assert.equal(routeItem?.url ?? null, null);
    assert.equal(routeItem?.route, "/inner-route");
  } finally {
    await browser.close();
  }
});

test("NavigationExtractor: 可展开父容器不会继承子菜单地址", async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  try {
    await page.setContent(`
      <nav class="top-nav">
        <ul>
          <li role="menuitem" aria-haspopup="true" id="parent">
            <span>父菜单</span>
            <ul role="menu">
              <li><a href="/child-url">子菜单</a></li>
            </ul>
          </li>
        </ul>
      </nav>
    `);
    const extractor = new NavigationExtractor();
    const rows = await extractor.extract(page, systems[0], ".top-nav", { expandMenus: false });
    const parent = rows.find((row) => row.title === "父菜单");
    const child = rows.find((row) => row.title === "子菜单");
    assert.equal(parent?.url ?? null, null);
    assert.equal(parent?.route ?? null, null);
    assert.match(child?.url ?? "", /\/child-url$/);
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

test("NavigationExtractor: 递归展开二级菜单并采集三级叶子", async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  try {
    await page.setContent(`
      <style>
        .level2, .level3 { display: none; position: absolute; top: 40px; left: 0; }
        .root:hover > .level2 { display: block; }
        .branch:hover > .level3 { display: block; left: 140px; top: 0; }
      </style>
      <nav class="top-nav">
        <ul role="menu">
          <li class="root" role="menuitem">
            <span>一级菜单</span>
            <ul class="level2" role="menu">
              <li class="branch" role="menuitem">
                <span>二级分组</span>
                <ul class="level3" role="menu">
                  <li><a href="/third-a">三级菜单A</a></li>
                  <li><a href="/third-b">三级菜单B</a></li>
                </ul>
              </li>
            </ul>
          </li>
        </ul>
      </nav>
    `);
    const extractor = new NavigationExtractor();
    const rows = await extractor.extract(page, systems[0], ".top-nav", { expandMenus: true });
    const third = rows.find((row) => row.title === "三级菜单A");
    assert.equal(third?.navPath, "一级菜单/二级分组/三级菜单A");
    assert.equal(third?.parentPath, "一级菜单/二级分组");
    assert.match(third?.url ?? "", /\/third-a$/);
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

test("UrlVerifier: 无效 href 不会被解析成首页假地址", async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  try {
    await page.route("https://f.example.com/**", async (route) => {
      await route.fulfill({ status: 200, body: "<html><body></body></html>", contentType: "text/html" });
    });
    await page.goto("https://f.example.com/");
    await page.setContent(`<a id="folder" href="#" aria-haspopup="true">目录</a>`);
    const verifier = new UrlVerifier();
    const result = await verifier.verify(page, systems[0], {
      title: "目录",
      navPath: "目录",
      selector: "#folder",
      level: 1,
      confidence: 0.7,
      source: "heuristic"
    });
    assert.equal(result.verified, false);
    assert.equal(result.resolvedUrl ?? null, null);
    const payload = JSON.parse(result.rawPayload ?? "{}");
    assert.equal(payload.addressEvidence?.nodeKind, "expandable");
    assert.equal(payload.addressEvidence?.actionKind, "expand_only");
  } finally {
    await browser.close();
  }
});

test("UrlVerifier: 母导航点击跳到默认子菜单时记录 default_child", async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  try {
    await page.route("https://f.example.com/**", async (route) => {
      await route.fulfill({ status: 200, body: "<html><body></body></html>", contentType: "text/html" });
    });
    await page.goto("https://f.example.com/");
    await page.setContent(`<button id="parent" onclick="location.hash='/child'">母菜单</button>`);
    const verifier = new UrlVerifier();
    const result = await verifier.verify(
      page,
      systems[0],
      {
        title: "母菜单",
        navPath: "母菜单",
        selector: "#parent",
        level: 1,
        confidence: 0.7,
        source: "heuristic"
      },
      {
        allCandidates: [
          {
            title: "子菜单",
            navPath: "母菜单/子菜单",
            parentPath: "母菜单",
            selector: "#child",
            level: 2,
            confidence: 0.7,
            source: "heuristic"
          }
        ]
      }
    );
    assert.equal(result.verified, true);
    assert.match(result.resolvedUrl ?? "", /#\/child$/);
    const payload = JSON.parse(result.rawPayload ?? "{}");
    assert.equal(payload.addressEvidence?.actionKind, "default_child");
    assert.equal(payload.addressEvidence?.defaultChildPath, "母菜单/子菜单");
  } finally {
    await browser.close();
  }
});

test("UrlVerifier: 读取 data-href 和 target 作为静态地址证据", async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  try {
    await page.route("https://f.example.com/**", async (route) => {
      await route.fulfill({ status: 200, body: "<html><body></body></html>", contentType: "text/html" });
    });
    await page.goto("https://f.example.com/");
    await page.setContent(`<button id="open" data-href="/target/page" target="_blank">打开</button>`);
    const verifier = new UrlVerifier();
    const result = await verifier.verify(page, systems[0], {
      title: "打开",
      navPath: "打开",
      selector: "#open",
      level: 1,
      confidence: 0.7,
      source: "heuristic"
    });
    assert.equal(result.verified, true);
    assert.equal(result.openTarget, "new_page");
    assert.match(result.resolvedUrl ?? "", /\/target\/page$/);
  } finally {
    await browser.close();
  }
});

test("UrlVerifier: 允许配置外部 origin 并捕获点击导航意图", async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  try {
    await page.route("https://f.example.com/**", async (route) => {
      await route.fulfill({ status: 200, body: "<html><body></body></html>", contentType: "text/html" });
    });
    await page.route("http://external.example.test/**", async (route) => {
      await route.fulfill({ status: 200, body: "<html><body>external</body></html>", contentType: "text/html" });
    });
    await page.goto("https://f.example.com/");
    await page.setContent(`<button id="external" onclick="location.href='http://external.example.test/app'">外部系统</button>`);
    const verifier = new UrlVerifier();
    const result = await verifier.verify(page, { ...systems[0], allowedOrigins: ["http://external.example.test"] }, {
      title: "外部系统",
      navPath: "外部系统",
      selector: "#external",
      level: 1,
      confidence: 0.7,
      source: "heuristic"
    });
    assert.equal(result.verified, true);
    assert.equal(result.resolvedUrl, "http://external.example.test/app");
    assert.match(result.verificationReason, /navigation_intent|url_changed_after_click/);
  } finally {
    await browser.close();
  }
});

test("UrlVerifier: 验证 hover 子菜单前恢复父导航交互上下文", async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  try {
    await page.route("https://f.example.com/**", async (route) => {
      await route.fulfill({ status: 200, body: "<html><body></body></html>", contentType: "text/html" });
    });
    await page.goto("https://f.example.com/");
    await page.setContent(`
      <style>
        #child { display: none; }
        #parent:hover + #child { display: inline-block; }
      </style>
      <button id="parent">父菜单</button>
      <a id="child" href="/child-page">子菜单</a>
    `);
    await page.mouse.move(600, 400);
    const verifier = new UrlVerifier();
    const result = await verifier.verify(page, systems[0], {
      title: "子菜单",
      navPath: "父菜单/子菜单",
      parentPath: "父菜单",
      selector: "#child",
      level: 2,
      confidence: 0.7,
      source: "heuristic",
      rawPayload: JSON.stringify({
        discovery: {
          action: "hover",
          parentTitle: "父菜单",
          triggerSelector: "#parent"
        }
      })
    });
    assert.equal(result.verified, true);
    assert.match(result.resolvedUrl ?? "", /\/child-page$/);
  } finally {
    await browser.close();
  }
});

test("UrlVerifier: 节点自身不可点时向内找可点子元素并解析地址", async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  try {
    await page.route("https://f.example.com/**", async (route) => {
      await route.fulfill({ status: 200, body: "<html><body></body></html>", contentType: "text/html" });
    });
    await page.goto("https://f.example.com/");
    // 母导航 hover 弹出子菜单；子菜单显示节点是 li[role=menuitem]，自身无地址、不可点，
    // 真实可点目标是其内部的 <a href>（很多组件库就是这种结构）。
    await page.setContent(`
      <style>
        #popup { display: none; }
        #trigger:hover + #popup { display: block; }
      </style>
      <button id="trigger">父菜单</button>
      <ul id="popup">
        <li role="menuitem" id="leaf"><a href="/inner-page">通讯录</a></li>
      </ul>
    `);
    await page.mouse.move(600, 400);
    const verifier = new UrlVerifier();
    const result = await verifier.verify(page, systems[0], {
      title: "通讯录",
      navPath: "父菜单/通讯录",
      parentPath: "父菜单",
      selector: "#leaf",
      level: 2,
      confidence: 0.6,
      source: "heuristic",
      rawPayload: JSON.stringify({
        discovery: { action: "hover", parentTitle: "父菜单", triggerSelector: "#trigger" }
      })
    });
    assert.equal(result.verified, true);
    assert.match(result.resolvedUrl ?? "", /\/inner-page$/);
  } finally {
    await browser.close();
  }
});

test("UrlVerifier: 静态读取容器子孙地址并写入 resolvedUrl", async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  try {
    await page.route("https://f.example.com/**", async (route) => {
      await route.fulfill({ status: 200, body: "<html><body></body></html>", contentType: "text/html" });
    });
    await page.goto("https://f.example.com/");
    await page.setContent(`<li role="menuitem" id="leaf"><span>通讯录</span><a href="/inner-page"></a></li>`);
    const verifier = new UrlVerifier();
    const result = await verifier.verify(page, systems[0], {
      title: "通讯录",
      navPath: "通讯录",
      selector: "#leaf",
      level: 1,
      confidence: 0.6,
      source: "heuristic"
    });
    assert.equal(result.verified, true);
    assert.match(result.url ?? "", /\/inner-page$/);
    assert.match(result.resolvedUrl ?? "", /\/inner-page$/);
    assert.equal(result.verificationReason, "candidate_url_present");
  } finally {
    await browser.close();
  }
});

test("UrlVerifier: 可展开父容器不会把子菜单地址当作自身地址", async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  try {
    await page.route("https://f.example.com/**", async (route) => {
      await route.fulfill({ status: 200, body: "<html><body></body></html>", contentType: "text/html" });
    });
    await page.goto("https://f.example.com/");
    await page.setContent(`
      <li role="menuitem" aria-haspopup="true" id="parent">
        <span>父菜单</span>
        <ul role="menu">
          <li><a href="/child-url">子菜单</a></li>
        </ul>
      </li>
    `);
    const verifier = new UrlVerifier();
    const result = await verifier.verify(page, systems[0], {
      title: "父菜单",
      navPath: "父菜单",
      selector: "#parent",
      level: 1,
      confidence: 0.6,
      source: "heuristic"
    });
    assert.equal(result.url ?? null, null);
    assert.equal(result.resolvedUrl ?? null, null);
    assert.equal(result.verified, false);
  } finally {
    await browser.close();
  }
});

test("UrlVerifier: selector 失效时记录 click_failed:selector_stale", async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  try {
    await page.route("https://f.example.com/**", async (route) => {
      await route.fulfill({ status: 200, body: "<html><body></body></html>", contentType: "text/html" });
    });
    await page.goto("https://f.example.com/");
    await page.setContent(`<button id="trigger">父菜单</button>`);
    const verifier = new UrlVerifier();
    const result = await verifier.verify(page, systems[0], {
      title: "已消失的子菜单",
      navPath: "父菜单/已消失的子菜单",
      parentPath: "父菜单",
      selector: "#not-there",
      level: 2,
      confidence: 0.6,
      source: "heuristic",
      rawPayload: JSON.stringify({
        discovery: { action: "hover", parentTitle: "父菜单", triggerSelector: "#trigger" }
      })
    });
    assert.equal(result.verified, false);
    assert.equal(result.verificationReason, "click_failed:selector_stale");
    const payload = JSON.parse(result.rawPayload ?? "{}");
    assert.equal(payload.addressEvidence?.clickDiagnosis, "selector_stale");
  } finally {
    await browser.close();
  }
});

test("UrlVerifier: selector 失效时按标题在恢复的弹层中重定位", async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  try {
    await page.route("https://f.example.com/**", async (route) => {
      await route.fulfill({ status: 200, body: "<html><body></body></html>", contentType: "text/html" });
    });
    await page.goto("https://f.example.com/");
    await page.setContent(`
      <button id="trigger" onmouseenter="window.showMenu()">父菜单</button>
      <script>
        window.showMenu = function () {
          let menu = document.querySelector('#popup');
          if (!menu) {
            menu = document.createElement('ul');
            menu.id = 'popup';
            menu.setAttribute('role', 'menu');
            menu.innerHTML = '<li role="menuitem" id="new-leaf" onclick="location.hash=\\'/portal-5829\\'">京诚门户</li>';
            document.body.appendChild(menu);
          }
        };
      </script>
    `);
    const verifier = new UrlVerifier();
    const result = await verifier.verify(page, systems[0], {
      title: "京诚门户",
      navPath: "我的门户/京诚门户",
      parentPath: "我的门户",
      selector: "#stale-leaf",
      level: 2,
      confidence: 0.6,
      source: "heuristic",
      rawPayload: JSON.stringify({
        discovery: { action: "hover", parentTitle: "父菜单", triggerSelector: "#trigger" }
      })
    });
    assert.equal(result.verified, true);
    assert.match(result.resolvedUrl ?? "", /#\/portal-5829$/);
  } finally {
    await browser.close();
  }
});

test("NavigationScanService: 超时 run 不会被后续成功覆盖", async () => {
  const system = systems[0];
  const state = { status: "running" as "running" | "failed" | "success" };
  const scanner = new NavigationScanService(
    {
      listSystems: () => [system],
      getSystemById: () => system,
      createScanRun: () => ({ id: 104, systemId: system.id, status: "running", startedAt: "" }),
      getScanRun: () => ({ id: 104, systemId: system.id, status: state.status, startedAt: "" }),
      finishScanRun: (_id: number, status: "success" | "failed") => {
        state.status = status;
      },
      upsertMenus: () => {
        throw new Error("should not upsert after timeout");
      },
      addAlias: () => undefined
    } as any,
    {
      open: async () => ({ page: {} as any, close: async () => undefined })
    } as any,
    { loginIfNeeded: async () => undefined } as any,
    {
      getRootCandidates: async () => [],
      extract: async () => [],
      chooseRegionRoot: () => null,
      chooseHeuristicRoot: () => null,
      enterByText: async () => ({ clicked: true, changed: true, reason: "ok" })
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
      rerankMenus: async (_target: string, items: MenuCandidate[]) => items
    } as any
  );

  const result = await scanner.scanNavigation("scan", { targetRegion: "top_nav", timeoutMs: 1000 });
  assert.equal(result.status, "failed");
  assert.equal(state.status, "failed");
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

test("NavigationScanService: 地址验证优先验证叶子子菜单并保留地址证据", async () => {
  const system = systems[0];
  const candidates: MenuCandidate[] = [
    {
      title: "父菜单",
      navPath: "父菜单",
      selector: "#parent",
      level: 1,
      orderIndex: 0,
      confidence: 0.7,
      source: "heuristic"
    },
    {
      title: "子菜单",
      navPath: "父菜单/子菜单",
      parentPath: "父菜单",
      selector: "#child",
      level: 2,
      orderIndex: 1,
      confidence: 0.7,
      source: "heuristic"
    }
  ];
  const verifiedTitles: string[] = [];
  let savedCandidates: MenuCandidate[] = [];
  const scanner = new NavigationScanService(
    {
      listSystems: () => [system],
      getSystemById: () => system,
      createScanRun: () => ({ id: 103, systemId: system.id, status: "running", startedAt: "" }),
      getScanRun: () => ({ id: 103, systemId: system.id, status: "running", startedAt: "" }),
      finishScanRun: () => undefined,
      upsertMenus: (_systemId: number, items: MenuCandidate[]) => {
        savedCandidates = items;
        return items.map((item, index) =>
          menuRecord({
            ...item,
            id: index + 1,
            title: item.title,
            navPath: item.navPath,
            level: item.level
          })
        );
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
          selector: ".top-nav",
          textSample: "父菜单 子菜单",
          itemCount: 2,
          visibleItemCount: 2,
          locationHint: "top",
          layoutHint: "horizontal",
          roleHint: "nav"
        })
      ],
      chooseRegionRoot: () => ({ selector: ".top-nav" }),
      chooseHeuristicRoot: () => ({ selector: ".top-nav" }),
      extract: async () => candidates
    } as any,
    {
      verify: async (_page: unknown, _system: unknown, candidate: MenuCandidate) => {
        verifiedTitles.push(candidate.title);
        return {
          ...candidate,
          resolvedUrl: "https://f.example.com/child",
          rawPayload: JSON.stringify({
            addressEvidence: {
              nodeKind: "leaf",
              actionKind: "leaf_page",
              source: "test"
            }
          }),
          verified: true,
          verificationReason: "url_changed_after_click"
        };
      }
    } as any,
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
      rerankMenus: async (_target: string, items: MenuCandidate[]) => items
    } as any
  );

  const result = await scanner.scanNavigation("scan", { targetRegion: "top_nav", maxVerifyItems: 1 });
  assert.equal(result.status, "success");
  assert.deepEqual(verifiedTitles, ["子菜单"]);

  const parent = savedCandidates.find((item) => item.title === "父菜单");
  const child = savedCandidates.find((item) => item.title === "子菜单");
  assert.match(parent?.rawPayload ?? "", /verification_limit_skipped/);
  const childPayload = JSON.parse(child?.rawPayload ?? "{}");
  assert.equal(childPayload.addressEvidence?.actionKind, "leaf_page");
  assert.equal(childPayload.verification?.verificationPriority, "leaf_child");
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
