import { Image, Text, View, type ImageAsset } from "nsh";
import dingtalkMark from "../../../assets/connectors/dingtalk.svg";
import driveMark from "../../../assets/connectors/google-drive.svg";
import feishuMark from "../../../assets/connectors/feishu.svg";
import microsoftMark from "../../../assets/connectors/microsoft.svg";
import notionMark from "../../../assets/connectors/notion.svg";
import onedriveMark from "../../../assets/connectors/onedrive.svg";
import outlookMark from "../../../assets/connectors/outlook.svg";
import wechatMark from "../../../assets/connectors/wechat.svg";
import wecomMark from "../../../assets/connectors/wecom.svg";
import type { BotConnectorView } from "../../../../src/bridge/domains/bot.ts";
import { cn } from "../../ui/index.ts";

/** What a mark stands for: one Bot connector, the Microsoft 365 sign-in that holds OneDrive and Outlook, or WeCom/WeChat push. */
export type ConnectorMarkId = BotConnectorView["id"] | "microsoft" | "wechat" | "wecom";

type ImageMark = { readonly src: ImageAsset; readonly sm: string; readonly default: string };

const square = (src: ImageAsset): ImageMark => ({ src, sm: "size-4", default: "size-5" });

const IMAGE_MARKS: Readonly<Record<Exclude<ConnectorMarkId, "cloudflare">, ImageMark>> = {
  google_drive: { src: driveMark, sm: "w-4 h-[14px]", default: "w-5 h-[18px]" },
  onedrive: { src: onedriveMark, sm: "w-4 h-2.5", default: "w-5 h-[13px]" },
  microsoft: square(microsoftMark),
  outlook: square(outlookMark),
  notion: square(notionMark),
  feishu: square(feishuMark),
  dingtalk: square(dingtalkMark),
  wecom: square(wecomMark),
  wechat: square(wechatMark),
};

/**
 * A connector's mark in a square tile: the one picture of it in Settings › Connections and in a Bot's Tools. `xs` is the
 * bare mark at icon size, for a menu row.
 */
export function ConnectorMark(props: { connector: ConnectorMarkId; size?: "xs" | "sm" | "default" }) {
  const size = () => props.size ?? "sm";
  const image = () => (props.connector === "cloudflare" ? null : IMAGE_MARKS[props.connector]);
  return (
    <View accessibilityElementsHidden class={cn("items-center justify-center",
      size() === "xs" ? "size-4" : cn("rounded-lg", size() === "sm" ? "size-8" : "size-10",
        props.connector === "cloudflare" ? "bg-primary" : "border border-border bg-card"))}>
      <If
        when={image()}
        else={<Text class={cn("font-semibold text-primary-foreground", size() === "default" ? "text-sm" : "text-xs")}>CF</Text>}
      >
        {(mark) => <Image src={mark().src} accessibilityElementsHidden class={size() === "default" ? mark().default : mark().sm} />}
      </If>
    </View>
  );
}
