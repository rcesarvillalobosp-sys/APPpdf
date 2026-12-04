import { PDFDocument, StandardFonts, degrees } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { applyEdits } from '../src/editor/apply';
import { analyzeText, parseContent, removeTextInBoxes, type FontResolver } from '../src/editor/contentStream';
import type { EditPlan, Frame } from '../src/editor/plan';
import { verifyEditedPdf } from '../src/editor/verify';
import { probeWithPdfLib } from '../src/pdf/pdfLibProbe';
import { openPdf } from '../src/pdf/pdfjs';
import { enc, makePdf, rawPdf } from './fixtures/make';

const fixed: FontResolver = () => ({ bytesPerCode: 1, width: () => 500 });
const text = (b: Uint8Array) => new TextDecoder('latin1').decode(b);

/** Textos y orígenes que ve pdf.js. */
async function items(bytes: Uint8Array, page = 1) {
  const doc = await openPdf(bytes);
  const p = await doc.getPage(page);
  const tc = await p.getTextContent();
  const out = tc.items
    .filter((it) => 'str' in it && it.str.trim())
    .map((it) => ({ str: (it as { str: string }).str, x: (it as { transform: number[] }).transform[4], y: (it as { transform: number[] }).transform[5] }));
  await doc.destroy();
  return out;
}

describe('Tokenizador de contenido', () => {
  it('reconoce cadenas con escapes y paréntesis anidados, hex, arrays, diccionarios e imágenes en línea', () => {
    const src = enc('/P <</MCID 0>> BDC BT /F1 12 Tf (a\\(b\\) (c) \\101) Tj <48 69> Tj [(x) -250 (y)] TJ ET EMC\nBI /W 1 /H 1 ID \x00\xffEI\x00 EI\nq Q');
    const ops = parseContent(src);
    expect(ops.map((o) => o.op)).toEqual(['BDC', 'BT', 'Tf', 'Tj', 'Tj', 'TJ', 'ET', 'EMC', 'BI', 'q', 'Q']);
    const tj = ops[3].args[0];
    expect(tj.t === 'str' && text(tj.v)).toBe('a(b) (c) A');
    const hex = ops[4].args[0];
    expect(hex.t === 'str' && text(hex.v)).toBe('Hi');
    expect(text(src.subarray(ops[3].start, ops[3].end))).toBe('(a\\(b\\) (c) \\101) Tj');
  });

  it('sigue la posición del texto entre operaciones', () => {
    const shows = analyzeText(parseContent(enc('BT /F1 12 Tf 100 700 Td (Hola) Tj (Mundo) Tj 0 -20 Td [(Fin)] TJ ET')), fixed);
    expect(shows.map((s) => s.origin)).toEqual([
      [100, 700],
      [124, 700], // 4 glifos × 0,5 em × 12 pt
      [100, 680],
    ]);
    expect(shows[0].followedOnSameLine).toBe(true);
    expect(shows[1].followedOnSameLine).toBe(false);
  });

  it('respeta cm, Tm, Tc, Tz y q/Q', () => {
    const shows = analyzeText(parseContent(enc('q 2 0 0 2 10 10 cm BT /F1 10 Tf 1 0 0 1 5 5 Tm 1 Tc 50 Tz (ab) Tj (c) Tj ET Q BT /F1 10 Tf (z) Tj ET')), fixed);
    // origen: (5,5)×2 + 10 = (20,20). avance de "ab": 2×(5+1)×0,5 = 6 → ×2 (cm) = 12
    expect(shows[0].origin).toEqual([20, 20]);
    expect(shows[1].origin).toEqual([32, 20]);
    expect(shows[2].origin).toEqual([0, 0]);
  });
});

describe('Eliminación de texto', () => {
  it('quita el texto de la caja y conserva la posición del texto siguiente', () => {
    const src = enc('BT /F1 12 Tf 100 700 Td (Hola) Tj (Mundo) Tj ET');
    const res = removeTextInBoxes(src, [[98, 697, 123, 710]], fixed);
    expect(res.perBox[0]).toEqual({ removed: 1, complete: true });
    const out = text(res.bytes);
    expect(out).not.toContain('Hola');
    expect(out).toContain('[-2000] TJ');
    expect(analyzeText(parseContent(res.bytes), fixed).map((s) => s.origin)[1]).toEqual([124, 700]);
  });

  it('no toca texto que sale de la caja (se tapará en su lugar)', () => {
    const res = removeTextInBoxes(enc('BT /F1 12 Tf 100 700 Td (Hola Mundo largo) Tj ET'), [[98, 697, 120, 710]], fixed);
    expect(res.perBox[0].complete).toBe(false);
    expect(text(res.bytes)).toContain('Hola Mundo largo');
  });

  it('sin anchos conocidos solo elimina si nada depende del avance', () => {
    const unknown: FontResolver = () => null;
    const alone = removeTextInBoxes(enc('BT /F1 12 Tf 100 700 Td (Hola) Tj 0 -20 Td (Otra) Tj ET'), [[98, 697, 130, 710]], unknown);
    expect(alone.perBox[0].complete).toBe(true);
    expect(text(alone.bytes)).not.toContain('Hola');
    const chained = removeTextInBoxes(enc('BT /F1 12 Tf 100 700 Td (Hola) Tj (Mundo) Tj ET'), [[98, 697, 110, 710]], unknown);
    expect(chained.perBox[0].complete).toBe(false);
  });

  it('elimina texto real de un PDF con fuente /Widths sin mover el resto de la línea', async () => {
    const widths = Array.from({ length: 95 }, () => 600).join(' ');
    const pdf = rawPdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 400] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
      '<< /Length 60 >>\nstream\nBT /F1 20 Tf 50 300 Td (Viejo) Tj ( resto) Tj ET\nendstream',
      `<< /Type /Font /Subtype /Type1 /BaseFont /Courier /FirstChar 32 /LastChar 126 /Widths [${widths}] >>`,
    ]);
    const plan: EditPlan = { pages: [{ pageIndex: 0, removals: [{ id: 'e1', box: [50, 295, 110, 318] }], ops: [] }] };
    const { bytes, report } = await applyEdits(pdf, plan);
    expect(report.textMethods.e1).toBe('removed');
    const after = await items(bytes);
    expect(after.map((i) => i.str).join('')).not.toContain('Viejo');
    // " resto" empieza en 50 + 5 glifos × 0,6 em × 20 pt = 110; la «r» tras el espacio, en 122.
    expect([110, 122]).toContain(Math.round(after.find((i) => i.str.includes('resto'))!.x));
  });
});

const frame = (x: number, y: number, w: number, h: number, angle = 0): Frame => ({ x, y, w, h, angle });
const PNG_1PX = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='),
  (c) => c.charCodeAt(0),
);

describe('Aplicar y verificar ediciones', () => {
  it('reemplaza texto, añade texto, imagen, forma y capa OCR, y lo verifica', async () => {
    const src = await makePdf(2, 'Informe'); // "Informe 1" en (50, 762) tamaño 24
    const plan: EditPlan = {
      pages: [
        {
          pageIndex: 0,
          removals: [{ id: 't1', box: [45, 755, 170, 785] }],
          ops: [
            { kind: 'cover', frame: frame(45, 755, 125, 30), color: '#ffffff', fallbackFor: 't1' },
            { kind: 'text', id: 't1', frame: frame(50, 755, 200, 28.8), lines: ['Reporte año'], style: { family: 'Helvetica', size: 24, bold: false, italic: false, color: '#112233', align: 'left' } },
            { kind: 'text', id: 'n1', frame: frame(50, 500, 300, 28.8), lines: ['Firma: Ñandú', 'Segunda línea'], style: { family: 'Times', size: 12, bold: true, italic: true, color: '#000000', align: 'center' } },
            { kind: 'image', id: 'i1', frame: frame(300, 300, 80, 80), bytes: PNG_1PX, mime: 'image/png', opacity: 1 },
            { kind: 'rect', id: 'h1', frame: frame(40, 400, 200, 20), fill: '#ffeb3b', opacity: 0.4, multiply: true },
            { kind: 'ocrText', id: 'o1', words: [{ text: 'Escaneado', frame: frame(60, 200, 90, 14) }] },
          ],
        },
      ],
    };
    const { bytes, report } = await applyEdits(src, plan);
    expect(report.textMethods.t1).toBe('removed');
    expect(report.replacedChars).toEqual([]);
    const v = await verifyEditedPdf(
      src,
      bytes,
      {
        editedPages: [0],
        mustContain: { 0: ['Reporte año', 'Firma: Ñandú', 'Segunda línea', 'Escaneado'] },
        removed: { 0: ['Informe 1'] },
        imagesAdded: { 0: 1 },
      },
      probeWithPdfLib,
    );
    expect(v.issues).toEqual([]);
    expect(v.ok).toBe(true);
  });

  it('la verificación detecta un texto que no llegó al resultado', async () => {
    const src = await makePdf(1);
    const { bytes } = await applyEdits(src, { pages: [{ pageIndex: 0, removals: [], ops: [] }] });
    const v = await verifyEditedPdf(src, bytes, { editedPages: [0], mustContain: { 0: ['No existe'] }, removed: {}, imagesAdded: {} }, probeWithPdfLib);
    expect(v.ok).toBe(false);
  });

  it('la verificación detecta cambios en páginas no editadas', async () => {
    const src = await makePdf(2);
    const doc = await PDFDocument.load(src);
    const f = await doc.embedFont(StandardFonts.Helvetica);
    doc.getPage(1).drawText('intruso', { x: 10, y: 10, size: 10, font: f });
    const v = await verifyEditedPdf(src, await doc.save(), { editedPages: [0], mustContain: {}, removed: {}, imagesAdded: {} }, probeWithPdfLib);
    expect(v.ok).toBe(false);
  });

  it('escribe derecho en una página girada', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([400, 600]).setRotation(degrees(90));
    const src = await doc.save();
    // Página girada 90°: vista 600×400. Esquina inferior izquierda vista (10, 390) → PDF (10, 10), ángulo 90.
    const { bytes } = await applyEdits(src, {
      pages: [{ pageIndex: 0, removals: [], ops: [{ kind: 'text', id: 'r', frame: frame(10, 10, 200, 14.4, 90), lines: ['Girado'], style: { family: 'Courier', size: 12, bold: false, italic: false, color: '#000000', align: 'left' } }] }],
    });
    const v = await verifyEditedPdf(src, bytes, { editedPages: [0], mustContain: { 0: ['Girado'] }, removed: {}, imagesAdded: {} }, probeWithPdfLib);
    expect(v.ok).toBe(true);
  });
});

describe('detección de texto ilegible', () => {
  it('distingue texto normal de glifos sin mapa Unicode', async () => {
    const { looksGarbled } = await import('../src/editor/textBlocks');
    expect(looksGarbled('Estimado señor García: 12.450,00 €')).toBe(false);
    expect(looksGarbled('\u0003\u0011\u0014\u0005 \u0007\u0012')).toBe(true);
    expect(looksGarbled('abc')).toBe(true);
    expect(looksGarbled('')).toBe(false);
  });
});
