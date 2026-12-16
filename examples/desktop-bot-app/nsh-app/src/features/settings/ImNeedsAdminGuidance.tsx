import { Text, View } from "nsh";
import { t } from "../../i18n.ts";

export type ImNeedsAdminVendor = "feishu" | "dingtalk" | "wecom";

/**
 * Unified 3-vendor organization-policy dual guidance (#3223, PR #3272).
 * Shown whenever Feishu, DingTalk, or WeCom authorization is blocked by tenant/org policy (`needs_admin`):
 * 1) Personal use / mobile notifications -> free personal organization (no business license, creator is super-admin).
 * 2) Company docs / workspace -> contact organization admin with the exact vendor admin portal path.
 */
export function ImNeedsAdminGuidance(props: { readonly vendor: ImNeedsAdminVendor; readonly testIDPrefix: string }) {
  return (
    <View
      testID={`${props.testIDPrefix}-needs-admin-guidance`}
      class="ml-14 mt-1 gap-2 rounded-lg border border-border bg-muted p-3"
    >
      <Text class="text-xs font-medium text-foreground">{t("im.needsAdmin.summary")}</Text>
      <View testID={`${props.testIDPrefix}-needs-admin-personal`} class="gap-0.5">
        <Text class="text-xs font-semibold text-foreground">{t("im.needsAdmin.personalTitle")}</Text>
        <Text class="text-xs text-muted-foreground">{t("im.needsAdmin.personalBody")}</Text>
      </View>
      <View testID={`${props.testIDPrefix}-needs-admin-company`} class="gap-0.5">
        <Text class="text-xs font-semibold text-foreground">{t("im.needsAdmin.companyTitle")}</Text>
        <Text class="text-xs text-muted-foreground">{t(`im.needsAdmin.companyHint.${props.vendor}`)}</Text>
      </View>
    </View>
  );
}
