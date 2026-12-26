/** Both the SDK contract and the npm comparison write this into a disposable OpenCode home. */
export function openCodeFixtureConfig(baseURL: string, model: string, bash: 'allow' | 'ask' | 'deny') {
  return {
    $schema: 'https://opencode.ai/config.json',
    autoupdate: false,
    permission: { bash, edit: bash },
    share: 'disabled',
    model: `loopback/${model}`,
    small_model: `loopback/${model}`,
    provider: {
      loopback: {
        npm: '@ai-sdk/openai-compatible', name: 'Loopback',
        options: { baseURL, apiKey: 'runtime-contract-placeholder' },
        models: { [model]: { name: 'Contract', tool_call: true, limit: { context: 32_000, output: 4096 } } },
      },
    },
  };
}
