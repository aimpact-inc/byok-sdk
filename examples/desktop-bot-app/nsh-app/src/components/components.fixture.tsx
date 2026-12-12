import { mount, Text, token, View } from "nsh";
import { Bubble, HostStatus, LinkText, MarkdownView } from "./index.ts";
import { appLocale } from "../i18n.ts";
import { Progress, uiFont } from "../ui/index.ts";

/** The app components the components test measures, on the app's canvas. */
mount(() => (
  <View testID="components-root" class={`flex-1 gap-3 bg-background p-4 ${uiFont(appLocale())}`}>
    <View class="flex-row flex-wrap gap-2">
      <HostStatus testID="host-starting" state={{ state: "starting", pid: 1 }} />
      <HostStatus testID="host-running" state={{ state: "running", pid: 1, activeWork: 2 }} />
      <HostStatus testID="host-idle" state={{ state: "running", pid: 1, activeWork: 0 }} />
      <HostStatus testID="host-restarting" state={{ state: "restarting", inMs: 1200, reason: "retry" }} />
      <HostStatus testID="host-stopped" state={{ state: "stopped", pid: 1, reason: "clean", storeRefused: false }} />
      <HostStatus testID="host-failed" state={{ state: "failed", reason: "exit 1" }} />
      <HostStatus testID="host-offline" state={null} />
    </View>
    <View class="items-end">
      <Bubble testID="user-bubble">User message</Bubble>
    </View>
    <View class="items-start">
      <Bubble testID="bot-bubble" tone="bot">Bot message</Bubble>
    </View>
    <Text testID="tokens">
      {JSON.stringify({ bubbleUser: token("bubble-user"), bubbleUserForeground: token("bubble-user-foreground"), muted: token("muted"), link: token("link") })}
    </Text>
    <LinkText testID="link-text" label="Docs" href="https://example.test" onOpen={() => {}} />
    <MarkdownView testID="cjk-markdown" markdown="中文测试" />
    <MarkdownView testID="reading-markdown" markdown="回复正文" reading />
    <MarkdownView
      testID="inert-markdown"
      markdown={"Raw <b>tag</b>\n\nChart ![chart alt](https://images.byok.test/chart.png) here\n\n[docs](https://www.sec.gov/docs)"}
      inert
    />
    <Progress testID="determinate" label="Upload" value={40} valueText="40%" />
    <Progress testID="indeterminate" label="Connect" valueText="Waiting" />
  </View>
));
