/**
 * Reconocimiento de texto (OCR) con Tesseract, 100% local.
 * El worker, el motor wasm y los modelos de idioma (español e inglés) se sirven
 * desde la propia web (public/tesseract); ninguna imagen sale del navegador.
 */
import type { Worker as TessWorker } from 'tesseract.js';

export interface OcrWord {
  text: string;
  confidence: number;
  /** Caja en píxeles de la imagen analizada. */
  bbox: { x0: number; y0: number; x1: number; y1: number };
}

export interface OcrLine {
  text: string;
  confidence: number;
  bbox: { x0: number; y0: number; x1: number; y1: number };
  /** Línea base: y en el punto inicial (píxeles). */
  baselineY: number;
  words: OcrWord[];
}

let workerPromise: Promise<TessWorker> | null = null;

function base(): string {
  return `${new URL(import.meta.env.BASE_URL, location.href).href}tesseract/`;
}

export function getOcrWorker(onProgress?: (p: number, status: string) => void): Promise<TessWorker> {
  workerPromise ??= (async () => {
    const { createWorker, OEM } = await import('tesseract.js');
    return createWorker(['spa', 'eng'], OEM.LSTM_ONLY, {
      workerPath: `${base()}worker.min.js`,
      corePath: `${base()}core`,
      langPath: `${base()}lang`,
      workerBlobURL: false,
      gzip: true,
      logger: (m) => onProgressRef?.(m.progress ?? 0, m.status ?? ''),
    });
  })();
  onProgressRef = onProgress;
  workerPromise.catch(() => (workerPromise = null));
  return workerPromise;
}

let onProgressRef: ((p: number, status: string) => void) | undefined;

/** Reconoce el texto de una imagen (canvas) y devuelve las líneas con sus palabras. */
export async function recognize(
  image: HTMLCanvasElement,
  onProgress?: (p: number, status: string) => void,
): Promise<OcrLine[]> {
  const worker = await getOcrWorker(onProgress);
  onProgressRef = onProgress;
  const { data } = await worker.recognize(image, {}, { blocks: true, text: false });
  const lines: OcrLine[] = [];
  for (const block of data.blocks ?? []) {
    for (const par of block.paragraphs) {
      for (const line of par.lines) {
        const words = line.words
          .filter((w) => w.text.trim() && w.confidence > 25)
          .map((w) => ({ text: w.text, confidence: w.confidence, bbox: w.bbox }));
        if (!words.length) continue;
        lines.push({
          text: words.map((w) => w.text).join(' '),
          confidence: line.confidence,
          bbox: line.bbox,
          baselineY: line.baseline?.y0 ?? line.bbox.y1,
          words,
        });
      }
    }
  }
  return lines;
}

export async function terminateOcr(): Promise<void> {
  if (!workerPromise) return;
  const w = await workerPromise.catch(() => null);
  workerPromise = null;
  await w?.terminate();
}
