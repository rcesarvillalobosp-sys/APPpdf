import type { EditObj } from './editorState';
import type { EditExpectations } from './verify';
import type { DrawOp, EditPlan, EditReport, Frame, PagePlan } from './plan';
import type { Rect, Viewport } from './textBlocks';

/** Marco PDF de un rectángulo de vista (sirve para páginas giradas). */
export function frameOf(vp: Viewport, r: Rect): Frame {
  const [ox, oy] = vp.convertToPdfPoint(r.x, r.y + r.h);
  const [ex, ey] = vp.convertToPdfPoint(r.x + r.w, r.y + r.h);
  const angle = (Math.atan2(ey - oy, ex - ox) * 180) / Math.PI;
  return { x: ox, y: oy, w: r.w, h: r.h, angle: Math.round(angle * 1000) / 1000 };
}

const pad = (r: Rect, p: number): Rect => ({ x: r.x - p, y: r.y - p, w: r.w + 2 * p, h: r.h + 2 * p });

/** ¿Cambió una edición de texto respecto al original? */
export function isChanged(o: EditObj): boolean {
  if (o.kind !== 'textEdit') return true;
  const i = o.initial;
  return (
    o.text !== i.text ||
    JSON.stringify(o.style) !== JSON.stringify(i.style) ||
    Math.abs(o.x - i.x) > 0.5 ||
    Math.abs(o.y - i.y) > 0.5
  );
}

export function buildPlan(objects: EditObj[], viewports: Map<number, Viewport>): EditPlan {
  const pages = new Map<number, PagePlan>();
  const get = (i: number) => {
    let p = pages.get(i);
    if (!p) pages.set(i, (p = { pageIndex: i, removals: [], ops: [] }));
    return p;
  };
  // Primero los tapados de texto reemplazado; después el resto en orden de capas.
  const ordered = [...objects.filter((o) => o.kind === 'textEdit'), ...objects.filter((o) => o.kind !== 'textEdit')];
  const covers: DrawOp[][] = [];
  for (const o of ordered) {
    const vp = viewports.get(o.page);
    if (!vp) continue;
    const plan = get(o.page);
    switch (o.kind) {
      case 'textEdit': {
        if (!isChanged(o)) break;
        const removable = o.block.source === 'pdf' && o.block.pdfBox;
        if (removable) plan.removals.push({ id: o.id, box: o.block.pdfBox! });
        (covers[o.page] ??= []).push({
          kind: 'cover',
          frame: frameOf(vp, pad(o.block.view, 1)),
          color: o.coverColor,
          fallbackFor: removable ? o.id : undefined,
        });
        if (o.text.trim()) plan.ops.push({ kind: 'text', id: o.id, frame: frameOf(vp, o), lines: o.text.split('\n'), style: o.style });
        break;
      }
      case 'text':
        if (o.text.trim()) plan.ops.push({ kind: 'text', id: o.id, frame: frameOf(vp, o), lines: o.text.split('\n'), style: o.style });
        break;
      case 'image':
        plan.ops.push({ kind: 'image', id: o.id, frame: frameOf(vp, o), bytes: o.bytes, mime: o.mime, opacity: o.opacity });
        break;
      case 'shape':
        plan.ops.push(
          o.shape === 'box'
            ? { kind: 'rect', id: o.id, frame: frameOf(vp, o), stroke: o.color, strokeWidth: 2, opacity: o.opacity }
            : o.shape === 'highlight'
              ? { kind: 'rect', id: o.id, frame: frameOf(vp, o), fill: o.color, opacity: o.opacity, multiply: true }
              : { kind: 'rect', id: o.id, frame: frameOf(vp, o), fill: o.color, opacity: 1 },
        );
        break;
      case 'ocrLayer': {
        // Las palabras bajo un texto editado no deben seguir en la capa buscable.
        const edited = objects
          .filter((e): e is Extract<EditObj, { kind: 'textEdit' }> => e.kind === 'textEdit' && e.page === o.page && isChanged(e))
          .map((e) => e.block.view);
        const inside = (w: Rect) =>
          edited.some((b) => {
            const cx = w.x + w.w / 2;
            const cy = w.y + w.h / 2;
            return cx >= b.x && cx <= b.x + b.w && cy >= b.y && cy <= b.y + b.h;
          });
        const words = o.words.filter((w) => !inside(w));
        if (words.length) plan.ops.push({ kind: 'ocrText', id: o.id, words: words.map((w) => ({ text: w.text, frame: frameOf(vp, w) })) });
        break;
      }
    }
  }
  for (const [i, p] of pages) p.ops.unshift(...(covers[i] ?? []));
  return { pages: [...pages.values()].filter((p) => p.ops.length || p.removals.length).sort((a, b) => a.pageIndex - b.pageIndex) };
}

/** Lo que la verificación debe encontrar en el resultado. */
export function expectationsFor(objects: EditObj[], plan: EditPlan, report: EditReport): EditExpectations {
  const fix = (s: string) => {
    let out = s;
    for (const ch of report.replacedChars) out = out.split(ch).join('?');
    return out;
  };
  const exp: EditExpectations = { editedPages: plan.pages.map((p) => p.pageIndex), mustContain: {}, removed: {}, imagesAdded: {} };
  const planned = new Set(plan.pages.flatMap((p) => p.ops.map((o) => ('id' in o ? o.id : '')).concat(p.removals.map((r) => r.id))));
  for (const o of objects) {
    if (!planned.has(o.id)) continue;
    if (o.kind === 'text' || o.kind === 'textEdit') {
      (exp.mustContain[o.page] ??= []).push(...o.text.split('\n').filter((l) => l.trim()).map(fix));
      if (o.kind === 'textEdit' && report.textMethods[o.id] === 'removed' && !o.text.includes(o.block.text)) {
        (exp.removed[o.page] ??= []).push(o.block.text);
      }
    } else if (o.kind === 'image') {
      exp.imagesAdded[o.page] = (exp.imagesAdded[o.page] ?? 0) + 1;
    } else if (o.kind === 'ocrLayer') {
      const op = plan.pages.flatMap((p) => p.ops).find((x) => x.kind === 'ocrText' && x.id === o.id);
      if (op?.kind === 'ocrText') (exp.mustContain[o.page] ??= []).push(...op.words.slice(0, 5).map((w) => fix(w.text)));
    }
  }
  return exp;
}
