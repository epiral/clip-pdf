import { getDocument, OPS } from "pdfjs-dist/legacy/build/pdf.mjs";
import { createCanvas } from "@napi-rs/canvas";

export interface PageText {
  index: number;
  text: string;
}

export interface AnalysisResult {
  numPages: number;
  imagePages: number[];
  isScanned: boolean;
  pages: PageText[];
}

export interface RenderedPage {
  index: number;
  image: Buffer;
}

const IMAGE_OPS = new Set([
  OPS.paintImageXObject,
  OPS.paintImageXObjectRepeat,
  OPS.paintJpegXObject,
]);

export async function analyzePDF(buffer: Uint8Array): Promise<AnalysisResult> {
  const doc = await getDocument({ data: buffer }).promise;
  const pages: PageText[] = [];
  const imagePages: number[] = [];
  let emptyTextCount = 0;

  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);

    const content = await page.getTextContent();
    const text = content.items.map((item: any) => item.str).join("");
    pages.push({ index: i, text });

    if (text.trim().length === 0) emptyTextCount++;

    const ops = await page.getOperatorList();
    const hasImage = ops.fnArray.some((fn: number) => IMAGE_OPS.has(fn));
    if (hasImage) imagePages.push(i);
  }

  await doc.destroy();

  return {
    numPages: doc.numPages,
    imagePages,
    isScanned: emptyTextCount > doc.numPages * 0.5,
    pages,
  };
}

export async function renderPages(
  buffer: Uint8Array,
  pageIndices: number[],
  scale = 2.0,
): Promise<RenderedPage[]> {
  const doc = await getDocument({ data: buffer }).promise;
  const results: RenderedPage[] = [];

  for (const i of pageIndices) {
    const page = await doc.getPage(i);
    const viewport = page.getViewport({ scale });
    const canvas = createCanvas(viewport.width, viewport.height);
    const ctx = canvas.getContext("2d");
    await page.render({ canvasContext: ctx as any, viewport }).promise;
    results.push({ index: i, image: Buffer.from(canvas.toBuffer("image/png")) });
  }

  await doc.destroy();
  return results;
}
