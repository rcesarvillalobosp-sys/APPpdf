import { lazy, Suspense, useCallback, useEffect, useReducer, useRef, useState, type Dispatch } from 'react';
import { ExportStep } from './components/ExportStep';
import { OrganizeStep } from './components/OrganizeStep';
import { ResultStep } from './components/ResultStep';
import { UploadStep } from './components/UploadStep';
import { DEFAULT_LIMITS, formatBytes } from './integrity/limits';
import { runOperation, validateQueued } from './lib/pipeline';
import { releaseAllThumbnails, releaseDocument } from './lib/thumbnails';
import { initialState, reducer, type Action, type AppState, type Step } from './state';

const EditorView = lazy(() => import('./editor/EditorView').then((m) => ({ default: m.EditorView })));

const STEPS: Array<{ id: Step; label: string }> = [
  { id: 'upload', label: 'Subir' },
  { id: 'organize', label: 'Organizar' },
  { id: 'export', label: 'Exportar' },
  { id: 'result', label: 'Descargar' },
];

function revokeResults(s: AppState) {
  for (const f of s.run.files) if (f.url) URL.revokeObjectURL(f.url);
  if (s.run.zip?.url) URL.revokeObjectURL(s.run.zip.url);
}

export default function App() {
  const [state, rawDispatch] = useReducer(reducer, initialState);
  const [notice, setNotice] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;

  // Libera la memoria de miniaturas al quitar un documento.
  const dispatch: Dispatch<Action> = useCallback((a: Action) => {
    if (a.type === 'removeDoc') void releaseDocument(a.id);
    rawDispatch(a);
  }, []);

  // Aviso al cerrar la pestaña con trabajo en curso (los archivos solo viven en memoria).
  useEffect(() => {
    const h = (e: BeforeUnloadEvent) => {
      if (stateRef.current.docs.length > 0) e.preventDefault();
    };
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, []);

  // Cada pantalla empieza arriba.
  useEffect(() => {
    window.scrollTo({ top: 0 });
  }, [state.step]);

  const onFiles = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return;
      const s = stateRef.current;
      const room = DEFAULT_LIMITS.maxFiles - s.docs.length;
      let total = s.docs.reduce((n, d) => n + d.size, 0);
      const accepted: File[] = [];
      const rejected: string[] = [];
      for (const f of files) {
        if (accepted.length >= room) {
          rejected.push(`${f.name} (máximo ${DEFAULT_LIMITS.maxFiles} archivos)`);
        } else if (total + f.size > DEFAULT_LIMITS.maxTotalBytes) {
          rejected.push(`${f.name} (se superaría el total de ${formatBytes(DEFAULT_LIMITS.maxTotalBytes)})`);
        } else {
          accepted.push(f);
          total += f.size;
        }
      }
      setNotice(rejected.length ? `No se añadieron: ${rejected.join('; ')}` : null);
      const docs = await Promise.all(
        accepted.map(async (f) => ({
          id: crypto.randomUUID(),
          name: f.name,
          size: f.size,
          type: f.type,
          bytes: f.size <= DEFAULT_LIMITS.maxFileBytes ? new Uint8Array(await f.arrayBuffer()) : new Uint8Array(0),
          checking: true,
          progress: 0,
        })),
      );
      dispatch({ type: 'addDocs', docs });
      // Los archivos que superan el límite no se leen: el motor informa del tamaño.
      for (const d of docs) validateQueued({ ...d, color: '' }, dispatch);
    },
    [dispatch],
  );

  const onRun = useCallback(() => {
    revokeResults(stateRef.current);
    dispatch({ type: 'goto', step: 'result' });
    void runOperation(stateRef.current, dispatch);
  }, [dispatch]);

  const onRestart = useCallback(() => {
    revokeResults(stateRef.current);
    void releaseAllThumbnails();
    dispatch({ type: 'reset' });
    setNotice(null);
  }, [dispatch]);

  const editDoc = editing ? state.docs.find((d) => d.id === editing) : undefined;

  const stepIndex = STEPS.findIndex((s) => s.id === state.step);

  return (
    <div className="flex min-h-screen flex-col">
      <header className="expediente">
        <div className="expediente-in">
          <div>
            <h1>DocuFusión</h1>
            <p>Une, separa y ordena documentos. Gratis, sin registro.</p>
          </div>
          <span className="sello" title="Los archivos no salen de tu dispositivo">
            Procesado en tu equipo<small>sin servidores</small>
          </span>
        </div>
        <nav aria-label="Pasos">
          <ol className="pestanas">
            {STEPS.map((s, i) => (
              <li key={s.id} className={`pestana ${i === stepIndex ? 'actual' : i < stepIndex ? 'hecha' : ''}`} aria-current={i === stepIndex ? 'step' : undefined}>
                <b>{String(i + 1).padStart(2, '0')}</b>{s.label}
              </li>
            ))}
          </ol>
        </nav>
      </header>

      <main className="hoja mx-auto w-full max-w-6xl flex-1 px-4 py-6 sm:px-8 sm:py-10">
        {notice && (
          <div className="mb-4 rounded-xl bg-amber-50 p-3 text-sm text-amber-800" role="alert">
            {notice}
          </div>
        )}

        {state.step === 'upload' && <UploadStep state={state} dispatch={dispatch} onFiles={onFiles} onEdit={setEditing} />}
        {state.step === 'organize' && <OrganizeStep state={state} dispatch={dispatch} />}
        {state.step === 'export' && <ExportStep state={state} dispatch={dispatch} onRun={onRun} />}
        {state.step === 'result' && <ResultStep state={state} dispatch={dispatch} onRestart={onRestart} />}
      </main>

      {editDoc && (
        <Suspense
          fallback={
            <div className="fixed inset-0 z-40 flex items-center justify-center bg-slate-50 text-sm font-medium text-slate-600" role="status">
              Abriendo el editor…
            </div>
          }
        >
          <EditorView
            docId={editDoc.id}
            name={editDoc.name}
            bytes={editDoc.bytes}
            onClose={() => setEditing(null)}
            onUseResult={(bytes, name) => {
              setEditing(null);
              void onFiles([new File([bytes as BlobPart], name, { type: 'application/pdf' })]);
            }}
          />
        </Suspense>
      )}

      <footer className="border-t border-slate-200 bg-white">
        <div className="mx-auto max-w-6xl px-4 py-5 text-xs leading-relaxed text-slate-500">
          Tus documentos se procesan localmente en tu dispositivo y nunca se envían a ningún servidor. Desaparecen al
          cerrar o recargar la página. Cada archivo se comprueba antes de procesarlo y cada resultado se verifica antes de
          poder descargarlo.
        </div>
      </footer>
    </div>
  );
}
