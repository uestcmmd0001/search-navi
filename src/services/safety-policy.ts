const DEFAULT_DANGEROUS_ACTION_PATTERN = "删除|提交|审批|同意|拒绝|确认|支付|导出全部|发送";

function configuredPattern(): RegExp {
  const pattern = process.env.NAV_SAFETY_DANGEROUS_ACTION_PATTERN ?? DEFAULT_DANGEROUS_ACTION_PATTERN;
  return new RegExp(pattern, "i");
}

export class SafetyPolicy {
  private readonly dangerousActionPattern = configuredPattern();

  isDangerousText(text: string | null | undefined): boolean {
    return Boolean(text && this.dangerousActionPattern.test(text));
  }
}
