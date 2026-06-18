import { FastifyInstance } from "fastify";
import { z } from "zod";
import { MenuDiscoveryService } from "../services/menu-discovery-service.js";
import { NavigationScanService } from "../services/navigation-scan-service.js";
import { SystemStore } from "../services/system-store.js";

const store = new SystemStore();
const discovery = new MenuDiscoveryService(store);
const scanner = new NavigationScanService(store);

export async function registerApiRoutes(app: FastifyInstance) {
  app.get("/health", async () => ({ ok: true }));

  app.post("/api/systems", async (request, reply) => {
    const body = z
      .object({
        name: z.string().min(1),
        code: z.string().min(1),
        baseUrl: z.string().url(),
        loginUrl: z.string().url().optional(),
        loginType: z.enum(["none", "password", "manual_session"]).default("none"),
        usernameEnv: z.string().optional(),
        passwordEnv: z.string().optional(),
        navRootSelector: z.string().optional(),
        allowedOrigins: z.array(z.string().url()).optional()
      })
      .parse(request.body);

    const system = store.createSystem(body);
    return reply.code(201).send(system);
  });

  app.get("/api/systems", async () => store.listSystems());

  app.post("/api/menu-discovery/query", async (request, reply) => {
    const body = z
      .object({
        command: z.string().min(1)
      })
      .parse(request.body);

    // 业务可预期结果（success / not_found / low_confidence）统一在 result.status 里返回 200；
    // 真异常（Playwright 崩、DB 坏）由 discover 抛出，落到全局错误处理走 500。
    const result = await discovery.discover(body.command);
    const httpCode = result.status === "not_found" ? 404 : 200;
    return reply.code(httpCode).send(result);
  });

  app.post("/api/navigation-scan/query", async (request, reply) => {
    const body = z
      .object({
        command: z.string().min(1),
        verify: z.boolean().optional(),
        maxVerifyItems: z.number().int().min(0).max(200).optional(),
        maxItems: z.number().int().min(1).max(1000).optional(),
        maxDepth: z.number().int().min(1).max(8).optional(),
        maxExpandTriggers: z.number().int().min(1).max(240).optional(),
        maxBranchExpandTriggers: z.number().int().min(1).max(80).optional(),
        expandMenus: z.boolean().optional(),
        skipEntry: z.boolean().optional(),
        scanMode: z.enum(["navigation", "snapshot"]).optional(),
        targetRegion: z.enum(["top_nav", "quick_entry", "side_nav", "main_menu", "all_visible"]).optional(),
        timeoutMs: z.number().int().min(5000).max(300000).optional(),
        debugRoots: z.boolean().optional()
      })
      .parse(request.body);

    const result = await scanner.scanNavigation(body.command, {
      verify: body.verify,
      maxVerifyItems: body.maxVerifyItems,
      maxItems: body.maxItems,
      maxDepth: body.maxDepth,
      maxExpandTriggers: body.maxExpandTriggers,
      maxBranchExpandTriggers: body.maxBranchExpandTriggers,
      expandMenus: body.expandMenus,
      skipEntry: body.skipEntry,
      scanMode: body.scanMode,
      targetRegion: body.targetRegion,
      timeoutMs: body.timeoutMs,
      debugRoots: body.debugRoots
    });
    const httpCode = result.status === "not_found" ? 404 : result.status === "failed" ? 422 : 200;
    return reply.code(httpCode).send(result);
  });

  app.get("/api/menus", async (request) => {
    const query = z
      .object({
        systemName: z.string().min(1),
        keyword: z.string().optional()
      })
      .parse(request.query);

    return store.searchMenus(query.systemName, query.keyword);
  });

  app.get("/api/menus/tree", async (request) => {
    const query = z
      .object({
        systemName: z.string().min(1)
      })
      .parse(request.query);

    return store.getMenuTree(query.systemName);
  });
}
