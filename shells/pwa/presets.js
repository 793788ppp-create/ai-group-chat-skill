// 成员预设模板：主流厂商 OpenAI 兼容接口地址 + 默认模型名，用户只填 key。
// 模型名是时点信息，可能过期——填 key 后请用「检测」核对，
// 不对就改成你账号可用列表里的模型名（以厂商控制台为准）。
export const PRESETS = [
  { name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', apiKeyEnv: 'DEEPSEEK_API_KEY' },
  { name: '千问', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen3.8-flash', apiKeyEnv: 'DASHSCOPE_API_KEY' },
  { name: 'Kimi', baseUrl: 'https://api.moonshot.cn/v1', model: 'kimi-k3.1-pro', apiKeyEnv: 'MOONSHOT_API_KEY' },
  { name: '豆包', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-seed-2-0-lite', apiKeyEnv: 'ARK_API_KEY' },
  { name: 'GPT', baseUrl: 'https://api.openai.com/v1', model: 'gpt-6-luna', apiKeyEnv: 'OPENAI_API_KEY' },
  { name: 'Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-4-neon', apiKeyEnv: 'GEMINI_API_KEY' },
  { name: 'Grok', baseUrl: 'https://api.x.ai/v1', model: 'grok-4', apiKeyEnv: 'XAI_API_KEY' },
  { name: 'Claude', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-4-5', apiKeyEnv: 'ANTHROPIC_API_KEY' },
]
