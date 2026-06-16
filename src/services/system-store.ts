import { db } from "../db/database.js";
import { LoginType, MenuCandidate, MenuRecord, MenuTreeNode, ScanRun, SystemRecord } from "../types/domain.js";
import { scoreMatch } from "./text-match.js";

function mapSystem(row: any): SystemRecord {
  return {
    id: row.id,
    name: row.name,
    code: row.code,
    baseUrl: row.base_url,
    loginUrl: row.login_url,
    loginType: row.login_type as LoginType,
    usernameEnv: row.username_env,
    passwordEnv: row.password_env,
    navRootSelector: row.nav_root_selector,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapMenu(row: any): MenuRecord {
  return {
    id: row.id,
    systemId: row.system_id,
    parentId: row.parent_id,
    scanRunId: row.scan_run_id,
    title: row.title,
    navPath: row.nav_path,
    parentPath: row.parent_path,
    url: row.url,
    resolvedUrl: row.resolved_url,
    iframeUrl: row.iframe_url,
    route: row.route,
    selector: row.selector,
    level: row.level,
    orderIndex: row.order_index,
    confidence: row.confidence,
    source: row.source,
    openTarget: row.open_target,
    rawPayload: row.raw_payload,
    lastVerifiedAt: row.last_verified_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export class SystemStore {
  createSystem(input: {
    name: string;
    code: string;
    baseUrl: string;
    loginUrl?: string;
    loginType?: LoginType;
    usernameEnv?: string;
    passwordEnv?: string;
    navRootSelector?: string;
  }): SystemRecord {
    const statement = db.prepare(`
      INSERT INTO systems (name, code, base_url, login_url, login_type, username_env, password_env, nav_root_selector)
      VALUES (@name, @code, @baseUrl, @loginUrl, @loginType, @usernameEnv, @passwordEnv, @navRootSelector)
    `);
    const result = statement.run({
      ...input,
      loginUrl: input.loginUrl ?? null,
      loginType: input.loginType ?? "none",
      usernameEnv: input.usernameEnv ?? null,
      passwordEnv: input.passwordEnv ?? null,
      navRootSelector: input.navRootSelector ?? null
    });
    return this.getSystemById(Number(result.lastInsertRowid))!;
  }

  listSystems(): SystemRecord[] {
    return db.prepare("SELECT * FROM systems ORDER BY id DESC").all().map(mapSystem);
  }

  getSystemById(id: number): SystemRecord | undefined {
    const row = db.prepare("SELECT * FROM systems WHERE id = ?").get(id);
    return row ? mapSystem(row) : undefined;
  }

  findSystemByName(name: string): SystemRecord | undefined {
    const row = db.prepare("SELECT * FROM systems WHERE name = ? OR code = ?").get(name, name);
    return row ? mapSystem(row) : undefined;
  }

  createScanRun(systemId: number, commandText?: string, targetMenu?: string): ScanRun {
    const result = db
      .prepare(
        "INSERT INTO scan_runs (system_id, command_text, target_menu, status) VALUES (?, ?, ?, 'running')"
      )
      .run(systemId, commandText ?? null, targetMenu ?? null);
    return this.getScanRun(Number(result.lastInsertRowid))!;
  }

  finishScanRun(id: number, status: "success" | "failed", errorMessage?: string) {
    db.prepare(
      "UPDATE scan_runs SET status = ?, error_message = ?, finished_at = CURRENT_TIMESTAMP WHERE id = ?"
    ).run(status, errorMessage ?? null, id);
  }

  getScanRun(id: number): ScanRun | undefined {
    const row = db.prepare("SELECT * FROM scan_runs WHERE id = ?").get(id) as any;
    if (!row) return undefined;
    return {
      id: row.id,
      systemId: row.system_id,
      commandText: row.command_text,
      targetMenu: row.target_menu,
      status: row.status,
      errorMessage: row.error_message,
      startedAt: row.started_at,
      finishedAt: row.finished_at
    };
  }

  upsertMenu(systemId: number, candidate: MenuCandidate, scanRunId?: number | null): MenuRecord {
    db.prepare(`
      INSERT INTO menu_records (
        system_id, title, nav_path, parent_path, url, resolved_url, iframe_url, route, selector,
        level, order_index, confidence, source, open_target, scan_run_id, raw_payload, last_verified_at
      )
      VALUES (
        @systemId, @title, @navPath, @parentPath, @url, @resolvedUrl, @iframeUrl, @route, @selector,
        @level, @orderIndex, @confidence, @source, @openTarget, @scanRunId, @rawPayload, CURRENT_TIMESTAMP
      )
      ON CONFLICT(system_id, nav_path) DO UPDATE SET
        title = excluded.title,
        parent_path = excluded.parent_path,
        url = excluded.url,
        resolved_url = excluded.resolved_url,
        iframe_url = excluded.iframe_url,
        route = excluded.route,
        selector = excluded.selector,
        level = excluded.level,
        order_index = excluded.order_index,
        confidence = excluded.confidence,
        source = excluded.source,
        open_target = excluded.open_target,
        scan_run_id = excluded.scan_run_id,
        raw_payload = excluded.raw_payload,
        last_verified_at = CURRENT_TIMESTAMP,
        updated_at = CURRENT_TIMESTAMP
    `).run({
      systemId,
      title: candidate.title,
      navPath: candidate.navPath,
      parentPath: candidate.parentPath ?? null,
      url: candidate.url ?? null,
      resolvedUrl: candidate.resolvedUrl ?? null,
      iframeUrl: candidate.iframeUrl ?? null,
      route: candidate.route ?? null,
      selector: candidate.selector ?? null,
      level: candidate.level,
      orderIndex: candidate.orderIndex ?? 0,
      confidence: candidate.confidence,
      source: candidate.source,
      openTarget: candidate.openTarget ?? null,
      scanRunId: scanRunId ?? null,
      rawPayload: candidate.rawPayload ?? null
    });

    const row = db
      .prepare("SELECT * FROM menu_records WHERE system_id = ? AND nav_path = ?")
      .get(systemId, candidate.navPath);
    return mapMenu(row);
  }

  upsertMenus(systemId: number, candidates: MenuCandidate[], scanRunId?: number | null): MenuRecord[] {
    const saved = db.transaction((items: MenuCandidate[]) => {
      const records = items.map((candidate) => this.upsertMenu(systemId, candidate, scanRunId));
      if (scanRunId != null) {
        db.prepare("DELETE FROM menu_records WHERE system_id = ? AND (scan_run_id IS NULL OR scan_run_id != ?)").run(systemId, scanRunId);
      }
      this.refreshParentIds(systemId);
      return records.map((record) => this.findMenuByNavPath(systemId, record.navPath) ?? record);
    });
    return saved(candidates);
  }

  searchMenus(systemName: string, keyword?: string): MenuRecord[] {
    const system = this.findSystemByName(systemName);
    if (!system) return [];
    const term = `%${keyword ?? ""}%`;
    return db
      .prepare(
        `SELECT DISTINCT m.* FROM menu_records m
         LEFT JOIN menu_aliases a ON a.menu_record_id = m.id
         WHERE m.system_id = ?
           AND (? = '%%' OR m.title LIKE ? OR m.nav_path LIKE ? OR m.url LIKE ? OR m.resolved_url LIKE ? OR m.iframe_url LIKE ? OR a.alias LIKE ?)
         ORDER BY m.confidence DESC, m.updated_at DESC, m.order_index ASC
         LIMIT 50`
      )
      .all(system.id, term, term, term, term, term, term, term)
      .map(mapMenu);
  }

  /** 缓存第 1 级：别名精确命中。返回对应菜单。 */
  findMenuByAliasExact(systemId: number, phrase: string): MenuRecord | undefined {
    const row = db
      .prepare(
        `SELECT m.* FROM menu_aliases a
         JOIN menu_records m ON m.id = a.menu_record_id
         WHERE m.system_id = ? AND a.alias = ?
         ORDER BY a.confidence DESC, m.confidence DESC
         LIMIT 1`
      )
      .get(systemId, phrase.trim());
    return row ? mapMenu(row) : undefined;
  }

  /** 缓存第 2 级：菜单标题/路径精确或包含命中。 */
  findMenuByTitleContains(systemId: number, phrase: string): MenuRecord | undefined {
    const trimmed = phrase.trim();
    const exact = db
      .prepare("SELECT * FROM menu_records WHERE system_id = ? AND title = ? ORDER BY confidence DESC LIMIT 1")
      .get(systemId, trimmed);
    if (exact) return mapMenu(exact);

    const like = `%${trimmed}%`;
    const contains = db
      .prepare(
        `SELECT * FROM menu_records
         WHERE system_id = ? AND (title LIKE ? OR nav_path LIKE ?)
         ORDER BY confidence DESC, updated_at DESC
         LIMIT 1`
      )
      .get(systemId, like, like);
    return contains ? mapMenu(contains) : undefined;
  }

  /** 缓存第 3 级：别名模糊命中（分层打分，取最高且超过阈值者）。 */
  findMenuByAliasFuzzy(systemId: number, phrase: string, threshold = 0.6): MenuRecord | undefined {
    const rows = db
      .prepare(
        `SELECT m.*, a.alias AS matched_alias FROM menu_aliases a
         JOIN menu_records m ON m.id = a.menu_record_id
         WHERE m.system_id = ?`
      )
      .all(systemId) as any[];

    let best: { row: any; score: number } | undefined;
    for (const row of rows) {
      const score = scoreMatch(phrase, row.matched_alias);
      if (score >= threshold && (!best || score > best.score)) {
        best = { row, score };
      }
    }
    return best ? mapMenu(best.row) : undefined;
  }

  /** 写入/更新别名。学到的"用户原话→菜单"映射沉淀到此，下次走缓存。 */
  addAlias(menuRecordId: number, alias: string, source = "llm", confidence = 0.85) {
    const trimmed = alias.trim();
    if (!trimmed) return;
    db.prepare(
      `INSERT INTO menu_aliases (menu_record_id, alias, source, confidence)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(menu_record_id, alias) DO UPDATE SET
         source = excluded.source,
         confidence = MAX(menu_aliases.confidence, excluded.confidence)`
    ).run(menuRecordId, trimmed, source, confidence);
  }

  /** 取系统全部菜单，供分层召回打分用。 */
  listMenusForSystem(systemId: number): MenuRecord[] {
    const latestScanRunId = this.getLatestSuccessfulScanRunId(systemId);
    if (latestScanRunId != null) {
      return db
        .prepare("SELECT * FROM menu_records WHERE system_id = ? AND scan_run_id = ? ORDER BY level ASC, order_index ASC, id ASC")
        .all(systemId, latestScanRunId)
        .map(mapMenu);
    }
    return db
      .prepare("SELECT * FROM menu_records WHERE system_id = ? ORDER BY level ASC, order_index ASC, id ASC")
      .all(systemId)
      .map(mapMenu);
  }

  getLatestSuccessfulScanRunId(systemId: number): number | null {
    const row = db
      .prepare("SELECT id FROM scan_runs WHERE system_id = ? AND status = 'success' ORDER BY id DESC LIMIT 1")
      .get(systemId) as { id: number } | undefined;
    return row?.id ?? null;
  }

  findMenuByNavPath(systemId: number, navPath: string): MenuRecord | undefined {
    const row = db.prepare("SELECT * FROM menu_records WHERE system_id = ? AND nav_path = ?").get(systemId, navPath);
    return row ? mapMenu(row) : undefined;
  }

  getMenuTree(systemName: string): MenuTreeNode[] {
    const system = this.findSystemByName(systemName);
    if (!system) return [];
    return buildMenuTree(this.listMenusForSystem(system.id));
  }

  refreshParentIds(systemId: number) {
    const rows = this.listMenusForSystem(systemId);
    const idByPath = new Map(rows.map((row) => [row.navPath, row.id]));
    const update = db.prepare("UPDATE menu_records SET parent_id = ? WHERE id = ?");
    for (const row of rows) {
      const parentId = row.parentPath ? idByPath.get(row.parentPath) ?? null : null;
      update.run(parentId, row.id);
    }
  }

  logResolve(query: string, systemName?: string, targetMenu?: string, matchedMenuId?: number, confidence?: number) {
    db.prepare(
      "INSERT INTO resolve_logs (query, system_name, target_menu, matched_menu_id, confidence) VALUES (?, ?, ?, ?, ?)"
    ).run(query, systemName ?? null, targetMenu ?? null, matchedMenuId ?? null, confidence ?? null);
  }
}

export function buildMenuTree(records: MenuRecord[]): MenuTreeNode[] {
  const nodes = new Map<string, MenuTreeNode>();
  for (const record of records) {
    nodes.set(record.navPath, { ...record, children: [] });
  }

  const roots: MenuTreeNode[] = [];
  for (const record of records) {
    const node = nodes.get(record.navPath);
    if (!node) continue;
    const parent = record.parentPath ? nodes.get(record.parentPath) : undefined;
    if (parent && parent !== node) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }

  const sortNodes = (items: MenuTreeNode[]) => {
    items.sort((a, b) => (a.orderIndex ?? 0) - (b.orderIndex ?? 0) || a.id - b.id);
    for (const item of items) sortNodes(item.children);
  };
  sortNodes(roots);
  return roots;
}
