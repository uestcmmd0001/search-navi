export type LoginType = "none" | "password" | "manual_session";

export interface SystemRecord {
  id: number;
  name: string;
  code: string;
  baseUrl: string;
  loginUrl?: string | null;
  loginType: LoginType;
  usernameEnv?: string | null;
  passwordEnv?: string | null;
  navRootSelector?: string | null;
  allowedOrigins?: string[] | null;
  createdAt: string;
  updatedAt: string;
}

export interface MenuCandidate {
  title: string;
  navPath: string;
  parentPath?: string | null;
  url?: string | null;
  resolvedUrl?: string | null;
  iframeUrl?: string | null;
  route?: string | null;
  selector?: string | null;
  level: number;
  orderIndex?: number;
  confidence: number;
  source: "heuristic" | "llm" | "manual";
  openTarget?: "same_page" | "new_page" | "iframe" | "unknown" | null;
  rawPayload?: string | null;
  /** 命中原因，便于排查"为什么选中这条"。仅 rerank 选中项填充。 */
  reason?: string | null;
}

export interface VerifiedMenuCandidate extends MenuCandidate {
  verified: boolean;
  verificationReason: string;
}

export interface MenuRecord extends MenuCandidate {
  id: number;
  systemId: number;
  parentId?: number | null;
  scanRunId?: number | null;
  effectiveUrl?: string | null;
  lastVerifiedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MenuTreeNode extends MenuRecord {
  children: MenuTreeNode[];
}

export interface NavigationRootCandidate {
  index: number;
  selector: string;
  textSample: string;
  itemCount: number;
  visibleItemCount: number;
  avgTextLength: number;
  shortTextRatio: number;
  numericTextRatio: number;
  duplicateTextRatio: number;
  depthScore: number;
  locationHint: "top" | "side" | "main" | "unknown";
  layoutHint: "horizontal" | "vertical" | "grid" | "tree" | "table" | "unknown";
  roleHint: "nav" | "menu" | "list" | "tree" | "table" | "unknown";
  viewportAreaRatio: number;
  isBodyLike: boolean;
  isScrollable: boolean;
  score?: number;
}

export type NavigationSurfaceType = "top_nav" | "side_nav" | "popup" | "drawer" | "iframe_nav" | "unknown";

export type NavigationSurfaceSource = "initial" | "hover" | "focus" | "click" | "route_change" | "iframe";

export interface RectSnapshot {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface NavigationSurface {
  id: string;
  selector: string;
  type: NavigationSurfaceType;
  source: NavigationSurfaceSource;
  triggerSelector?: string | null;
  triggerTitle?: string | null;
  rect: RectSnapshot;
  visibleItemCount: number;
  textSample: string;
  contentSignature?: string | null;
  confidence: number;
}

export type NavigationRelationType =
  | "dom_descendant"
  | "aria_controlled"
  | "interaction_revealed"
  | "route_context"
  | "geometry_related"
  | "semantic_related";

export interface NavigationRelationEvidence {
  ariaEvidence: number;
  interactionEvidence: number;
  domContainment: number;
  geometryEvidence: number;
  semanticEvidence: number;
}

export interface NavigationRelation {
  parentSelector: string;
  parentTitle: string;
  childSurfaceId: string;
  childSelector?: string | null;
  relationTypes: NavigationRelationType[];
  score: number;
  evidence: NavigationRelationEvidence;
}

export type TargetRegion = "top_nav" | "quick_entry" | "side_nav" | "main_menu" | "all_visible";

export interface ScanInstruction {
  systemId: number | null;
  systemName: string | null;
  entryText?: string | null;
  targetNavigation?: string | null;
  targetRegion?: TargetRegion | null;
  intent: "scan_navigation";
  source: "llm" | "heuristic";
}

export interface ScanRun {
  id: number;
  systemId: number;
  commandText?: string | null;
  targetMenu?: string | null;
  status: "running" | "success" | "failed";
  errorMessage?: string | null;
  startedAt: string;
  finishedAt?: string | null;
}

export interface ParsedCommand {
  systemName: string;
  targetMenu: string;
  intent: "find_menu_url";
}
