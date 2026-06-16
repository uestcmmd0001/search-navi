/**
 * 分层关键词打分。避免只靠"字符包含"导致中文误判（如"订单" vs "单据"）。
 * 分数越高越相关，0 表示无关。层级从高到低：
 *   1. haystack 完整包含 query          (完整匹配)
 *   2. query 完整包含 haystack          (用户说得更细)
 *   3. 最长连续公共子串占比             (连续命中优先)
 *   4. 去重字符重合占比                 (兜底)
 *   5. 单字符级别只在前几层全 0 时生效，权重最低
 */
export function scoreMatch(query: string, haystack: string): number {
  const q = normalize(query);
  const h = normalize(haystack);
  if (!q || !h) return 0;

  if (h.includes(q)) {
    // 完整包含：越接近等长越高，最高 1.0
    return 0.8 + 0.2 * (q.length / h.length);
  }
  if (q.includes(h)) {
    return 0.6 + 0.15 * (h.length / q.length);
  }

  const lcs = longestCommonSubstring(q, h);
  const lcsRatio = lcs / Math.min(q.length, h.length);
  if (lcs >= 2) {
    // 连续子串命中（≥2 字），按占比给 0.2~0.55
    return 0.2 + 0.35 * lcsRatio;
  }

  const overlap = charOverlapRatio(q, h);
  // 单字符重合兜底，权重压到最低 0~0.2
  return 0.2 * overlap;
}

export function normalize(value: string): string {
  return value.toLowerCase().replace(/\s+/g, "").trim();
}

function longestCommonSubstring(a: string, b: string): number {
  if (!a || !b) return 0;
  const dp = new Array(b.length + 1).fill(0);
  let best = 0;
  for (let i = 1; i <= a.length; i += 1) {
    let prev = 0;
    for (let j = 1; j <= b.length; j += 1) {
      const tmp = dp[j];
      if (a[i - 1] === b[j - 1]) {
        dp[j] = prev + 1;
        if (dp[j] > best) best = dp[j];
      } else {
        dp[j] = 0;
      }
      prev = tmp;
    }
  }
  return best;
}

function charOverlapRatio(a: string, b: string): number {
  const chars = Array.from(new Set(a.split("")));
  if (chars.length === 0) return 0;
  const matched = chars.filter((c) => b.includes(c)).length;
  return matched / chars.length;
}
