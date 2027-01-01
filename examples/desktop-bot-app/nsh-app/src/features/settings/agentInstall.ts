/**
 * Each AI's own install page, by brain id: what Install on AI accounts opens in the browser. The app never installs an AI
 * itself and never asks for a program path or a command. An AI without a page here offers no Install.
 */
export const AGENT_INSTALL_PAGES: Readonly<Record<string, string>> = {
  claude: "https://code.claude.com/docs/en/setup",
  codex: "https://developers.openai.com/codex/cli/",
  agy: "https://antigravity.google/docs/cli/install",
  grok: "https://docs.x.ai/build/overview",
};
