// DeepSeek Chat Completions (OpenAI-compatible)
export async function chatCompletion(env, { model, messages, tools, temperature, thinking, maxTokens, timeoutMs = 90000 }) {
  if (!env.DEEPSEEK_API_KEY) throw new Error("Chưa cấu hình secret DEEPSEEK_API_KEY");
  const body = { model, messages };
  if (typeof temperature === "number") body.temperature = temperature;
  if (maxTokens) body.max_tokens = maxTokens;
  if (!thinking) body.thinking = { type: "disabled" };
  if (tools && tools.length) body.tools = tools;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${env.DEEPSEEK_BASE_URL || "https://api.deepseek.com"}/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.DEEPSEEK_API_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`DeepSeek HTTP ${res.status}: ${text.slice(0, 400)}`);
    return JSON.parse(text);
  } catch (e) {
    if (e.name === "AbortError") throw new Error(`DeepSeek quá thời gian ${timeoutMs / 1000}s`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

export function addUsage(acc, usage) {
  if (!usage) return acc;
  acc.prompt += usage.prompt_tokens || 0;
  acc.hit += usage.prompt_cache_hit_tokens || 0;
  acc.completion += usage.completion_tokens || 0;
  return acc;
}
