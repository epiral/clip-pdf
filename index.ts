#!/usr/bin/env bun
import { Clip, command, handler, z } from "@pinixai/core";
import { analyzePDF, renderPages, type AnalysisResult } from "./extract";
import { vision, formatText } from "./gemini";
import {
  getCachedPDF,
  getCachedAnalysis,
  setCachedPDF,
  setCachedAnalysis,
  type CachedAnalysis,
} from "./cache";

const CONCURRENCY = 4;

const pageSchema = z.object({
  index: z.number(),
  text: z.string(),
  markdown: z.string(),
});

const hintsSchema = z.object({
  hasImages: z.boolean(),
  imagePages: z.array(z.number()),
  isScanned: z.boolean(),
  recommendation: z.string(),
});

const outputSchema = z.object({
  metadata: z.object({
    title: z.string(),
    type: z.string(),
    pageCount: z.number(),
  }),
  pages: z.array(pageSchema),
  markdown: z.string(),
  hints: hintsSchema,
  cached: z.boolean(),
});

function buildHints(
  analysis: AnalysisResult | CachedAnalysis,
  mode: string,
): z.infer<typeof hintsSchema> {
  const imagePages =
    "imagePages" in analysis ? analysis.imagePages : [];
  const isScanned = "isScanned" in analysis ? analysis.isScanned : false;
  const hasImages = imagePages.length > 0;

  let recommendation = "";
  if (mode !== "vision") {
    if (isScanned) {
      recommendation = "检测到扫描件（无文字层），建议使用 vision 模式";
    } else if (hasImages) {
      recommendation = `第 ${imagePages.join(",")} 页含图片/图表，vision 模式可提取视觉内容`;
    }
  }

  return { hasImages, imagePages, isScanned, recommendation };
}

interface DocContext {
  type: string;
  title: string;
  structure: string;
}

async function discoverContext(image: Buffer): Promise<DocContext> {
  const result = await vision(
    image,
    `分析此 PDF 页面，返回 JSON（不要 code fence）：
{"type":"文档类型","title":"标题","structure":"章节结构概述"}`,
  );
  try {
    return JSON.parse(result.replace(/```json\s*|```/g, "").trim());
  } catch {
    return { type: "文档", title: "未知", structure: "" };
  }
}

async function fetchAndAnalyze(
  url: string,
  stream?: { chunk(data: unknown): void },
): Promise<{
  buffer: Uint8Array;
  analysis: AnalysisResult;
  texts: string[];
  cached: boolean;
}> {
  let buffer = getCachedPDF(url);
  let cachedAnalysis = getCachedAnalysis(url);
  let cached = false;

  if (buffer && cachedAnalysis) {
    cached = true;
    stream?.chunk({ type: "status", message: "命中缓存" });
    const analysis: AnalysisResult = {
      numPages: cachedAnalysis.pageCount,
      imagePages: cachedAnalysis.imagePages,
      isScanned: false,
      pages: cachedAnalysis.texts.map((text, i) => ({ index: i + 1, text })),
    };
    return { buffer, analysis, texts: cachedAnalysis.texts, cached };
  }

  stream?.chunk({ type: "status", message: "下载 PDF..." });
  const res = await fetch(url);
  if (!res.ok) throw new Error(`下载失败: ${res.status}`);
  buffer = new Uint8Array(await res.arrayBuffer());
  setCachedPDF(url, buffer);

  stream?.chunk({ type: "status", message: "分析内容..." });
  const analysis = await analyzePDF(buffer);
  const texts = analysis.pages.map((p) => p.text);

  setCachedAnalysis(url, {
    url,
    fetchedAt: new Date().toISOString(),
    pageCount: analysis.numPages,
    imagePages: analysis.imagePages,
    texts,
  });

  return { buffer, analysis, texts, cached };
}

class PDFClip extends Clip {
  name = "pdf";
  domain = "PDF 文档解析 — 从 URL 下载并解析 PDF，输出结构化 Markdown";
  patterns = [
    "parse(url) → 默认 markdown 模式，适合大多数场景",
    "parse(url, mode=text) → 最快，纯文本提取，Agent 自行理解格式即可",
    "parse(url, mode=text) → 检查 hints.recommendation → 有图则追加 parse(url, mode=vision)",
    "parse(url, mode=markdown, context='这是XX领域的技术文档') → 传 context 提升排版质量",
    "parse(url, mode=vision) → 有图表/公式/扫描件时使用，成本最高但最精确",
  ];

  entities = {
    Hints: z.object({
      hasImages: z.boolean().describe("PDF 是否包含图片/图表"),
      imagePages: z.array(z.number()).describe("含图片的页码列表"),
      isScanned: z.boolean().describe("是否为扫描件（无文字层）"),
      recommendation: z.string().describe("模式升级建议，空串表示当前模式已足够"),
    }).describe("内容检测结果，帮助决定是否需要 vision 模式"),
  };

  @command("解析 PDF。自动缓存（相同 URL 不重复下载），自动检测图片并在 hints 中给出模式建议")
  parse = handler(
    z.object({
      url: z.string().describe("PDF 文件 URL"),
      mode: z
        .enum(["text", "markdown", "vision"])
        .default("markdown")
        .describe("text=纯文本, markdown=LLM排版, vision=视觉精提取"),
      context: z
        .string()
        .optional()
        .describe("用户提供的背景信息，帮助 LLM 理解文档"),
    }),
    outputSchema,
    async ({ url, mode, context }, _stdin, stream) => {
      const { buffer, analysis, texts, cached } = await fetchAndAnalyze(
        url,
        stream,
      );
      const hints = buildHints(analysis, mode);
      const totalPages = analysis.numPages;

      stream?.chunk({ type: "hints", ...hints });

      // ── text 模式 ──
      if (mode === "text") {
        return {
          metadata: { title: "", type: "", pageCount: totalPages },
          pages: texts.map((t, i) => ({
            index: i + 1,
            text: t,
            markdown: t,
          })),
          markdown: texts.join("\n\n---\n\n"),
          hints,
          cached,
        };
      }

      // ── markdown 模式: 文本 + 一轮 LLM 排版 ──
      if (mode === "markdown") {
        stream?.chunk({
          type: "status",
          message: `LLM 格式化 ${totalPages} 页...`,
        });

        const markdowns: string[] = new Array(totalPages);
        for (let batch = 0; batch < totalPages; batch += CONCURRENCY) {
          const slice = texts.slice(batch, batch + CONCURRENCY);
          const tasks = slice.map(async (text, j) => {
            const i = batch + j;
            if (text.trim().length === 0) {
              markdowns[i] = hints.isScanned
                ? `*(第 ${i + 1} 页无文字层，建议使用 vision 模式)*`
                : "";
              return;
            }
            markdowns[i] = await formatText(text, context);
            stream?.chunk({ type: "page_done", index: i + 1 });
          });
          await Promise.all(tasks);
        }

        return {
          metadata: { title: "", type: "", pageCount: totalPages },
          pages: texts.map((t, i) => ({
            index: i + 1,
            text: t,
            markdown: markdowns[i],
          })),
          markdown: markdowns.join("\n\n---\n\n"),
          hints,
          cached,
        };
      }

      // ── vision 模式: 多轮精细 ──
      stream?.chunk({ type: "status", message: "渲染页面..." });
      const allIndices = Array.from({ length: totalPages }, (_, i) => i + 1);
      const rendered = await renderPages(buffer, allIndices);

      stream?.chunk({ type: "status", message: "Round 1: 分析文档结构..." });
      const ctx = await discoverContext(rendered[0].image);
      stream?.chunk({ type: "context", ...ctx, pageCount: totalPages });

      stream?.chunk({
        type: "status",
        message: `Round 2: Vision 转化 ${totalPages} 页...`,
      });

      const markdowns: string[] = new Array(totalPages);
      for (let batch = 0; batch < totalPages; batch += CONCURRENCY) {
        const slice = rendered.slice(batch, batch + CONCURRENCY);
        const tasks = slice.map(async (rp, j) => {
          const i = batch + j;
          const pageText = texts[i] || "";
          markdowns[i] = await vision(
            rp.image,
            `## 文档上下文
类型: ${ctx.type} | 标题: ${ctx.title}
结构: ${ctx.structure}

## 任务
第 ${rp.index}/${totalPages} 页。

文字层文本:
---
${pageText || "(无文字层)"}
---

转为 Markdown。文字以文字层为准，视觉理解布局。表格→Markdown table，公式→LaTeX，图表→[图: 描述]，代码块标注语言。只输出 Markdown。`,
          );
          stream?.chunk({
            type: "page_done",
            index: rp.index,
            chars: markdowns[i].length,
          });
        });
        await Promise.all(tasks);
      }

      return {
        metadata: {
          title: ctx.title,
          type: ctx.type,
          pageCount: totalPages,
        },
        pages: texts.map((t, i) => ({
          index: i + 1,
          text: t,
          markdown: markdowns[i],
        })),
        markdown: markdowns.join("\n\n---\n\n"),
        hints,
        cached,
      };
    },
  );
}

if (import.meta.main) {
  await new PDFClip().start();
}
