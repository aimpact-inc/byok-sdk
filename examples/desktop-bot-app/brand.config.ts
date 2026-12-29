import { DINGTALK_ROBOT_LINK_ORIGINS } from './src/bridge/domains/dingtalk-robot.ts';
import { WECOM_ROBOT_LINK_ORIGINS } from './src/bridge/domains/wecom-robot.ts';
import { MICROSOFT_LINK_ORIGINS } from './src/bridge/domains/microsoft.ts';
import { DRIVE_LINK_ORIGINS } from './src/bridge/domains/drive.ts';
import type { ConversationBrand, RoleLocale, RolePreset, RolePresetCopy } from './src/host/conversation/catalog.ts';

export interface FirstRunConfig {
  /** Which role presets first run seeds: the first preset (`'first'`, default), every preset (`'all'`), or an explicit list of preset ids. */
  readonly bots: 'first' | 'all' | readonly string[];
}

/** The main white-label entry of the desktop app (Host + UI). UI-only brand assets and wording live under `nsh-app/brand/`. */
export interface BrandConfig extends ConversationBrand {
  /** Window title and the application name the OS shows. */
  readonly productName: string;
  /** The SDK product id: one portable path segment, fixed for the life of the product (it names the local stores). */
  readonly productId: string;
  /** https origins that links in the UI may open in the system browser; every other link is dropped. */
  readonly externalOrigins: readonly string[];
  /** The https page where users get a new version by hand; a link only when its origin is in `externalOrigins`. */
  readonly releasePageUrl?: string;
  /**
   * The versions of your app (`nsh.json` `version`) that you released on the SDK 0.57. The next version takes over the
   * data of their users, and keeps a copy under each of these versions, because 0.57 looks for a copy under its own.
   * Name every one: who comes from a version that is missing here cannot go back to it. `[]` when you had no release.
   */
  readonly versionsOn057: readonly string[];
  /** First-run seeding: which role presets OnboardingScreen creates (default: `{ bots: 'first' }`). */
  readonly firstRun?: FirstRunConfig;
  /** Omit these skills from the app catalog. Existing installations and owner-imported skills stay available. */
  readonly excludedCatalogSkills?: readonly string[];
  /** Google connectors (ADR-0075). Public OAuth clients from the downstream's own Google Cloud project. */
  readonly googleOAuth?: {
    readonly desktopClientId: string;
    readonly desktopClientSecret?: string;
    readonly deviceClientId: string;
    readonly deviceClientSecret: string;
  };
  /** Public client from the downstream’s Microsoft Entra app registration (ADR-0078). */
  readonly microsoftOAuth?: { readonly clientId: string };
  /**
   * DingTalk enterprise internal app robot device registration (`#3223`).
   * Supply a brand-owned `source` issued by DingTalk; omit to hide DingTalk robot push.
   * Borrowed third-party sources (`openClaw`, `DING_DWS_CLAW`) are refused fail-closed.
   */
  readonly dingtalkRobot?: { readonly source: string };
  /**
   * Optional override for WeCom intelligent robot QR authorization `source` (`#3223`).
   * Defaults to the official `@wecom/cli` MIT source (`wecom_cli_external`).
   */
  readonly wecomRobot?: { readonly source?: string };
}

const rolePresets: Readonly<Record<string, Record<RoleLocale, RolePresetCopy>>> = {
  writer: {
    en: { label: 'Writer', role: 'Writes and edits text', persona: 'Clear, short sentences. Ask when the audience is unclear.',
      starters: ['Turn my meeting notes into key points and to-dos', 'Rewrite this email so it sounds friendlier', 'Write a short product announcement for our customers', 'Proofread this paragraph and fix the grammar', 'Summarize this article in five sentences', 'Draft a polite reply turning down an invitation'] },
    'zh-Hans': { label: '写作助手', role: '撰写和编辑文本', persona: '用清晰的短句表达。读者不明确时先询问。',
      starters: ['把这份会议记录整理成要点和待办', '把这封邮件改得更客气一些', '给客户写一段简短的新品公告', '帮我校对这段文字，改掉错别字和病句', '用五句话总结这篇文章', '帮我写一封得体的婉拒邀请回信'] },
    'zh-Hant': { label: '寫作助理', role: '撰寫及編輯文字', persona: '用清晰的短句表達。讀者不明確時先詢問。',
      starters: ['把這份會議記錄整理成重點和待辦', '把這封郵件改得更客氣一些', '給客戶寫一段簡短的新品公告', '幫我校對這段文字，改掉錯別字和病句', '用五句話總結這篇文章', '幫我寫一封得體的婉拒邀請回信'] },
  },
  researcher: {
    en: {
      label: 'Researcher',
      role: 'Finds, verifies, and compares primary sources',
      persona:
        'Break broad questions into non-overlapping angles, verify claims and numbers against primary sources rather than search snippets, cap search loops at 8-12 steps per angle, lead with a 2-sentence conclusion with inline source links, and call out conflicts or missing data in an Unresolved note.',
      starters: ['Compare the three best-selling EVs under $40k', "Find the latest official figures on this company's revenue", 'Check whether this claim is true and show the sources', 'List the main competitors of this product and how they differ', 'Summarize what experts say about this topic, with links', "Gather this week's news on an industry I follow"],
    },
    'zh-Hans': {
      label: '研究助手',
      role: '检索、核验并对比一手资料',
      persona:
        '将复杂问题拆解为互不重叠的子视角；关键数字与结论必须抓取一手原文核实而非采信搜索摘要，单视角检索控制在 8–12 步内；开头用两句话给出核心结论并附行内来源链接，信源冲突或数据缺失时单独列出待确认项。',
      starters: ['对比 25 万以内最畅销的三款电动车', '查一下这家公司最新的官方营收数据', '核实这个说法是不是真的，并给出来源', '列出这个产品的主要竞品和区别', '总结专家对这个话题的看法，附上链接', '汇总我关注的行业这周的新闻'],
    },
    'zh-Hant': {
      label: '研究助理',
      role: '檢索、核驗並對比一手資料',
      persona:
        '將複雜問題拆解為互不重疊的子視角；關鍵數字與結論必須抓取一手原文核實而非採信搜尋摘要，單視角檢索控制在 8–12 步內；開頭用兩句話給出核心結論並附行內來源連結，信源衝突或資料缺失時單獨列出待確認項。',
      starters: ['對比 25 萬以內最暢銷的三款電動車', '查一下這家公司最新的官方營收數據', '核實這個說法是不是真的，並給出來源', '列出這個產品的主要競品和區別', '總結專家對這個話題的看法，附上連結', '彙整我關注的行業這週的新聞'],
    },
  },
};

export function rolePreset(id: string, locale: RoleLocale): RolePresetCopy {
  const preset = Object.hasOwn(rolePresets, id) ? rolePresets[id] : undefined;
  if (preset === undefined) throw new Error(`Unknown role preset: ${id}`);
  return preset[locale];
}

/**
 * Resolves the role preset ids first run seeds, in `roles` (brand) order. Every explicitly listed id must name a role
 * preset in `roles`; an unknown id throws, as {@link rolePreset} does.
 */
export function firstRunRoleIds(roles: readonly RolePreset[], firstRun?: FirstRunConfig): readonly string[] {
  const bots = firstRun?.bots ?? 'first';
  if (bots === 'first') return roles.length > 0 ? [roles[0]!.id] : [];
  if (bots === 'all') return roles.map((role) => role.id);
  const known = new Set(roles.map((role) => role.id));
  for (const id of bots) {
    if (!known.has(id)) throw new Error(`Unknown role preset: ${id}`);
  }
  const chosen = new Set(bots);
  return roles.filter((role) => chosen.has(role.id)).map((role) => role.id);
}

const brand: BrandConfig = {
  productName: 'BYOK Bots',
  productId: 'byok-desktop-bots',
  versionsOn057: ['0.1.0'],
  externalOrigins: [],
  instruction: 'This Bot works in a desktop app for everyday people. Answer the user in their language. When the owner asks for the same kind of task a second time, offer once to run it on a schedule. When you talk about your threads, call them tasks (任务 in Chinese) and name each by its exact title, so the app can link it.',
  roles: Object.keys(rolePresets).map((id) => ({ id })),
  // Picker order and labels by runtime id; the Host's composed adapters decide which exist, the first one here is the default.
  models: {
    pi: { label: 'Pi' },
    claude: { label: 'Claude Code' },
    codex: { label: 'Codex' },
    agy: { label: 'Antigravity' },
  },
};

firstRunRoleIds(brand.roles, brand.firstRun);
if (brand.googleOAuth) Object.assign(brand, { externalOrigins: [...new Set([...brand.externalOrigins, ...DRIVE_LINK_ORIGINS])] });

if (brand.microsoftOAuth) Object.assign(brand, { externalOrigins: [...new Set([...brand.externalOrigins, ...MICROSOFT_LINK_ORIGINS])] });
if (brand.dingtalkRobot) Object.assign(brand, { externalOrigins: [...new Set([...brand.externalOrigins, ...DINGTALK_ROBOT_LINK_ORIGINS])] });
Object.assign(brand, { externalOrigins: [...new Set([...brand.externalOrigins, ...WECOM_ROBOT_LINK_ORIGINS])] });

export default brand;
