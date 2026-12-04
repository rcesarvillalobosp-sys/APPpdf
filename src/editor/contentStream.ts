/**
 * Intérprete mínimo de flujos de contenido PDF, centrado en el texto.
 *
 * Sigue el estado gráfico (q/Q, cm) y el estado de texto (BT/ET, Tm, Td, TD, T*,
 * Tf, Tc, Tw, Tz, TL, Ts) para conocer dónde empieza y dónde termina cada
 * operación que pinta texto (Tj, TJ, ', "). Con eso podemos ELIMINAR de verdad el
 * texto original que el usuario reemplaza, en lugar de taparlo con un rectángulo.
 *
 * Para no desplazar el texto que sigue en la misma línea, una operación eliminada
 * se sustituye por un desplazamiento equivalente ([-N] TJ) calculado con los
 * anchos reales de los glifos de la fuente.
 */

export type Matrix = [number, number, number, number, number, number];
export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

/** m1 × m2 (convención PDF: vectores fila). */
export function mul(m1: Matrix, m2: Matrix): Matrix {
  return [
    m1[0] * m2[0] + m1[1] * m2[2],
    m1[0] * m2[1] + m1[1] * m2[3],
    m1[2] * m2[0] + m1[3] * m2[2],
    m1[2] * m2[1] + m1[3] * m2[3],
    m1[4] * m2[0] + m1[5] * m2[2] + m2[4],
    m1[4] * m2[1] + m1[5] * m2[3] + m2[5],
  ];
}

export function apply(m: Matrix, x: number, y: number): [number, number] {
  return [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]];
}

// ── Tokenizador ────────────────────────────────────────────────────────────

export type Token =
  | { t: 'num'; v: number }
  | { t: 'name'; v: string }
  | { t: 'str'; v: Uint8Array }
  | { t: 'bool'; v: boolean }
  | { t: 'null' }
  | { t: 'arr'; v: Token[] }
  | { t: 'dict' };

export interface Op {
  op: string;
  args: Token[];
  /** Rango de bytes [start, end) que ocupa la operación completa (operandos + operador). */
  start: number;
  end: number;
}

const WS = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const DELIM = new Set([0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]);

export class ContentParseError extends Error {}

/** Divide un flujo de contenido en operaciones con sus rangos de bytes. */
export function parseContent(b: Uint8Array): Op[] {
  const ops: Op[] = [];
  let i = 0;
  let args: Token[] = [];
  let argStart = -1;
  const stack: Token[][] = [];

  const skipWs = () => {
    for (;;) {
      while (i < b.length && WS.has(b[i])) i++;
      if (b[i] === 0x25) {
        while (i < b.length && b[i] !== 0x0a && b[i] !== 0x0d) i++;
        continue;
      }
      break;
    }
  };

  const push = (tok: Token, start: number) => {
    if (stack.length) stack[stack.length - 1].push(tok);
    else {
      if (argStart < 0) argStart = start;
      args.push(tok);
    }
  };

  const readLiteral = (): Uint8Array => {
    // i apunta a '('
    i++;
    let depth = 1;
    const out: number[] = [];
    while (i < b.length) {
      const c = b[i++];
      if (c === 0x5c) {
        const n = b[i++];
        switch (n) {
          case 0x6e: out.push(0x0a); break; // n
          case 0x72: out.push(0x0d); break; // r
          case 0x74: out.push(0x09); break; // t
          case 0x62: out.push(0x08); break; // b
          case 0x66: out.push(0x0c); break; // f
          case 0x0d: if (b[i] === 0x0a) i++; break; // continuación de línea
          case 0x0a: break;
          default:
            if (n >= 0x30 && n <= 0x37) {
              let v = n - 0x30;
              for (let k = 0; k < 2 && b[i] >= 0x30 && b[i] <= 0x37; k++) v = v * 8 + (b[i++] - 0x30);
              out.push(v & 0xff);
            } else out.push(n);
        }
      } else if (c === 0x28) {
        depth++;
        out.push(c);
      } else if (c === 0x29) {
        if (--depth === 0) return Uint8Array.from(out);
        out.push(c);
      } else out.push(c);
    }
    throw new ContentParseError('Cadena sin cerrar');
  };

  const readHex = (): Uint8Array => {
    i++; // '<'
    let hex = '';
    while (i < b.length && b[i] !== 0x3e) {
      if (!WS.has(b[i])) hex += String.fromCharCode(b[i]);
      i++;
    }
    i++; // '>'
    if (hex.length % 2) hex += '0';
    const out = new Uint8Array(hex.length / 2);
    for (let k = 0; k < out.length; k++) out[k] = parseInt(hex.substr(k * 2, 2), 16) || 0;
    return out;
  };

  while (i < b.length) {
    skipWs();
    if (i >= b.length) break;
    const start = i;
    const c = b[i];
    if (c === 0x28) {
      push({ t: 'str', v: readLiteral() }, start);
    } else if (c === 0x3c && b[i + 1] === 0x3c) {
      // Diccionario (p. ej. propiedades de BDC): se salta por anidamiento.
      let depth = 0;
      while (i < b.length) {
        if (b[i] === 0x3c && b[i + 1] === 0x3c) (depth++, (i += 2));
        else if (b[i] === 0x3e && b[i + 1] === 0x3e) {
          depth--;
          i += 2;
          if (depth === 0) break;
        } else if (b[i] === 0x28) readLiteral();
        else i++;
      }
      push({ t: 'dict' }, start);
    } else if (c === 0x3c) {
      push({ t: 'str', v: readHex() }, start);
    } else if (c === 0x5b) {
      i++;
      if (argStart < 0 && !stack.length) argStart = start;
      stack.push([]);
    } else if (c === 0x5d) {
      i++;
      const arr = stack.pop();
      if (!arr) throw new ContentParseError('] inesperado');
      push({ t: 'arr', v: arr }, start);
    } else if (c === 0x2f) {
      i++;
      let s = '';
      while (i < b.length && !WS.has(b[i]) && !DELIM.has(b[i])) s += String.fromCharCode(b[i++]);
      push({ t: 'name', v: s }, start);
    } else if ((c >= 0x30 && c <= 0x39) || c === 0x2b || c === 0x2d || c === 0x2e) {
      let s = '';
      while (i < b.length && /[0-9+\-.]/.test(String.fromCharCode(b[i]))) s += String.fromCharCode(b[i++]);
      const v = Number(s);
      push({ t: 'num', v: Number.isFinite(v) ? v : 0 }, start);
    } else if (c === 0x7b || c === 0x7d || c === 0x29 || c === 0x3e) {
      i++; // basura tolerada
    } else {
      let s = '';
      while (i < b.length && !WS.has(b[i]) && !DELIM.has(b[i])) s += String.fromCharCode(b[i++]);
      if (s === 'true' || s === 'false') {
        push({ t: 'bool', v: s === 'true' }, start);
        continue;
      }
      if (s === 'null') {
        push({ t: 'null' }, start);
        continue;
      }
      if (stack.length) throw new ContentParseError(`Operador "${s}" dentro de un array`);
      if (s === 'BI') {
        // Imagen en línea: saltar hasta "EI" precedido de espacio y seguido de espacio/fin.
        const idAt = findInlineData(b, i);
        let j = idAt;
        while (j < b.length) {
          if (b[j] === 0x45 && b[j + 1] === 0x49 && WS.has(b[j - 1]) && (j + 2 >= b.length || WS.has(b[j + 2]))) break;
          j++;
        }
        i = Math.min(b.length, j + 2);
        ops.push({ op: 'BI', args: [], start: argStart >= 0 ? argStart : start, end: i });
      } else {
        ops.push({ op: s, args, start: argStart >= 0 ? argStart : start, end: i });
      }
      args = [];
      argStart = -1;
    }
  }
  return ops;
}

function findInlineData(b: Uint8Array, from: number): number {
  for (let j = from; j < b.length - 2; j++) {
    if (b[j] === 0x49 && b[j + 1] === 0x44 && WS.has(b[j - 1]) && WS.has(b[j + 2])) return j + 3;
  }
  return b.length;
}

// ── Fuentes ────────────────────────────────────────────────────────────────

/** Información de anchos de una fuente; null si no se puede calcular con fiabilidad. */
export interface FontMetrics {
  /** Bytes por código de carácter (1 en fuentes simples, 2 en Identity-H). */
  bytesPerCode: 1 | 2;
  /** Ancho en unidades de glifo (1/1000 em) del código, o null si se desconoce. */
  width(code: number): number | null;
}

export type FontResolver = (resourceName: string) => FontMetrics | null;

// ── Intérprete ─────────────────────────────────────────────────────────────

export interface ShowOp {
  index: number;
  op: Op;
  /** Origen del texto en espacio de usuario. */
  origin: [number, number];
  /** Fin del texto en espacio de usuario; null si el ancho no se pudo calcular. */
  endPoint: [number, number] | null;
  /** Desplazamiento total en espacio de texto (antes de Tz), en unidades de 1/1000 de Tfs; null si se desconoce. */
  advanceThousandths: number | null;
  fontSize: number;
  /** Estado de texto que necesita ' y " para reconstruirse. */
  hasNextLineMove: boolean;
  /** Hay más operaciones de texto en la misma línea después de esta (antes de un reposicionamiento). */
  followedOnSameLine: boolean;
}

interface GState {
  ctm: Matrix;
  tc: number;
  tw: number;
  th: number;
  tl: number;
  font: string | null;
  fs: number;
  rise: number;
}

const num = (t: Token | undefined) => (t && t.t === 'num' ? t.v : 0);

function stringAdvance(
  bytes: Uint8Array,
  m: FontMetrics | null,
  fs: number,
  tc: number,
  tw: number,
): number | null {
  // Devuelve el desplazamiento en unidades de espacio de texto (sin Th).
  if (!m) return null;
  let total = 0;
  const step = m.bytesPerCode;
  for (let k = 0; k + step - 1 < bytes.length; k += step) {
    const code = step === 2 ? (bytes[k] << 8) | bytes[k + 1] : bytes[k];
    const w = m.width(code);
    if (w === null) return null;
    total += (w / 1000) * fs + tc + (step === 1 && code === 32 ? tw : 0);
  }
  return total;
}

/**
 * Recorre el flujo y devuelve cada operación que pinta texto con su posición.
 * Las fuentes se resuelven con `fonts` (nombre de recurso → métricas).
 */
export function analyzeText(ops: Op[], fonts: FontResolver): ShowOp[] {
  const out: ShowOp[] = [];
  let gs: GState = { ctm: IDENTITY, tc: 0, tw: 0, th: 1, tl: 0, font: null, fs: 0, rise: 0 };
  const stack: GState[] = [];
  let tm: Matrix = IDENTITY;
  let tlm: Matrix = IDENTITY;
  const metricsCache = new Map<string, FontMetrics | null>();
  const metrics = () => {
    if (!gs.font) return null;
    if (!metricsCache.has(gs.font)) metricsCache.set(gs.font, fonts(gs.font));
    return metricsCache.get(gs.font) ?? null;
  };
  const nextLine = () => {
    tlm = mul([1, 0, 0, 1, 0, -gs.tl], tlm);
    tm = tlm;
  };

  const show = (index: number, op: Op, parts: Token[], moved: boolean) => {
    const trm = mul([1, 0, 0, 1, 0, gs.rise], mul(tm, gs.ctm));
    const origin = apply(trm, 0, 0);
    const m = metrics();
    let adv: number | null = 0; // espacio de texto, sin Th
    for (const p of parts) {
      if (p.t === 'str') {
        const a = stringAdvance(p.v, m, gs.fs, gs.tc, gs.tw);
        adv = adv === null || a === null ? null : adv + a;
      } else if (p.t === 'num' && adv !== null) {
        adv += (-p.v / 1000) * gs.fs;
      }
    }
    const tx = adv === null ? null : adv * gs.th;
    const endPoint = tx === null ? null : apply(trm, tx, 0);
    out.push({
      index,
      op,
      origin,
      endPoint,
      advanceThousandths: adv === null || gs.fs === 0 ? null : (adv / gs.fs) * 1000,
      fontSize: Math.abs(gs.fs * Math.hypot(trm[0], trm[1])) || Math.abs(gs.fs),
      hasNextLineMove: moved,
      followedOnSameLine: false,
    });
    if (tx !== null) tm = mul([1, 0, 0, 1, tx, 0], tm);
  };

  ops.forEach((o, index) => {
    const a = o.args;
    switch (o.op) {
      case 'q':
        stack.push({ ...gs });
        break;
      case 'Q':
        gs = stack.pop() ?? gs;
        break;
      case 'cm':
        if (a.length === 6) gs = { ...gs, ctm: mul(a.map(num) as Matrix, gs.ctm) };
        break;
      case 'BT':
        tm = tlm = IDENTITY;
        break;
      case 'Tc':
        gs = { ...gs, tc: num(a[0]) };
        break;
      case 'Tw':
        gs = { ...gs, tw: num(a[0]) };
        break;
      case 'Tz':
        gs = { ...gs, th: num(a[0]) / 100 };
        break;
      case 'TL':
        gs = { ...gs, tl: num(a[0]) };
        break;
      case 'Ts':
        gs = { ...gs, rise: num(a[0]) };
        break;
      case 'Tf':
        gs = { ...gs, font: a[0]?.t === 'name' ? a[0].v : null, fs: num(a[1]) };
        break;
      case 'Td':
        tlm = mul([1, 0, 0, 1, num(a[0]), num(a[1])], tlm);
        tm = tlm;
        break;
      case 'TD':
        gs = { ...gs, tl: -num(a[1]) };
        tlm = mul([1, 0, 0, 1, num(a[0]), num(a[1])], tlm);
        tm = tlm;
        break;
      case 'Tm':
        if (a.length === 6) tm = tlm = a.map(num) as Matrix;
        break;
      case 'T*':
        nextLine();
        break;
      case 'Tj':
        if (a[0]?.t === 'str') show(index, o, [a[0]], false);
        break;
      case 'TJ':
        if (a[0]?.t === 'arr') show(index, o, a[0].v, false);
        break;
      case "'":
        nextLine();
        if (a[0]?.t === 'str') show(index, o, [a[0]], true);
        break;
      case '"':
        gs = { ...gs, tw: num(a[0]), tc: num(a[1]) };
        nextLine();
        if (a[2]?.t === 'str') show(index, o, [a[2]], true);
        break;
    }
  });

  // ¿Hay otra operación de texto en la misma línea antes de reposicionar?
  const reposition = new Set(['BT', 'ET', 'Td', 'TD', 'Tm', 'T*', "'", '"']);
  for (let k = 0; k < out.length; k++) {
    for (let j = out[k].index + 1; j < ops.length; j++) {
      const n = ops[j].op;
      if (n === 'Tj' || n === 'TJ') {
        out[k].followedOnSameLine = true;
        break;
      }
      if (reposition.has(n)) break;
    }
  }
  return out;
}

// ── Eliminación ────────────────────────────────────────────────────────────

/** Rectángulo en espacio de usuario PDF: [x0, y0, x1, y1] con x0<x1, y0<y1. */
export type Box = [number, number, number, number];

export interface RemovalResult {
  bytes: Uint8Array;
  /** Por cada caja: cuántas operaciones se eliminaron y si la eliminación fue completa. */
  perBox: Array<{ removed: number; complete: boolean }>;
}

const inside = (p: [number, number], b: Box, tol: number) =>
  p[0] >= b[0] - tol && p[0] <= b[2] + tol && p[1] >= b[1] - tol && p[1] <= b[3] + tol;

function fmt(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
}

/**
 * Elimina del flujo las operaciones de texto cuyo origen está dentro de alguna caja.
 * Una caja es "completa" si todas sus operaciones se pudieron eliminar sin dejar
 * texto fuera de la caja ni descolocar el texto siguiente. Si no es completa, el
 * llamador debe recurrir a tapar el área.
 */
export function removeTextInBoxes(content: Uint8Array, boxes: Box[], fonts: FontResolver): RemovalResult {
  const ops = parseContent(content);
  const shows = analyzeText(ops, fonts);
  const perBox = boxes.map(() => ({ removed: 0, complete: true }));
  const replace = new Map<number, string>();

  for (const s of shows) {
    const tol = Math.max(1.5, s.fontSize * 0.35);
    // Empieza dentro: horizontalmente con 1 pt de margen a la izquierda y antes del borde derecho.
    const startsIn = (b: Box) =>
      s.origin[0] >= b[0] - 1 && s.origin[0] < b[2] - 0.5 && s.origin[1] >= b[1] - tol && s.origin[1] <= b[3] + tol;
    const k = boxes.findIndex(startsIn);
    if (k < 0) {
      // Texto que empieza fuera pero invade una caja: no se puede eliminar solo una parte.
      if (s.endPoint) {
        const e = s.endPoint;
        const j = boxes.findIndex(
          (b) => s.origin[1] >= b[1] - tol && s.origin[1] <= b[3] + tol && s.origin[0] < b[0] && e[0] > b[0] + tol,
        );
        if (j >= 0) perBox[j].complete = false;
      }
      continue;
    }
    const box = boxes[k];
    // El final del texto también debe caer en la caja; si no, quitaríamos texto ajeno.
    if (s.endPoint && !inside(s.endPoint, box, tol)) {
      perBox[k].complete = false;
      continue;
    }
    let repl: string | null;
    if (s.advanceThousandths !== null) {
      repl = `[${fmt(-s.advanceThousandths)}] TJ`;
    } else if (!s.followedOnSameLine) {
      repl = ''; // nada depende de su avance
    } else {
      perBox[k].complete = false;
      continue;
    }
    if (s.op.op === "'") repl = `T* ${repl}`;
    if (s.op.op === '"') {
      const a = s.op.args;
      repl = `${fmt(num(a[0]))} Tw ${fmt(num(a[1]))} Tc T* ${repl}`;
    }
    replace.set(s.index, repl);
    perBox[k].removed++;
  }
  perBox.forEach((p) => {
    if (p.removed === 0) p.complete = false;
  });

  if (replace.size === 0) return { bytes: content, perBox };
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  let last = 0;
  ops.forEach((o, idx) => {
    const r = replace.get(idx);
    if (r === undefined) return;
    chunks.push(content.subarray(last, o.start), enc.encode(r));
    last = o.end;
  });
  chunks.push(content.subarray(last));
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const bytes = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) bytes.set(c, off), (off += c.length);
  return { bytes, perBox };
}
