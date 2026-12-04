import { useEffect, useRef, useState } from 'react';

/** Panel para dibujar una firma con ratón, dedo o lápiz. Devuelve un PNG transparente recortado. */
export function SignaturePad({
  onCancel,
  onAccept,
}: {
  onCancel: () => void;
  onAccept: (png: Uint8Array, w: number, h: number) => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [color, setColor] = useState('#0f172a');
  const [empty, setEmpty] = useState(true);
  const last = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    const c = canvas.current!;
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    c.width = c.clientWidth * dpr;
    c.height = c.clientHeight * dpr;
    c.getContext('2d')!.scale(dpr, dpr);
  }, []);

  const pos = (e: React.PointerEvent) => {
    const r = canvas.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  const draw = (e: React.PointerEvent) => {
    if (!last.current) return;
    const ctx = canvas.current!.getContext('2d')!;
    const p = pos(e);
    const pressure = e.pressure && e.pointerType === 'pen' ? e.pressure : 0.5;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.2 + pressure * 2.6;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(last.current.x, last.current.y);
    const mid = { x: (last.current.x + p.x) / 2, y: (last.current.y + p.y) / 2 };
    ctx.quadraticCurveTo(last.current.x, last.current.y, mid.x, mid.y);
    ctx.lineTo(p.x, p.y);
    ctx.stroke();
    last.current = p;
    setEmpty(false);
  };

  const accept = async () => {
    const c = canvas.current!;
    const ctx = c.getContext('2d')!;
    const { data, width, height } = ctx.getImageData(0, 0, c.width, c.height);
    let x0 = width, y0 = height, x1 = -1, y1 = -1;
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++)
        if (data[(y * width + x) * 4 + 3] > 8) {
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          if (y > y1) y1 = y;
        }
    if (x1 < 0) return;
    const m = 6;
    x0 = Math.max(0, x0 - m); y0 = Math.max(0, y0 - m);
    x1 = Math.min(width - 1, x1 + m); y1 = Math.min(height - 1, y1 + m);
    const out = document.createElement('canvas');
    out.width = x1 - x0 + 1;
    out.height = y1 - y0 + 1;
    out.getContext('2d')!.drawImage(c, x0, y0, out.width, out.height, 0, 0, out.width, out.height);
    const blob = await new Promise<Blob | null>((r) => out.toBlob(r, 'image/png'));
    if (!blob) return;
    const dpr = c.width / c.clientWidth;
    onAccept(new Uint8Array(await blob.arrayBuffer()), out.width / dpr, out.height / dpr);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4" role="dialog" aria-modal aria-label="Dibujar firma">
      <div className="w-full max-w-xl rounded-2xl bg-white p-5 shadow-xl">
        <h3 className="text-lg font-semibold text-slate-900">Dibuja tu firma</h3>
        <p className="text-sm text-slate-500">Con el ratón, el dedo o un lápiz digital. Después podrás moverla y cambiar su tamaño.</p>
        <canvas
          ref={canvas}
          className="mt-3 h-48 w-full touch-none rounded-xl border-2 border-dashed border-slate-300 bg-white"
          onPointerDown={(e) => {
            (e.target as Element).setPointerCapture(e.pointerId);
            last.current = pos(e);
          }}
          onPointerMove={draw}
          onPointerUp={() => (last.current = null)}
          onPointerCancel={() => (last.current = null)}
        />
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {['#0f172a', '#1d4ed8'].map((c) => (
            <button
              key={c}
              type="button"
              aria-label={c === '#0f172a' ? 'Tinta negra' : 'Tinta azul'}
              onClick={() => setColor(c)}
              className={`h-7 w-7 rounded-full ring-2 ring-offset-2 ${color === c ? 'ring-brand-500' : 'ring-transparent'}`}
              style={{ background: c }}
            />
          ))}
          <button
            type="button"
            onClick={() => {
              const c = canvas.current!;
              c.getContext('2d')!.clearRect(0, 0, c.width, c.height);
              setEmpty(true);
            }}
            className="ml-2 rounded-lg px-3 py-1.5 text-sm font-medium text-slate-600 hover:bg-slate-100"
          >
            Borrar
          </button>
          <span className="flex-1" />
          <button type="button" onClick={onCancel} className="rounded-lg px-4 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-100">
            Cancelar
          </button>
          <button
            type="button"
            disabled={empty}
            onClick={accept}
            className="rounded-lg bg-brand-600 px-4 py-2 text-sm font-semibold text-white hover:bg-brand-700 disabled:bg-slate-300"
          >
            Insertar firma
          </button>
        </div>
      </div>
    </div>
  );
}
