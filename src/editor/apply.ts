import {
  BlendMode,
  PDFArray,
  PDFDocument,
  PDFName,
  PDFRawStream,
  PDFStream,
  StandardFonts,
  TextRenderingMode,
  beginText,
  decodePDFRawStream,
  degrees,
  endText,
  popGraphicsState,
  pushGraphicsState,
  rgb,
  setCharacterSqueeze,
  setFontAndSize,
  setTextMatrix,
  setTextRenderingMode,
  showText,
  type PDFFont,
  type PDFPage,
} from 'pdf-lib';
import { removeTextInBoxes } from './contentStream';
import { fontResolverFor } from './fonts';
import { BASELINE, LINE_HEIGHT, hexToRgb, type EditPlan, type EditReport, type Frame, type TextStyle } from './plan';

/**
 * Aplica un plan de edición con pdf-lib. Se ejecuta en el Web Worker.
 * Orden por página:
 *   1. Se reescribe el contenido original eliminando el texto reemplazado y se
 *      encierra en q … Q para que nada de lo que añadimos herede su estado.
 *   2. Se dibujan, en orden, las capas añadidas (tapados, imágenes, formas, texto).
 */

const STD: Record<string, StandardFonts> = {
  'Helvetica-0-0': StandardFonts.Helvetica,
  'Helvetica-1-0': StandardFonts.HelveticaBold,
  'Helvetica-0-1': StandardFonts.HelveticaOblique,
  'Helvetica-1-1': StandardFonts.HelveticaBoldOblique,
  'Times-0-0': StandardFonts.TimesRoman,
  'Times-1-0': StandardFonts.TimesRomanBold,
  'Times-0-1': StandardFonts.TimesRomanItalic,
  'Times-1-1': StandardFonts.TimesRomanBoldItalic,
  'Courier-0-0': StandardFonts.Courier,
  'Courier-1-0': StandardFonts.CourierBold,
  'Courier-0-1': StandardFonts.CourierOblique,
  'Courier-1-1': StandardFonts.CourierBoldOblique,
};

function pageContentBytes(page: PDFPage): Uint8Array {
  const ctx = page.doc.context;
  const contents = page.node.Contents();
  const streams: PDFStream[] = [];
  if (contents instanceof PDFArray) {
    for (let k = 0; k < contents.size(); k++) {
      const s = ctx.lookup(contents.get(k));
      if (s instanceof PDFStream) streams.push(s);
    }
  } else if (contents instanceof PDFStream) streams.push(contents);
  const parts = streams.map((s) => (s instanceof PDFRawStream ? decodePDFRawStream(s).decode() : s.getContents()));
  const total = parts.reduce((n, p) => n + p.length + 1, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
    out[off++] = 0x0a;
  }
  return out;
}

function setPageContent(page: PDFPage, body: Uint8Array): void {
  const ctx = page.doc.context;
  const enc = new TextEncoder();
  const wrapped = new Uint8Array(body.length + 4);
  wrapped.set(enc.encode('q\n'), 0);
  wrapped.set(body, 2);
  wrapped.set(enc.encode('\nQ'), body.length + 2);
  const ref = ctx.register(ctx.flateStream(wrapped));
  page.node.set(PDFName.of('Contents'), ref);
}

/** Punto local (lx, ly) del marco → espacio de página. */
function at(f: Frame, lx: number, ly: number): { x: number; y: number } {
  const a = (f.angle * Math.PI) / 180;
  return { x: f.x + lx * Math.cos(a) - ly * Math.sin(a), y: f.y + lx * Math.sin(a) + ly * Math.cos(a) };
}

/** Sustituye los caracteres que la fuente no puede codificar. */
function sanitize(font: PDFFont, text: string, replaced: Set<string>): string {
  const supported = new Set(font.getCharacterSet());
  let out = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (supported.has(cp) || ch === ' ') out += ch;
    else {
      replaced.add(ch);
      out += '?';
    }
  }
  return out;
}

export async function applyEdits(input: Uint8Array, plan: EditPlan): Promise<{ bytes: Uint8Array; report: EditReport }> {
  const doc = await PDFDocument.load(input, { updateMetadata: false });
  const fonts = new Map<string, PDFFont>();
  const font = async (style: Pick<TextStyle, 'family' | 'bold' | 'italic'>) => {
    const key = `${style.family}-${+style.bold}-${+style.italic}`;
    let f = fonts.get(key);
    if (!f) {
      f = await doc.embedFont(STD[key]);
      fonts.set(key, f);
    }
    return f;
  };
  const report: EditReport = { textMethods: {}, replacedChars: [] };
  const replaced = new Set<string>();
  const pages = doc.getPages();

  for (const pp of plan.pages) {
    const page = pages[pp.pageIndex];
    if (!page) throw new Error(`Página ${pp.pageIndex + 1} inexistente`);

    // 1. Contenido original (con el texto reemplazado eliminado).
    let body = pageContentBytes(page);
    const removedOk = new Set<string>();
    if (pp.removals.length) {
      try {
        const res = removeTextInBoxes(
          body,
          pp.removals.map((r) => r.box),
          fontResolverFor(doc.context, page.node.Resources()),
        );
        body = res.bytes;
        res.perBox.forEach((p, k) => {
          const id = pp.removals[k].id;
          // Una eliminación parcial deja restos: se tapa además el área.
          if (p.complete) removedOk.add(id);
          report.textMethods[id] = p.complete ? 'removed' : 'covered';
        });
      } catch {
        for (const r of pp.removals) report.textMethods[r.id] = 'covered';
      }
    }
    setPageContent(page, body);

    // 2. Capas añadidas.
    for (const op of pp.ops) {
      switch (op.kind) {
        case 'cover': {
          if (op.fallbackFor && removedOk.has(op.fallbackFor)) break;
          const [r, g, b] = hexToRgb(op.color);
          page.drawRectangle({
            ...at(op.frame, 0, 0),
            width: op.frame.w,
            height: op.frame.h,
            rotate: degrees(op.frame.angle),
            color: rgb(r, g, b),
            borderWidth: 0,
          });
          break;
        }
        case 'rect': {
          const fill = op.fill ? hexToRgb(op.fill) : null;
          const stroke = op.stroke ? hexToRgb(op.stroke) : null;
          page.drawRectangle({
            ...at(op.frame, 0, 0),
            width: op.frame.w,
            height: op.frame.h,
            rotate: degrees(op.frame.angle),
            color: fill ? rgb(...fill) : undefined,
            opacity: fill ? op.opacity : undefined,
            borderColor: stroke ? rgb(...stroke) : undefined,
            borderWidth: stroke ? op.strokeWidth ?? 1.5 : 0,
            borderOpacity: stroke ? op.opacity : undefined,
            blendMode: op.multiply ? BlendMode.Multiply : undefined,
          });
          break;
        }
        case 'image': {
          const img = op.mime === 'image/png' ? await doc.embedPng(op.bytes) : await doc.embedJpg(op.bytes);
          page.drawImage(img, {
            ...at(op.frame, 0, 0),
            width: op.frame.w,
            height: op.frame.h,
            rotate: degrees(op.frame.angle),
            opacity: op.opacity,
          });
          break;
        }
        case 'text': {
          const f = await font(op.style);
          const size = op.style.size;
          const [r, g, b] = hexToRgb(op.style.color);
          const lines = op.lines.map((l) => sanitize(f, l, replaced));
          const widths = lines.map((l) => f.widthOfTextAtSize(l, size));
          const maxW = Math.max(0, ...widths);
          lines.forEach((line, i) => {
            if (!line) return;
            const dx = op.style.align === 'center' ? (maxW - widths[i]) / 2 : op.style.align === 'right' ? maxW - widths[i] : 0;
            const ly = op.frame.h - (BASELINE[op.style.family] * size + i * LINE_HEIGHT * size);
            page.drawText(line, {
              ...at(op.frame, dx, ly),
              size,
              font: f,
              color: rgb(r, g, b),
              rotate: degrees(op.frame.angle),
            });
          });
          break;
        }
        case 'ocrText': {
          // Capa de texto invisible (modo 3) para que el PDF escaneado sea buscable y seleccionable.
          const f = await font({ family: 'Helvetica', bold: false, italic: false });
          const key = page.node.newFontDictionary(f.name, f.ref);
          const operators = [pushGraphicsState(), beginText(), setTextRenderingMode(TextRenderingMode.Invisible)];
          for (const w of op.words) {
            const text = sanitize(f, w.text, new Set());
            if (!text.trim()) continue;
            const size = Math.max(1, w.frame.h * 0.85);
            const natural = f.widthOfTextAtSize(text, size);
            const a = (w.frame.angle * Math.PI) / 180;
            const base = at(w.frame, 0, w.frame.h * 0.2);
            operators.push(
              setFontAndSize(key, size),
              setCharacterSqueeze(natural > 0 ? (w.frame.w / natural) * 100 : 100),
              setTextMatrix(Math.cos(a), Math.sin(a), -Math.sin(a), Math.cos(a), base.x, base.y),
              showText(f.encodeText(text)),
            );
          }
          operators.push(endText(), popGraphicsState());
          page.pushOperators(...operators);
          break;
        }
      }
    }
  }

  report.replacedChars = [...replaced];
  const bytes = await doc.save({ useObjectStreams: true });
  return { bytes, report };
}
