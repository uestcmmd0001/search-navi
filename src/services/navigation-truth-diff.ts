export interface NavigationStructureItem {
  title: string;
  navPath: string;
  parentPath?: string | null;
  level: number;
  selector?: string | null;
}

export interface TitlePathMismatch {
  title: string;
  truthPaths: string[];
  actualPaths: string[];
}

export interface SelectorPathConflict {
  selector: string;
  truthPaths: string[];
  actualPaths: string[];
}

export interface NavigationStructureDiff {
  falsePositivePaths: string[];
  missingPaths: string[];
  titlePathMismatches: TitlePathMismatch[];
  selectorPathConflicts: SelectorPathConflict[];
}

export function compareNavigationStructures(
  truthItems: NavigationStructureItem[],
  actualItems: NavigationStructureItem[]
): NavigationStructureDiff {
  const truthPaths = new Set(truthItems.map((item) => item.navPath));
  const actualPaths = new Set(actualItems.map((item) => item.navPath));

  return {
    falsePositivePaths: [...actualPaths].filter((path) => !truthPaths.has(path)).sort(),
    missingPaths: [...truthPaths].filter((path) => !actualPaths.has(path)).sort(),
    titlePathMismatches: compareGroupedPaths(truthItems, actualItems, (item) => normalizeTitle(item.title)),
    selectorPathConflicts: compareGroupedPaths(
      truthItems.filter((item) => Boolean(item.selector)),
      actualItems.filter((item) => Boolean(item.selector)),
      (item) => item.selector ?? ""
    ).map((item) => ({
      selector: item.title,
      truthPaths: item.truthPaths,
      actualPaths: item.actualPaths
    }))
  };
}

function compareGroupedPaths(
  truthItems: NavigationStructureItem[],
  actualItems: NavigationStructureItem[],
  keyOf: (item: NavigationStructureItem) => string
): TitlePathMismatch[] {
  const truth = groupPaths(truthItems, keyOf);
  const actual = groupPaths(actualItems, keyOf);
  const keys = [...new Set([...truth.keys(), ...actual.keys()])].filter(Boolean).sort();
  const output: TitlePathMismatch[] = [];
  for (const key of keys) {
    const truthPaths = truth.get(key) ?? [];
    const actualPaths = actual.get(key) ?? [];
    if (truthPaths.length === 0 || actualPaths.length === 0) continue;
    if (sameStringSet(truthPaths, actualPaths)) continue;
    output.push({ title: key, truthPaths, actualPaths });
  }
  return output;
}

function groupPaths(items: NavigationStructureItem[], keyOf: (item: NavigationStructureItem) => string): Map<string, string[]> {
  const groups = new Map<string, Set<string>>();
  for (const item of items) {
    const key = keyOf(item);
    if (!key) continue;
    const paths = groups.get(key) ?? new Set<string>();
    paths.add(item.navPath);
    groups.set(key, paths);
  }
  return new Map([...groups].map(([key, paths]) => [key, [...paths].sort()]));
}

function sameStringSet(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((value, index) => value === right[index]);
}

function normalizeTitle(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}
