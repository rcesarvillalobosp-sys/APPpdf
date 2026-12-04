import { useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react';
import { IconAlert, IconArrowLeft, IconArrowRight, IconDownload, IconEditText, IconEraser, IconHighlight, IconImage, IconPen, IconPointer, IconRedo, IconScan, IconSquare, IconTrash, IconType, IconUndo, IconX, IconZoomIn, IconZoomOut } from '../components/Icons';
import { IssueList, TechnicalDetails, VerifiedBadge } from '../components/Integrity';
import { PageThumb } from '../components/PageThumb';
import type { OutputVerification } from '../integrity/OutputIntegrityValidator';
import { makeUrl, triggerDownload } from '../lib/download';
import { openPdf, type PdfDoc } from '../pdf/pdfjs';
import { processor } from '../workers/client';
import { buildPlan, expectationsFor, isChanged } from './buildPlan';
import {
  caretIndex,
  cssFont,
  editorReducer,
  emptyModel,
  measureText,
  newId,
  type EditObj,
  type ImageObj,
  type ShapeObj,
  type TextEditObj,
  type TextObj,
} from './editorState';
import { recognize, recognizeLine } from './ocr';
import { BASELINE, LINE_HEIGHT, type EditReport, type TextStyle } from './plan';
import { SignaturePad } from './SignaturePad';
import { extractTextBlocks, ocrBlocks, type Rect, type TextBlock, type Viewport } from './textBlocks';
import { verifyEditedPdf } from './verify';

type Tool = 'select' | 'edittext' | 'text' | 'highlight' | 'whiteout' | 'box';

interface Props {
  docId: string;
  name: string;
  bytes: Uint8Array;
  onClose: () => void;
  onUseResult: (bytes: Uint8Array, name: string) => void;
}

interface SaveResult {
  bytes?: Uint8Array;
  url?: string;
  verification?: OutputVerification;
  report?: EditReport;
  error?: string;
  edits: number;
}

const DEFAULT_STYLE: TextStyle = { family: 'Helvetica', size: 14, bold: false, italic: false, color: '#000000', align: 'left' };
const OCR_SCALE = 2.5;

const toHex = (r: number, g: number, b: number) => `#${[r, g, b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;

/** Color del fondo (borde del área) y del texto (píxeles más distintos al fondo). */
function sampleColors(canvas: HTMLCanvasElement | null, rect: Rect, scale: number): { text: string; bg: string } {
  const fallback = { text: '#000000', bg: '#ffffff' };
  const ctx = canvas?.getContext('2d', { willReadFrequently: true });
  if (!canvas || !ctx) return fallback;
  const x = Math.max(0, Math.floor(rect.x * scale));
  const y = Math.max(0, Math.floor(rect.y * scale));
  const w = Math.min(canvas.width - x, Math.ceil(rect.w * scale));
  const h = Math.min(canvas.height - y, Math.ceil(rect.h * scale));
  if (w < 2 || h < 2) return fallback;
  const d = ctx.getImageData(x, y, w, h).data;
  const buckets = new Map<number, { n: number; r: number; g: number; b: number }>();
  const addBorder = (px: number, py: number) => {
    const i = (py * w + px) * 4;
    const key = ((d[i] >> 4) << 8) | ((d[i + 1] >> 4) << 4) | (d[i + 2] >> 4);
    const s = buckets.get(key) ?? { n: 0, r: 0, g: 0, b: 0 };
    s.n++, (s.r += d[i]), (s.g += d[i + 1]), (s.b += d[i + 2]);
    buckets.set(key, s);
  };
  for (let px = 0; px < w; px++) addBorder(px, 0), addBorder(px, h - 1);
  for (let py = 0; py < h; py++) addBorder(0, py), addBorder(w - 1, py);
  const top = [...buckets.values()].sort((a, b) => b.n - a.n)[0];
  const bg = [top.r / top.n, top.g / top.n, top.b / top.n];
  let max = 0;
  const dist = new Float32Array(w * h);
  for (let k = 0; k < w * h; k++) {
    const i = k * 4;
    dist[k] = Math.hypot(d[i] - bg[0], d[i + 1] - bg[1], d[i + 2] - bg[2]);
    if (dist[k] > max) max = dist[k];
  }
  const bgHex = toHex(bg[0], bg[1], bg[2]);
  if (max < 40) return { text: '#000000', bg: bgHex };
  let n = 0, r = 0, g = 0, b = 0;
  for (let k = 0; k < w * h; k++) {
    if (dist[k] < max * 0.7) continue;
    const i = k * 4;
    n++, (r += d[i]), (g += d[i + 1]), (b += d[i + 2]);
  }
  const t = [r / n, g / n, b / n];
  const text = t.every((v) => v < 70) ? '#000000' : toHex(t[0], t[1], t[2]);
  return { text, bg: bgHex };
}

async function readImage(file: File): Promise<{ bytes: Uint8Array; mime: 'image/png' | 'image/jpeg'; w: number; h: number; url: string }> {
  const bitmap = await createImageBitmap(file);
  const w = bitmap.width;
  const h = bitmap.height;
  let blob: Blob = file;
  let mime: 'image/png' | 'image/jpeg' = file.type === 'image/jpeg' ? 'image/jpeg' : 'image/png';
  if (file.type !== 'image/png' && file.type !== 'image/jpeg') {
    // WebP, GIF, BMP, SVG…: se convierten a PNG en el navegador.
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    c.getContext('2d')!.drawImage(bitmap, 0, 0);
    blob = (await new Promise<Blob | null>((r) => c.toBlob(r, 'image/png'))) ?? file;
    mime = 'image/png';
  }
  bitmap.close();
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return { bytes, mime, w, h, url: URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime })) };
}

export function EditorView({ docId, name, bytes, onClose, onUseResult }: Props) {
  const [pdf, setPdf] = useState<PdfDoc | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const viewports = useRef(new Map<number, Viewport>());
  const [pageIndex, setPageIndex] = useState(0);
  const [vp, setVp] = useState<Viewport | null>(null);
  const [zoom, setZoom] = useState(1);
  const [tool, setTool] = useState<Tool>('edittext');
  const [blocks, setBlocks] = useState<Record<number, TextBlock[]>>({});
  const [model, dispatch] = useReducer(editorReducer, emptyModel);
  const [ocr, setOcr] = useState<{ running: boolean; progress: number; label: string; message?: string }>({ running: false, progress: 0, label: '' });
  const [ocrMenu, setOcrMenu] = useState(false);
  const [searchable, setSearchable] = useState(true);
  const [signature, setSignature] = useState(false);
  const [saving, setSaving] = useState<string | null>(null);
  const [result, setResult] = useState<SaveResult | null>(null);
  const [draft, setDraft] = useState<Rect | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const renderTask = useRef<{ cancel(): void } | null>(null);
  const zoomFitted = useRef(false);
  const caretRef = useRef<number | null>(null);
  const modelRef = useRef(model);
  modelRef.current = model;
  const dpr = Math.min(2, window.devicePixelRatio || 1);

  // ── Carga del documento ──────────────────────────────────────────────
  useEffect(() => {
    let alive = true;
    let doc: PdfDoc | null = null;
    openPdf(bytes, { stopAtErrors: false }).then(
      (d) => {
        doc = d;
        if (alive) setPdf(d);
        else void d.destroy();
      },
      (e) => alive && setLoadError(String(e?.message ?? e)),
    );
    return () => {
      alive = false;
      void doc?.destroy();
    };
  }, [bytes]);

  // ── Render de la página actual + extracción de bloques de texto ─────
  useEffect(() => {
    if (!pdf) return;
    let alive = true;
    (async () => {
      const page = await pdf.getPage(pageIndex + 1);
      const v1 = page.getViewport({ scale: 1 }) as unknown as Viewport;
      viewports.current.set(pageIndex, v1);
      if (!zoomFitted.current && scrollRef.current) {
        zoomFitted.current = true;
        const avail = scrollRef.current.clientWidth - 32;
        const z = Math.max(0.4, Math.min(1.6, avail / v1.width));
        if (Math.abs(z - zoom) > 0.01) {
          setVp(v1);
          setZoom(Math.round(z * 100) / 100);
          return;
        }
      }
      if (!alive) return;
      setVp(v1);
      const canvas = canvasRef.current;
      if (!canvas) return;
      const view = page.getViewport({ scale: zoom * dpr });
      renderTask.current?.cancel();
      canvas.width = Math.ceil(view.width);
      canvas.height = Math.ceil(view.height);
      canvas.style.width = `${v1.width * zoom}px`;
      canvas.style.height = `${v1.height * zoom}px`;
      const task = page.render({ canvas, viewport: view });
      renderTask.current = task;
      try {
        await task.promise;
      } catch {
        return; // render cancelado
      }
      if (!alive) return;
      if (!blocks[pageIndex]) {
        const found = await extractTextBlocks(pdf, pageIndex, v1);
        if (alive) setBlocks((b) => (b[pageIndex] ? b : { ...b, [pageIndex]: found }));
      }
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pdf, pageIndex, zoom]);

  const pageBlocks = blocks[pageIndex];
  const pageObjects = model.objects.filter((o) => o.page === pageIndex);
  const selected = model.objects.find((o) => o.id === model.selected) ?? null;
  const editedBlockIds = useMemo(
    () => new Set(model.objects.filter((o): o is TextEditObj => o.kind === 'textEdit').map((o) => o.block.id)),
    [model.objects],
  );
  const pagesWithEdits = useMemo(() => new Set(model.objects.filter(isChanged).map((o) => o.page)), [model.objects]);
  const changeCount = model.objects.filter(isChanged).length;

  // ── Atajos de teclado ────────────────────────────────────────────────
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const m = modelRef.current;
      const typing = (e.target as HTMLElement)?.closest('input, textarea, select, [contenteditable]');
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !typing) {
        e.preventDefault();
        dispatch({ type: e.shiftKey ? 'redo' : 'undo' });
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y' && !typing) {
        e.preventDefault();
        dispatch({ type: 'redo' });
        return;
      }
      if (typing) {
        if (e.key === 'Escape') dispatch({ type: 'stopEditing' });
        return;
      }
      const sel = m.objects.find((o) => o.id === m.selected);
      if (!sel) return;
      if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        dispatch({ type: 'remove', id: sel.id });
      } else if (e.key.startsWith('Arrow')) {
        e.preventDefault();
        const step = e.shiftKey ? 10 : 1;
        const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
        const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
        dispatch({ type: 'update', id: sel.id, patch: { x: sel.x + dx, y: sel.y + dy }, checkpoint: true });
      } else if (e.key === 'Escape') dispatch({ type: 'select', id: null });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // ── Creación de objetos ──────────────────────────────────────────────
  const scale = zoom * dpr;
  /** OCR de una zona de la página (para texto cuyo PDF no dice qué letra es cada glifo). */
  const ocrRegion = async (pi: number, r: Rect): Promise<string> => {
    if (!pdf) return '';
    const page = await pdf.getPage(pi + 1);
    const k = Math.max(3, 40 / Math.max(4, r.h)); // al menos ~40 px de alto por línea
    const pad = 3;
    const view = page.getViewport({ scale: k, offsetX: -(r.x - pad) * k, offsetY: -(r.y - pad) * k });
    const c = document.createElement('canvas');
    c.width = Math.ceil((r.w + 2 * pad) * k);
    c.height = Math.ceil((r.h + 2 * pad) * k);
    const g = c.getContext('2d')!;
    g.fillStyle = '#fff';
    g.fillRect(0, 0, c.width, c.height);
    await page.render({ canvas: c, viewport: view }).promise;
    const text = await recognizeLine(c, (p, status) =>
      setOcr({ running: true, progress: status.startsWith('recognizing') ? p : 0, label: 'Reconociendo las letras' }),
    );
    c.width = c.height = 0;
    setOcr({ running: false, progress: 1, label: '' });
    return text;
  };

  const startTextEdit = async (b: TextBlock, click?: { x: number; y: number }) => {
    const existing = model.objects.find((o) => o.kind === 'textEdit' && o.block.id === b.id);
    if (existing) return dispatch({ type: 'select', id: existing.id, edit: true });
    const colors = sampleColors(canvasRef.current, b.view, scale);
    const style: TextStyle = { family: b.family, size: b.size, bold: b.bold, italic: b.italic, color: colors.text, align: 'left' };
    const x = b.view.x;
    const y = b.baselineY - BASELINE[b.family] * b.size;
    let text = b.text;
    if (b.garbled) {
      // El PDF no permite leer estas letras: se reconocen con OCR a partir de la imagen.
      try {
        text = (await ocrRegion(pageIndex, b.view)) || b.text;
      } catch (e) {
        setOcr({ running: false, progress: 0, label: '', message: `No se pudieron reconocer las letras: ${(e as Error).message}` });
      }
      caretRef.current = text.length;
    } else {
      caretRef.current = click ? caretIndex(text, style, click.x - x, click.y - y) : text.length;
    }
    const size = measureText(text, style);
    const obj: TextEditObj = {
      kind: 'textEdit',
      id: newId('te'),
      page: pageIndex,
      x,
      y,
      ...size,
      block: b,
      coverColor: colors.bg,
      text,
      style,
      initial: { text: b.text, style, x, y },
    };
    dispatch({ type: 'add', obj, edit: true });
  };

  /** Vuelve a leer con OCR las letras de un texto del documento. */
  const reOcr = async (o: TextEditObj) => {
    try {
      const text = await ocrRegion(o.page, o.block.view);
      if (text) dispatch({ type: 'update', id: o.id, patch: { text, ...measureText(text, o.style) } as Partial<EditObj>, checkpoint: true });
    } catch (e) {
      setOcr({ running: false, progress: 0, label: '', message: `No se pudieron reconocer las letras: ${(e as Error).message}` });
    }
  };

  const addText = (x: number, y: number) => {
    const style = { ...DEFAULT_STYLE };
    const text = 'Escribe aquí';
    const obj: TextObj = { kind: 'text', id: newId('t'), page: pageIndex, x, y, ...measureText(text, style), text, style };
    dispatch({ type: 'add', obj, edit: true });
    setTool('select');
  };

  const addImage = (url: string, data: Uint8Array, mime: 'image/png' | 'image/jpeg', w: number, h: number, label: string, maxFrac = 0.45) => {
    if (!vp) return;
    const k = Math.min(1, (vp.width * maxFrac) / w, (vp.height * maxFrac) / h);
    const iw = w * k;
    const ih = h * k;
    const obj: ImageObj = {
      kind: 'image',
      id: newId('i'),
      page: pageIndex,
      x: (vp.width - iw) / 2,
      y: (vp.height - ih) / 2,
      w: iw,
      h: ih,
      url,
      bytes: data,
      mime,
      opacity: 1,
      label,
    };
    dispatch({ type: 'add', obj });
    setTool('select');
  };

  // ── OCR ──────────────────────────────────────────────────────────────
  const runOcr = async (all: boolean) => {
    if (!pdf) return;
    setOcrMenu(false);
    const targets = all ? Array.from({ length: pdf.numPages }, (_, i) => i) : [pageIndex];
    let found = 0;
    try {
      for (let t = 0; t < targets.length; t++) {
        const pi = targets[t];
        const label = targets.length > 1 ? `Página ${pi + 1} de ${pdf.numPages}` : 'Reconociendo texto';
        setOcr({ running: true, progress: 0, label });
        const page = await pdf.getPage(pi + 1);
        const v1 = page.getViewport({ scale: 1 }) as unknown as Viewport;
        viewports.current.set(pi, v1);
        const view = page.getViewport({ scale: OCR_SCALE });
        const c = document.createElement('canvas');
        c.width = Math.ceil(view.width);
        c.height = Math.ceil(view.height);
        await page.render({ canvas: c, viewport: view }).promise;
        const lines = await recognize(c, (p, status) =>
          setOcr({ running: true, progress: (t + (status.startsWith('recognizing') ? p : 0)) / targets.length, label }),
        );
        c.width = c.height = 0;
        const existing = blocks[pi] ?? (await extractTextBlocks(pdf, pi, v1));
        const fresh = ocrBlocks(lines, pi, OCR_SCALE).filter(
          (o) => !existing.some((e) => e.source === 'pdf' && overlap(e.view, o.view) > 0.5),
        );
        found += fresh.length;
        setBlocks((b) => ({ ...b, [pi]: [...existing.filter((e) => e.source === 'pdf'), ...fresh] }));
        const hasTextLayer = existing.some((e) => e.source === 'pdf');
        if (searchable && !hasTextLayer && lines.length) {
          const words = lines.flatMap((l) =>
            l.words.map((w) => ({
              text: w.text,
              x: w.bbox.x0 / OCR_SCALE,
              y: w.bbox.y0 / OCR_SCALE,
              w: (w.bbox.x1 - w.bbox.x0) / OCR_SCALE,
              h: (w.bbox.y1 - w.bbox.y0) / OCR_SCALE,
            })),
          );
          const prev = modelRef.current.objects.find((o) => o.kind === 'ocrLayer' && o.page === pi);
          if (prev) dispatch({ type: 'remove', id: prev.id });
          dispatch({ type: 'add', obj: { kind: 'ocrLayer', id: newId('ocr'), page: pi, x: 0, y: 0, w: v1.width, h: v1.height, words } });
          dispatch({ type: 'select', id: null });
        }
      }
      setOcr({
        running: false,
        progress: 1,
        label: '',
        message: found
          ? `Se reconocieron ${found} línea(s) de texto. Haz clic en cualquiera para editarla.${searchable ? ' El PDF será buscable al guardarlo.' : ''}`
          : 'No se encontró texto nuevo que reconocer.',
      });
      setTool('edittext');
    } catch (e) {
      setOcr({ running: false, progress: 0, label: '', message: `No se pudo reconocer el texto: ${(e as Error).message}` });
    }
  };

  // ── Guardar y verificar ──────────────────────────────────────────────
  const save = async () => {
    dispatch({ type: 'stopEditing' });
    const objects = modelRef.current.objects;
    const plan = buildPlan(objects, viewports.current);
    if (!plan.pages.length) {
      setResult({ error: 'Todavía no has hecho ningún cambio.', edits: 0 });
      return;
    }
    try {
      setSaving('Aplicando cambios…');
      const { bytes: out, report } = await processor.edit(bytes, plan);
      setSaving('Verificando el PDF editado…');
      const exp = expectationsFor(objects, plan, report);
      const verification = await verifyEditedPdf(bytes, out, exp, processor.probe);
      setResult({
        bytes: out,
        url: verification.ok ? makeUrl(out, 'application/pdf') : undefined,
        verification,
        report,
        edits: objects.filter(isChanged).length,
      });
    } catch (e) {
      setResult({ error: `No se pudo guardar: ${(e as Error).message}`, edits: 0 });
    } finally {
      setSaving(null);
    }
  };

  const editedName = name.replace(/\.pdf$/i, '') + '-editado.pdf';

  // ── Interacción con la página ────────────────────────────────────────
  const toView = (e: { clientX: number; clientY: number }) => {
    const r = stageRef.current!.getBoundingClientRect();
    return { x: (e.clientX - r.left) / zoom, y: (e.clientY - r.top) / zoom };
  };

  const onStagePointerDown = (e: React.PointerEvent) => {
    if (e.target !== e.currentTarget && !(e.target as HTMLElement).dataset.stage) return;
    const p = toView(e);
    if (tool === 'text') return addText(p.x, p.y);
    if (tool === 'highlight' || tool === 'whiteout' || tool === 'box') {
      (e.currentTarget as Element).setPointerCapture(e.pointerId);
      setDraft({ x: p.x, y: p.y, w: 0, h: 0 });
      return;
    }
    dispatch({ type: 'select', id: null });
  };
  const onStagePointerMove = (e: React.PointerEvent) => {
    if (!draft) return;
    const p = toView(e);
    setDraft((d) => d && { ...d, w: p.x - d.x, h: p.y - d.y });
  };
  const onStagePointerUp = () => {
    if (!draft) return;
    const r = { x: Math.min(draft.x, draft.x + draft.w), y: Math.min(draft.y, draft.y + draft.h), w: Math.abs(draft.w), h: Math.abs(draft.h) };
    setDraft(null);
    if (r.w < 3 || r.h < 3) return;
    const shape = tool as ShapeObj['shape'];
    let color = shape === 'highlight' ? '#facc15' : shape === 'box' ? '#dc2626' : '#ffffff';
    if (shape === 'whiteout') color = sampleColors(canvasRef.current, { x: r.x - 3, y: r.y - 3, w: r.w + 6, h: r.h + 6 }, scale).bg;
    const obj: ShapeObj = { kind: 'shape', id: newId('s'), page: pageIndex, ...r, shape, color, opacity: shape === 'highlight' ? 0.4 : 1 };
    dispatch({ type: 'add', obj });
  };

  /** Arrastrar (mover) o redimensionar un objeto. */
  const beginDrag = (e: React.PointerEvent, o: EditObj, mode: 'move' | 'resize') => {
    e.stopPropagation();
    if (model.editing === o.id && mode === 'move') return;
    dispatch({ type: 'select', id: o.id });
    const start = toView(e);
    const orig = { ...o };
    let moved = false;
    const el = e.currentTarget as Element;
    el.setPointerCapture(e.pointerId);
    const onMove = (ev: PointerEvent) => {
      const p = toView(ev);
      const dx = p.x - start.x;
      const dy = p.y - start.y;
      if (!moved && Math.hypot(dx, dy) < 2 / zoom) return;
      if (!moved) dispatch({ type: 'checkpoint' });
      moved = true;
      if (mode === 'move') {
        dispatch({ type: 'update', id: o.id, patch: { x: orig.x + dx, y: orig.y + dy } });
      } else if (o.kind === 'text' || o.kind === 'textEdit') {
        const k = Math.max(0.2, (orig.w + dx) / orig.w);
        const style = { ...o.style, size: Math.max(4, Math.round(o.style.size * k * 2) / 2) };
        dispatch({ type: 'update', id: o.id, patch: { style, ...measureText(o.text, style) } as Partial<EditObj> });
      } else if (o.kind === 'image') {
        const w = Math.max(8, orig.w + dx);
        dispatch({ type: 'update', id: o.id, patch: { w, h: (w * orig.h) / orig.w } });
      } else {
        dispatch({ type: 'update', id: o.id, patch: { w: Math.max(4, orig.w + dx), h: Math.max(4, orig.h + dy) } });
      }
    };
    const onUp = () => {
      el.removeEventListener('pointermove', onMove as EventListener);
      el.removeEventListener('pointerup', onUp);
      if (!moved && mode === 'move' && (o.kind === 'text' || o.kind === 'textEdit')) {
        caretRef.current = caretIndex(o.text, o.style, start.x - o.x, start.y - o.y);
        dispatch({ type: 'select', id: o.id, edit: true });
      }
    };
    el.addEventListener('pointermove', onMove as EventListener);
    el.addEventListener('pointerup', onUp);
  };

  const updateText = (o: TextObj | TextEditObj, patch: { text?: string; style?: TextStyle }, checkpoint = false) => {
    const text = patch.text ?? o.text;
    const style = patch.style ?? o.style;
    dispatch({ type: 'update', id: o.id, patch: { text, style, ...measureText(text, style) } as Partial<EditObj>, checkpoint });
  };

  const numPages = pdf?.numPages ?? 0;
  const noText = pageBlocks && pageBlocks.length === 0;

  if (loadError) {
    return (
      <Shell onClose={onClose} title={name}>
        <p className="m-6 rounded-xl bg-red-50 p-4 text-red-700">No se pudo abrir el documento: {loadError}</p>
      </Shell>
    );
  }

  return (
    <Shell
      onClose={() => {
        if (changeCount === 0 || confirm('¿Salir del editor? Se perderán los cambios no guardados.')) onClose();
      }}
      title={name}
      actions={
        <button
          type="button"
          onClick={save}
          disabled={!!saving}
          className="rounded-xl bg-brand-600 px-4 py-2 text-sm font-semibold text-white shadow-sm hover:bg-brand-700 disabled:bg-slate-300"
        >
          {saving ? 'Guardando…' : `Guardar y verificar${changeCount ? ` (${changeCount})` : ''}`}
        </button>
      }
    >
      {/* Barra de herramientas */}
      <div className="flex items-center gap-1 overflow-x-auto border-b border-slate-200 bg-white px-2 py-1.5" role="toolbar" aria-label="Herramientas">
        <ToolBtn on={tool === 'select'} onClick={() => setTool('select')} label="Seleccionar y mover"><IconPointer width={18} height={18} /></ToolBtn>
        <ToolBtn on={tool === 'edittext'} onClick={() => setTool('edittext')} label="Editar texto existente" text="Editar texto"><IconEditText width={18} height={18} /></ToolBtn>
        <ToolBtn on={tool === 'text'} onClick={() => setTool('text')} label="Añadir texto" text="Texto"><IconType width={18} height={18} /></ToolBtn>
        <ToolBtn onClick={() => imageInput.current?.click()} label="Añadir imagen" text="Imagen"><IconImage width={18} height={18} /></ToolBtn>
        <ToolBtn onClick={() => setSignature(true)} label="Añadir firma" text="Firma"><IconPen width={18} height={18} /></ToolBtn>
        <ToolBtn on={tool === 'highlight'} onClick={() => setTool('highlight')} label="Resaltar"><IconHighlight width={18} height={18} /></ToolBtn>
        <ToolBtn on={tool === 'whiteout'} onClick={() => setTool('whiteout')} label="Tapar (corrector)"><IconEraser width={18} height={18} /></ToolBtn>
        <ToolBtn on={tool === 'box'} onClick={() => setTool('box')} label="Rectángulo"><IconSquare width={18} height={18} /></ToolBtn>
        <div className="relative">
          <ToolBtn on={ocrMenu} onClick={() => setOcrMenu((v) => !v)} label="Reconocer texto (OCR)" text="OCR"><IconScan width={18} height={18} /></ToolBtn>
          {ocrMenu && (
            <div className="absolute left-0 top-full z-30 mt-1 w-72 rounded-xl border border-slate-200 bg-white p-3 text-sm shadow-lg">
              <p className="font-semibold text-slate-900">Reconocer texto (OCR)</p>
              <p className="mt-1 text-xs text-slate-500">Para PDF escaneados o fotos de documentos. Español e inglés. Se hace en tu dispositivo.</p>
              <label className="mt-2 flex items-start gap-2 text-xs text-slate-700">
                <input type="checkbox" checked={searchable} onChange={(e) => setSearchable(e.target.checked)} className="mt-0.5 accent-brand-600" />
                Hacer el PDF buscable y seleccionable (añade una capa de texto invisible)
              </label>
              <div className="mt-3 flex gap-2">
                <button type="button" onClick={() => runOcr(false)} className="flex-1 rounded-lg bg-brand-600 px-3 py-2 font-semibold text-white hover:bg-brand-700">Esta página</button>
                <button type="button" onClick={() => runOcr(true)} className="flex-1 rounded-lg border border-slate-200 px-3 py-2 font-semibold text-slate-700 hover:bg-slate-50">Todo el PDF</button>
              </div>
            </div>
          )}
        </div>
        <span className="mx-1 h-6 w-px shrink-0 bg-slate-200" />
        <ToolBtn onClick={() => dispatch({ type: 'undo' })} disabled={!model.past.length} label="Deshacer (Ctrl+Z)"><IconUndo width={18} height={18} /></ToolBtn>
        <ToolBtn onClick={() => dispatch({ type: 'redo' })} disabled={!model.future.length} label="Rehacer (Ctrl+Y)"><IconRedo width={18} height={18} /></ToolBtn>
        <span className="mx-1 h-6 w-px shrink-0 bg-slate-200" />
        <ToolBtn onClick={() => setZoom((z) => Math.max(0.3, Math.round((z - 0.15) * 100) / 100))} label="Alejar"><IconZoomOut width={18} height={18} /></ToolBtn>
        <span className="w-12 shrink-0 text-center text-xs tabular-nums text-slate-600">{Math.round(zoom * 100)}%</span>
        <ToolBtn onClick={() => setZoom((z) => Math.min(4, Math.round((z + 0.15) * 100) / 100))} label="Acercar"><IconZoomIn width={18} height={18} /></ToolBtn>
        <input
          ref={imageInput}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif,image/bmp,image/svg+xml"
          className="hidden"
          onChange={async (e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (!f) return;
            try {
              const img = await readImage(f);
              addImage(img.url, img.bytes, img.mime, img.w, img.h, f.name);
            } catch {
              setOcr((o) => ({ ...o, message: 'No se pudo leer la imagen.' }));
            }
          }}
        />
      </div>

      <div className="flex min-h-0 flex-1">
        {/* Miniaturas */}
        <aside className="hidden w-32 shrink-0 overflow-y-auto border-r border-slate-200 bg-slate-50 p-2 md:block" aria-label="Páginas">
          {Array.from({ length: numPages }, (_, i) => (
            <button
              key={i}
              type="button"
              onClick={() => setPageIndex(i)}
              aria-current={i === pageIndex ? 'page' : undefined}
              className={`relative mb-2 block w-full rounded-lg p-1 ${i === pageIndex ? 'bg-white ring-2 ring-brand-500' : 'hover:bg-white'}`}
            >
              <PageThumb docId={docId} pageIndex={i} rotation={0} alt={`Página ${i + 1}`} />
              <span className="mt-1 block text-center text-xs text-slate-600">{i + 1}</span>
              {pagesWithEdits.has(i) && <span className="absolute right-1.5 top-1.5 h-2.5 w-2.5 rounded-full bg-brand-500" title="Página con cambios" />}
            </button>
          ))}
        </aside>

        {/* Lienzo */}
        <div ref={scrollRef} className="relative min-w-0 flex-1 overflow-auto bg-slate-200/70">
          {(ocr.running || ocr.message || noText) && (
            <div className="sticky left-0 top-0 z-20 p-3">
              {ocr.running ? (
                <div className="rounded-xl bg-white p-3 text-sm shadow" role="status">
                  <p className="font-medium text-slate-800">{ocr.label}… (la primera vez se descargan los modelos de idioma, ~5 MB)</p>
                  <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-slate-100">
                    <div className="h-full bg-brand-500 transition-all" style={{ width: `${Math.max(3, ocr.progress * 100)}%` }} />
                  </div>
                </div>
              ) : ocr.message ? (
                <div className="flex items-start gap-2 rounded-xl bg-white p-3 text-sm text-slate-700 shadow">
                  <span className="flex-1">{ocr.message}</span>
                  <button type="button" aria-label="Cerrar aviso" onClick={() => setOcr((o) => ({ ...o, message: undefined }))} className="text-slate-400 hover:text-slate-600"><IconX width={16} height={16} /></button>
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-2 rounded-xl bg-amber-50 p-3 text-sm text-amber-900 shadow">
                  <IconAlert width={16} height={16} />
                  <span className="flex-1">Esta página no tiene texto editable: parece una imagen o un escaneo.</span>
                  <button type="button" onClick={() => runOcr(false)} className="rounded-lg bg-amber-600 px-3 py-1.5 font-semibold text-white hover:bg-amber-700">Reconocer texto</button>
                </div>
              )}
            </div>
          )}

          <div className="flex min-h-full items-start justify-center p-4">
            <div
              ref={stageRef}
              className="relative bg-white shadow-lg"
              style={{ width: vp ? vp.width * zoom : 600, height: vp ? vp.height * zoom : 800, cursor: tool === 'text' ? 'text' : tool === 'select' || tool === 'edittext' ? 'default' : 'crosshair' }}
              onPointerDown={onStagePointerDown}
              onPointerMove={onStagePointerMove}
              onPointerUp={onStagePointerUp}
            >
              <canvas ref={canvasRef} className="pointer-events-none absolute inset-0 select-none" />
              <div data-stage="1" className="absolute inset-0" />

              {/* Bloques de texto editables */}
              {tool === 'edittext' &&
                pageBlocks?.filter((b) => !editedBlockIds.has(b.id)).map((b) => (
                  <button
                    key={b.id}
                    type="button"
                    title={b.source === 'ocr' ? 'Texto reconocido (OCR): clic para editar' : 'Clic para editar este texto'}
                    aria-label={`Editar texto: ${b.text}`}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => void startTextEdit(b, toView(e))}
                    className={`absolute cursor-text rounded-sm transition hover:bg-brand-500/10 hover:outline hover:outline-1 hover:outline-brand-500 ${b.source === 'ocr' ? 'outline outline-1 outline-dashed outline-sky-400/70' : ''}`}
                    style={{ left: b.view.x * zoom - 1, top: b.view.y * zoom - 1, width: b.view.w * zoom + 2, height: b.view.h * zoom + 2 }}
                  />
                ))}

              {/* Tapados del texto original reemplazado (vista previa) */}
              {pageObjects.map((o) =>
                o.kind === 'textEdit' && (isChanged(o) || model.editing === o.id) ? (
                  <div
                    key={`cover-${o.id}`}
                    className="pointer-events-none absolute"
                    style={{ left: (o.block.view.x - 1) * zoom, top: (o.block.view.y - 1) * zoom, width: (o.block.view.w + 2) * zoom, height: (o.block.view.h + 2) * zoom, background: o.coverColor }}
                  />
                ) : null,
              )}

              {/* Objetos */}
              {pageObjects.map((o) => (
                <ObjectView
                  key={o.id}
                  o={o}
                  zoom={zoom}
                  selected={o.id === model.selected}
                  editing={o.id === model.editing}
                  onPointerDown={(e) => beginDrag(e, o, 'move')}
                  onResize={(e) => beginDrag(e, o, 'resize')}
                  onText={(t) => (o.kind === 'text' || o.kind === 'textEdit') && updateText(o, { text: t })}
                  onStopEditing={() => dispatch({ type: 'stopEditing' })}
                  onEditStart={() => dispatch({ type: 'checkpoint' })}
                  takeCaret={() => {
                    const c = caretRef.current;
                    caretRef.current = null;
                    return c;
                  }}
                  ghost={o.kind === 'textEdit' && !isChanged(o) && o.id !== model.editing}
                />
              ))}

              {draft && (
                <div
                  className="pointer-events-none absolute border-2 border-dashed border-brand-500 bg-brand-500/10"
                  style={{ left: Math.min(draft.x, draft.x + draft.w) * zoom, top: Math.min(draft.y, draft.y + draft.h) * zoom, width: Math.abs(draft.w) * zoom, height: Math.abs(draft.h) * zoom }}
                />
              )}
            </div>
          </div>

          {/* Navegación de páginas */}
          {numPages > 1 && (
            <div className="sticky bottom-3 left-0 z-20 flex justify-center pb-3">
              <div className="flex items-center gap-2 rounded-full bg-white px-2 py-1 text-sm shadow">
                <button type="button" aria-label="Página anterior" disabled={pageIndex === 0} onClick={() => setPageIndex((p) => p - 1)} className="rounded-full p-1.5 hover:bg-slate-100 disabled:opacity-30"><IconArrowLeft width={18} height={18} /></button>
                <span className="tabular-nums text-slate-700">{pageIndex + 1} / {numPages}</span>
                <button type="button" aria-label="Página siguiente" disabled={pageIndex >= numPages - 1} onClick={() => setPageIndex((p) => p + 1)} className="rounded-full p-1.5 hover:bg-slate-100 disabled:opacity-30"><IconArrowRight width={18} height={18} /></button>
              </div>
            </div>
          )}
        </div>

        {/* Propiedades */}
        <aside className="hidden w-72 shrink-0 overflow-y-auto border-l border-slate-200 bg-white p-4 lg:block" aria-label="Propiedades">
          <Properties selected={selected} dispatch={dispatch} updateText={updateText} tool={tool} onReOcr={reOcr} ocrBusy={ocr.running} />
        </aside>
      </div>

      {/* Propiedades en móvil */}
      {selected && selected.kind !== 'ocrLayer' && (
        <div className="max-h-56 overflow-y-auto border-t border-slate-200 bg-white p-3 lg:hidden">
          <Properties selected={selected} dispatch={dispatch} updateText={updateText} tool={tool} onReOcr={reOcr} ocrBusy={ocr.running} />
        </div>
      )}

      {signature && (
        <SignaturePad
          onCancel={() => setSignature(false)}
          onAccept={(png, w, h) => {
            setSignature(false);
            addImage(URL.createObjectURL(new Blob([png as BlobPart], { type: 'image/png' })), png, 'image/png', w, h, 'Firma', 0.3);
          }}
        />
      )}

      {saving && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40" role="status">
          <div className="rounded-2xl bg-white px-6 py-5 font-medium text-slate-800 shadow-xl">{saving}</div>
        </div>
      )}

      {result && (
        <ResultDialog
          result={result}
          fileName={editedName}
          onClose={() => setResult(null)}
          onUse={() => result.bytes && onUseResult(result.bytes, editedName)}
        />
      )}
    </Shell>
  );
}

function overlap(a: Rect, b: Rect): number {
  const w = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const h = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  return (w * h) / Math.max(1, Math.min(a.w * a.h, b.w * b.h));
}

function Shell({ children, onClose, title, actions }: { children: ReactNode; onClose: () => void; title: string; actions?: ReactNode }) {
  return (
    <div className="fixed inset-0 z-40 flex flex-col bg-slate-50" role="dialog" aria-modal aria-label={`Editor: ${title}`}>
      <header className="flex items-center gap-3 border-b border-slate-200 bg-white px-3 py-2">
        <button type="button" onClick={onClose} className="rounded-lg px-3 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-100">
          ← Volver
        </button>
        <p className="min-w-0 flex-1 truncate text-sm font-semibold text-slate-900" title={title}>{title}</p>
        {actions}
      </header>
      {children}
    </div>
  );
}

function ToolBtn({ children, on, onClick, label, text, disabled }: { children: ReactNode; on?: boolean; onClick: () => void; label: string; text?: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={on}
      disabled={disabled}
      onClick={onClick}
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-2 text-sm font-medium transition disabled:opacity-30 ${on ? 'bg-brand-50 text-brand-700 ring-1 ring-brand-500' : 'text-slate-700 hover:bg-slate-100'}`}
    >
      {children}
      {text && <span className="hidden sm:inline">{text}</span>}
    </button>
  );
}

function ObjectView({
  o,
  zoom,
  selected,
  editing,
  onPointerDown,
  onResize,
  onText,
  onStopEditing,
  onEditStart,
  takeCaret,
  ghost,
}: {
  o: EditObj;
  zoom: number;
  selected: boolean;
  editing: boolean;
  onPointerDown: (e: React.PointerEvent) => void;
  onResize: (e: React.PointerEvent) => void;
  onText: (t: string) => void;
  onStopEditing: () => void;
  onEditStart: () => void;
  takeCaret: () => number | null;
  ghost: boolean;
}) {
  if (o.kind === 'ocrLayer') return null;
  const box = { left: o.x * zoom, top: o.y * zoom, width: o.w * zoom, height: o.h * zoom };
  const ring = selected ? 'outline outline-2 outline-offset-2 outline-brand-500' : 'hover:outline hover:outline-1 hover:outline-brand-500/60';

  let content: ReactNode = null;
  if (o.kind === 'text' || o.kind === 'textEdit') {
    const textStyle: React.CSSProperties = {
      font: cssFont(o.style, zoom),
      lineHeight: LINE_HEIGHT,
      color: ghost ? "transparent" : o.style.color,
      textAlign: o.style.align,
      whiteSpace: 'pre',
      margin: 0,
      padding: 0,
    };
    content = editing ? (
      <textarea
        autoFocus
        value={o.text}
        onFocus={(e) => {
          onEditStart();
          // El cursor se coloca donde se hizo clic; el texto nuevo («Escribe aquí») se selecciona entero.
          const c = takeCaret();
          if (c === null) e.currentTarget.select();
          else e.currentTarget.setSelectionRange(c, c);
        }}
        onChange={(e) => onText(e.target.value)}
        onBlur={onStopEditing}
        onPointerDown={(e) => e.stopPropagation()}
        spellCheck={false}
        aria-label="Texto"
        className="block resize-none overflow-hidden border-0 bg-transparent outline-none"
        style={{ ...textStyle, width: Math.max(o.w * zoom + 24, 40), height: o.h * zoom + 2 }}
      />
    ) : (
      <div style={textStyle}>{o.text || ' '}</div>
    );
  } else if (o.kind === 'image') {
    content = <img src={o.url} alt={o.label} draggable={false} className="h-full w-full select-none" style={{ opacity: o.opacity }} />;
  } else if (o.kind === 'shape') {
    content = (
      <div
        className="h-full w-full"
        style={
          o.shape === 'box'
            ? { border: `${2 * zoom}px solid ${o.color}`, opacity: o.opacity }
            : { background: o.color, opacity: o.opacity, mixBlendMode: o.shape === 'highlight' ? 'multiply' : undefined }
        }
      />
    );
  }

  return (
    <div
      className={`absolute ${editing ? '' : 'cursor-move'} ${ring}`}
      style={{ ...box, height: o.kind === 'text' || o.kind === 'textEdit' ? undefined : box.height, touchAction: 'none' }}
      onPointerDown={onPointerDown}
    >
      {content}
      {selected && !editing && (
        <span
          role="presentation"
          onPointerDown={onResize}
          className="absolute -bottom-2 -right-2 h-4 w-4 cursor-nwse-resize rounded-sm border-2 border-white bg-brand-600 shadow"
        />
      )}
    </div>
  );
}

function Properties({
  selected,
  dispatch,
  updateText,
  tool,
  onReOcr,
  ocrBusy,
}: {
  onReOcr: (o: TextEditObj) => void;
  ocrBusy: boolean;
  selected: EditObj | null;
  dispatch: React.Dispatch<import('./editorState').EditorAction>;
  updateText: (o: TextObj | TextEditObj, patch: { text?: string; style?: TextStyle }, checkpoint?: boolean) => void;
  tool: Tool;
}) {
  if (!selected || selected.kind === 'ocrLayer') {
    const tips: Record<Tool, string> = {
      select: 'Haz clic en un elemento añadido para seleccionarlo, arrástralo para moverlo y usa la esquina para cambiar su tamaño.',
      edittext: 'Haz clic en cualquier texto del PDF para cambiarlo. Se respeta su fuente, tamaño y color. Si la página es un escaneo, usa OCR.',
      text: 'Haz clic en la página donde quieras escribir.',
      highlight: 'Arrastra sobre la página para resaltar.',
      whiteout: 'Arrastra para tapar una zona con el color del fondo.',
      box: 'Arrastra para dibujar un rectángulo.',
    };
    return (
      <div className="text-sm text-slate-600">
        <h3 className="mb-2 font-semibold text-slate-900">Cómo editar</h3>
        <p>{tips[tool]}</p>
        <ul className="mt-4 space-y-1 text-xs text-slate-500">
          <li><kbd className="rounded bg-slate-100 px-1">Supr</kbd> elimina el elemento seleccionado</li>
          <li><kbd className="rounded bg-slate-100 px-1">Ctrl+Z</kbd> / <kbd className="rounded bg-slate-100 px-1">Ctrl+Y</kbd> deshacer / rehacer</li>
          <li><kbd className="rounded bg-slate-100 px-1">Flechas</kbd> mueven 1 pt (con Mayús, 10 pt)</li>
        </ul>
      </div>
    );
  }

  const del = (
    <button type="button" onClick={() => dispatch({ type: 'remove', id: selected.id })} className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-lg border border-red-200 px-3 py-2 text-sm font-semibold text-red-700 hover:bg-red-50">
      <IconTrash width={16} height={16} /> {selected.kind === 'textEdit' ? 'Descartar cambio (restaurar original)' : 'Eliminar'}
    </button>
  );

  if (selected.kind === 'text' || selected.kind === 'textEdit') {
    const s = selected.style;
    const set = (patch: Partial<TextStyle>) => updateText(selected, { style: { ...s, ...patch } }, true);
    return (
      <div className="space-y-3 text-sm">
        <h3 className="font-semibold text-slate-900">{selected.kind === 'textEdit' ? 'Texto del documento' : 'Texto añadido'}</h3>
        {selected.kind === 'textEdit' && (
          <p className="rounded-lg bg-slate-50 p-2 text-xs text-slate-500">
            Original: «{selected.block.text}»{selected.block.source === 'ocr' ? ' (reconocido por OCR)' : ''}
          </p>
        )}
        {selected.kind === 'textEdit' && selected.block.source === 'pdf' && (
          <button
            type="button"
            disabled={ocrBusy}
            onClick={() => onReOcr(selected)}
            className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            {ocrBusy ? 'Reconociendo…' : '¿Letras incorrectas? Leerlas con OCR'}
          </button>
        )}
        <label className="block">
          <span className="text-xs font-medium text-slate-600">Contenido</span>
          <textarea
            value={selected.text}
            rows={3}
            onFocus={() => dispatch({ type: 'checkpoint' })}
            onChange={(e) => updateText(selected, { text: e.target.value })}
            className="mt-1 block w-full rounded-lg border border-slate-300 px-2 py-1.5 outline-none focus:border-brand-500 focus:ring-1 focus:ring-brand-500"
          />
        </label>
        <div className="flex gap-2">
          <label className="flex-1">
            <span className="text-xs font-medium text-slate-600">Fuente</span>
            <select value={s.family} onChange={(e) => set({ family: e.target.value as TextStyle['family'] })} className="mt-1 block w-full rounded-lg border border-slate-300 px-2 py-1.5">
              <option value="Helvetica">Sans (Helvetica/Arial)</option>
              <option value="Times">Serif (Times)</option>
              <option value="Courier">Mono (Courier)</option>
            </select>
          </label>
          <label className="w-20">
            <span className="text-xs font-medium text-slate-600">Tamaño</span>
            <input type="number" min={4} max={200} step={0.5} value={s.size} onChange={(e) => set({ size: Math.min(200, Math.max(4, Number(e.target.value) || 4)) })} className="mt-1 block w-full rounded-lg border border-slate-300 px-2 py-1.5" />
          </label>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" aria-pressed={s.bold} onClick={() => set({ bold: !s.bold })} className={`h-9 w-9 rounded-lg border font-bold ${s.bold ? 'border-brand-500 bg-brand-50 text-brand-700' : 'border-slate-300'}`}>N</button>
          <button type="button" aria-pressed={s.italic} onClick={() => set({ italic: !s.italic })} className={`h-9 w-9 rounded-lg border italic ${s.italic ? 'border-brand-500 bg-brand-50 text-brand-700' : 'border-slate-300'}`}>K</button>
          {(['left', 'center', 'right'] as const).map((a) => (
            <button key={a} type="button" aria-pressed={s.align === a} aria-label={`Alinear ${a === 'left' ? 'a la izquierda' : a === 'center' ? 'al centro' : 'a la derecha'}`} onClick={() => set({ align: a })} className={`h-9 w-9 rounded-lg border text-xs ${s.align === a ? 'border-brand-500 bg-brand-50 text-brand-700' : 'border-slate-300'}`}>
              {a === 'left' ? '⟸' : a === 'center' ? '⟺' : '⟹'}
            </button>
          ))}
          <label className="ml-auto" title="Color">
            <span className="sr-only">Color</span>
            <input type="color" value={s.color} onChange={(e) => set({ color: e.target.value })} className="h-9 w-10 cursor-pointer rounded-lg border border-slate-300" />
          </label>
        </div>
        {del}
      </div>
    );
  }

  if (selected.kind === 'image') {
    return (
      <div className="space-y-3 text-sm">
        <h3 className="font-semibold text-slate-900">Imagen</h3>
        <p className="truncate text-xs text-slate-500">{selected.label}</p>
        <label className="block">
          <span className="text-xs font-medium text-slate-600">Opacidad: {Math.round(selected.opacity * 100)}%</span>
          <input type="range" min={0.1} max={1} step={0.05} value={selected.opacity} onPointerDown={() => dispatch({ type: 'checkpoint' })} onChange={(e) => dispatch({ type: 'update', id: selected.id, patch: { opacity: Number(e.target.value) } })} className="mt-1 w-full accent-brand-600" />
        </label>
        <p className="text-xs text-slate-500">Arrastra la esquina para cambiar el tamaño sin deformarla.</p>
        {del}
      </div>
    );
  }

  return (
    <div className="space-y-3 text-sm">
      <h3 className="font-semibold text-slate-900">{selected.shape === 'highlight' ? 'Resaltado' : selected.shape === 'whiteout' ? 'Tapado' : 'Rectángulo'}</h3>
      <label className="flex items-center gap-2">
        <span className="text-xs font-medium text-slate-600">Color</span>
        <input type="color" value={selected.color} onPointerDown={() => dispatch({ type: 'checkpoint' })} onChange={(e) => dispatch({ type: 'update', id: selected.id, patch: { color: e.target.value } })} className="h-9 w-12 cursor-pointer rounded-lg border border-slate-300" />
      </label>
      {selected.shape === 'highlight' && (
        <div className="flex gap-2">
          {['#facc15', '#4ade80', '#f472b6', '#60a5fa'].map((c) => (
            <button key={c} type="button" aria-label={`Color ${c}`} onClick={() => dispatch({ type: 'update', id: selected.id, patch: { color: c }, checkpoint: true })} className="h-7 w-7 rounded-full ring-1 ring-slate-300" style={{ background: c }} />
          ))}
        </div>
      )}
      {selected.shape === 'whiteout' && (
        <p className="rounded-lg bg-amber-50 p-2 text-xs text-amber-800">
          Tapar oculta visualmente la zona, pero el contenido de debajo sigue en el archivo. Para cambiar un texto usa «Editar texto», que sí lo elimina.
        </p>
      )}
      {del}
    </div>
  );
}

function ResultDialog({ result, fileName, onClose, onUse }: { result: SaveResult; fileName: string; onClose: () => void; onUse: () => void }) {
  const v = result.verification;
  const methods = Object.values(result.report?.textMethods ?? {});
  const removed = methods.filter((m) => m === 'removed').length;
  const covered = methods.length - removed;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4" role="dialog" aria-modal aria-label="Resultado">
      <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-2xl bg-white p-5 shadow-xl">
        {result.error ? (
          <>
            <p className="font-semibold text-slate-900">{result.error}</p>
            <div className="mt-4 text-right">
              <button type="button" onClick={onClose} className="rounded-lg bg-brand-600 px-4 py-2 text-sm font-semibold text-white">Entendido</button>
            </div>
          </>
        ) : (
          <>
            <div className="flex items-center gap-3">
              <h3 className="flex-1 text-lg font-semibold text-slate-900">PDF editado</h3>
              {v && <VerifiedBadge ok={v.ok} />}
            </div>
            <ul className="mt-3 space-y-1 text-sm text-slate-600">
              <li>{result.edits} cambio(s) aplicados.</li>
              {removed > 0 && <li>{removed} texto(s) eliminados del contenido original y reemplazados.</li>}
              {covered > 0 && <li>{covered} texto(s) tapados con el color del fondo (no se podían eliminar sin afectar al texto de alrededor).</li>}
              {!!result.report?.replacedChars.length && (
                <li className="text-amber-700">
                  Caracteres no disponibles en las fuentes estándar, sustituidos por «?»: {result.report.replacedChars.join(' ')}
                </li>
              )}
            </ul>
            {v && (
              <>
                <IssueList issues={v.issues} />
                <TechnicalDetails checks={v.checks} sha256={v.sha256} issues={v.issues} />
              </>
            )}
            <div className="mt-5 flex flex-col gap-2 sm:flex-row">
              {result.url && (
                <button type="button" onClick={() => triggerDownload(result.url!, fileName)} className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl bg-brand-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-brand-700">
                  <IconDownload width={18} height={18} /> Descargar
                </button>
              )}
              {result.url && (
                <button type="button" onClick={onUse} className="flex-1 rounded-xl border border-slate-300 px-4 py-2.5 text-sm font-semibold text-slate-800 hover:bg-slate-50">
                  Usar para unir/dividir
                </button>
              )}
              <button type="button" onClick={onClose} className="rounded-xl px-4 py-2.5 text-sm font-semibold text-slate-700 hover:bg-slate-100">
                Seguir editando
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
