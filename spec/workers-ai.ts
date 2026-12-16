// Models that accept both the assistant's messages and the diagram generator's JSON format.
// List prices in USD per million tokens, before free allocations or cache discounts (2026-12-16).
export const workersAiModels = [
  { id: '@cf/google/gemma-4-26b-a4b-it', name: 'Gemma 4 26B A4B', input: 0.1, output: 0.3, reasoning: 'off' },
  { id: '@cf/zai-org/glm-4.7-flash', name: 'GLM 4.7 Flash', input: 0.0605, output: 0.4, reasoning: 'off' },
  { id: '@cf/openai/gpt-oss-20b', name: 'GPT-OSS 20B', input: 0.2, output: 0.3, reasoning: 'low' },
  { id: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', name: 'Llama 3.3 70B Instruct', input: 0.293, output: 2.253, reasoning: 'default' },
] as const;

export const defaultWorkersAiModel = '@cf/google/gemma-4-26b-a4b-it';
