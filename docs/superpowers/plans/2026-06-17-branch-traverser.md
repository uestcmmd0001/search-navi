# Branch Traverser Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Extract a generic branch traverser that can recursively walk one navigation branch at a time, preserve ancestor context, and emit stable menu candidates with reusable address evidence.

**Architecture:** Keep `NavigationExtractor` as the orchestration layer, move recursive expansion into a new `MenuBranchTraverser`, and centralize browser-side address extraction so both the traverser and `UrlVerifier` read from the same evidence model. The traverser will return structured branch results first, then a mapper will flatten them back into `MenuCandidate[]` for existing scan and storage flows.

**Tech Stack:** TypeScript, Playwright, `node:test`, existing SQLite store and menu tree builder.

---

### Task 1: Expand the shared browser address extractor

**Files:**
- Modify: `src/services/browser-address-extractor.ts`
- Modify: `src/services/url-verifier.ts`
- Test: `test/unit.test.ts`

- [ ] **Step 1: Write the failing test**

Add coverage that proves the shared extractor can read stable address evidence from multiple attribute forms and does not treat expandable parents as inheriting child addresses:

```ts
test("browser address extractor: reads href/data-route/data-path and ignores expandable child leakage", async () => {
  // href, data-url, to, data-route, data-path, target
});
```

- [ ] **Step 2: Run the focused test and verify it fails**

Run:

```bash
npm test -- --test-name-pattern="browser address extractor"
```

Expected: fail because the extractor does not yet cover the full address set.

- [ ] **Step 3: Implement the minimal extractor upgrade**

Extend the browser source string so it:
- reads `href`, `data-href`, `data-url`, `to`, `data-route`, `data-path`
- keeps `target`
- returns evidence about which node supplied the address
- falls back to inner clickable descendants only when the current node is not itself a meaningful address carrier

Update `UrlVerifier` to keep consuming the same shared source without duplicating address rules.

- [ ] **Step 4: Re-run the focused test**

Run:

```bash
npm test -- --test-name-pattern="browser address extractor"
```

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/services/browser-address-extractor.ts src/services/url-verifier.ts test/unit.test.ts
git commit -m "feat: expand shared navigation address extraction"
```

### Task 2: Add the branch traverser core

**Files:**
- Create: `src/services/menu-branch-traverser.ts`
- Test: `test/unit.test.ts`

- [ ] **Step 1: Write the failing tests**

Add tests for the traverser as a standalone unit:

```ts
test("MenuBranchTraverser: walks one branch from level 1 to level 2", async () => {
  // hover reveals the second level and returns a structured child node
});

test("MenuBranchTraverser: walks level 2 to level 3 in the same branch", async () => {
  // branch recursion keeps the ancestor chain intact
});

test("MenuBranchTraverser: captures newly visible inline third-level items", async () => {
  // existing container becomes visible and should still count as a child layer
});
```

- [ ] **Step 2: Run the focused traverser tests and verify they fail**

Run:

```bash
npm test -- --test-name-pattern="MenuBranchTraverser"
```

Expected: fail because the module does not exist yet.

- [ ] **Step 3: Implement the core traverser**

Create `MenuBranchTraverser` with:
- a DFS branch walk per top-level mother navigation
- ancestor restore before each child descent
- branch-local de-duplication
- budget and max-depth guards
- structured outputs for `BranchTraversalResult`, `BranchNode`, `BranchSurface`, and `BranchAddressEvidence`

Keep identity based on structure and evidence, not viewport position.

- [ ] **Step 4: Re-run the traverser tests**

Run:

```bash
npm test -- --test-name-pattern="MenuBranchTraverser"
```

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/services/menu-branch-traverser.ts test/unit.test.ts
git commit -m "feat: add generic menu branch traverser"
```

### Task 3: Wire `NavigationExtractor` to the traverser

**Files:**
- Modify: `src/services/navigation-extractor.ts`
- Modify: `test/unit.test.ts`

- [ ] **Step 1: Write the failing integration tests**

Add coverage for branch isolation and layout drift:

```ts
test("NavigationExtractor: top navigation shift does not change element identity", async () => {
  // hover shifts the nav bar, but the same branch is still recognized
});

test("NavigationExtractor: sibling mothers do not leak into each other", async () => {
  // mother A only gets its own popup children
});

test("NavigationExtractor: shared popup surface is not reassigned to a later sibling", async () => {
  // first trigger claims the surface, later triggers do not inherit it
});
```

- [ ] **Step 2: Run the focused integration tests and verify they fail**

Run:

```bash
npm test -- --test-name-pattern="NavigationExtractor: top navigation shift|NavigationExtractor: sibling mothers|NavigationExtractor: shared popup surface"
```

Expected: fail until `NavigationExtractor` delegates to the traverser.

- [ ] **Step 3: Refactor `NavigationExtractor` to delegate branch walking**

Keep root selection and safety filtering in `NavigationExtractor`, but replace the recursive expansion code with:
- `MenuBranchTraverser` invocation
- a mapper from structured branch output to `MenuCandidate[]`
- existing dedupe and region filters applied after flattening

Remove the old recursive helper flow from `navigation-extractor.ts` once the new path is live.

- [ ] **Step 4: Re-run the integration tests**

Run:

```bash
npm test -- --test-name-pattern="NavigationExtractor: top navigation shift|NavigationExtractor: sibling mothers|NavigationExtractor: shared popup surface"
```

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/services/navigation-extractor.ts test/unit.test.ts
git commit -m "feat: delegate navigation extraction to branch traverser"
```

### Task 4: Keep verification and storage behavior aligned

**Files:**
- Modify: `src/services/url-verifier.ts`
- Modify: `src/services/system-store.ts` if a field mapping gap appears
- Test: `test/unit.test.ts`

- [ ] **Step 1: Write the failing end-to-end evidence tests**

Add coverage for the remaining edge cases:

```ts
test("UrlVerifier: expandable parent does not inherit child URL", async () => {
  // parent menu with nested child URL must remain unverified
});

test("UrlVerifier: iframe URL and popup URL still resolve through shared address evidence", async () => {
  // shared extractor plus dynamic verification both keep working
});

test("SystemStore: branch-derived candidates still build a stable tree", async () => {
  // parentPath and orderIndex still produce the expected tree
});
```

- [ ] **Step 2: Run the focused tests and verify they fail**

Run:

```bash
npm test -- --test-name-pattern="UrlVerifier: expandable parent does not inherit child URL|UrlVerifier: iframe URL and popup URL still resolve through shared address evidence|SystemStore: branch-derived candidates still build a stable tree"
```

Expected: at least one assertion fails before the final wiring is complete.

- [ ] **Step 3: Align the verifier and store with the traverser output**

Make sure `UrlVerifier` reads the same shared address extractor source as the traverser and continues to populate `url`, `route`, `iframeUrl`, `resolvedUrl`, and `rawPayload` without parent-child leakage.

If the flattened candidate mapping needs a field normalization step, keep it inside the traverser adapter rather than adding database-specific logic.

- [ ] **Step 4: Re-run the focused tests**

Run:

```bash
npm test -- --test-name-pattern="UrlVerifier: expandable parent does not inherit child URL|UrlVerifier: iframe URL and popup URL still resolve through shared address evidence|SystemStore: branch-derived candidates still build a stable tree"
```

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/services/url-verifier.ts src/services/system-store.ts test/unit.test.ts
git commit -m "feat: keep verification and tree storage aligned"
```

### Task 5: Full repository verification

**Files:**
- None expected unless a final small fix is needed

- [ ] **Step 1: Run TypeScript validation**

Run:

```bash
npm run check
```

Expected: PASS.

- [ ] **Step 2: Run the full test suite**

Run:

```bash
npm test
```

Expected: PASS.

- [ ] **Step 3: Fix any final regression**

If either command fails, patch the smallest file that owns the regression and re-run the same command until it passes.

- [ ] **Step 4: Final commit if anything changed**

```bash
git add -A
git commit -m "feat: complete branch traverser refactor"
```
