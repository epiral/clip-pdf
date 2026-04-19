import { readFileSync } from "node:fs";

const API_URL = "https://openrouter.ai/api/v1/chat/completions";
const MODEL = "google/gemini-3-flash-preview";
const HTTP_REFERER = "https://yan5xu.ai";
const SECRETS_PATH = `${process.env.HOME}/.config/pinix/secrets/openrouter-api-key`;
const TIMEOUT_MS = 60_000;

function getApiKey(): string {
  const envKey = process.env.OPENROUTER_API_KEY;
  if (envKey) return envKey;
  try {
    return readFileSync(SECRETS_PATH, "utf-8").trim();
  } catch {
    throw new Error(
      `未找到 API Key。设置 OPENROUTER_API_KEY 或写入 ${SECRETS_PATH}`,
    );
  }
}

async function callOpenRouter(messages: any[], maxTokens = 4096): Promise<string> {
  const res = await fetch(API_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${getApiKey()}`,
      "Content-Type": "application/json",
      "HTTP-Referer": HTTP_REFERER,
    },
    body: JSON.stringify({ model: MODEL, messages, max_tokens: maxTokens }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`OpenRouter API ${res.status}: ${body.slice(0, 300)}`);
  }

  const data = await res.json();
  return data.choices[0].message.content;
}

export async function vision(image: Buffer, prompt: string): Promise<string> {
  const b64 = image.toString("base64");
  return callOpenRouter([
    {
      role: "user",
      content: [
        { type: "image_url", image_url: { url: `data:image/png;base64,${b64}` } },
        { type: "text", text: prompt },
      ],
    },
  ]);
}

export async function formatText(text: string, context?: string): Promise<string> {
  const systemPrompt = context
    ? `你是文档格式化助手。用户会提供背景信息。\n\n用户背景:\n${context}`
    : "你是文档格式化助手。";

  return callOpenRouter([
    { role: "system", content: systemPrompt },
    {
      role: "user",
      content: `将以下 PDF 提取的原始文本转为干净的 Markdown。规则：
- 恢复正确的标题层级（#/##/###）
- 识别并格式化列表、表格、代码块
- 修正提取时丢失的空格和换行
- 代码块标注语言
- 保持原文内容不变，只改格式
只输出 Markdown。

原始文本:
---
${text}
---`,
    },
  ]);
}
