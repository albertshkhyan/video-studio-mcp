import { useStudio } from "../store";

export function Toasts() {
  const toasts = useStudio((s) => s.toasts);
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`} onClick={() => useStudio.getState().dismiss(t.id)}>
          <div>{t.text}</div>
          {t.hint && <div className="hint">{t.hint}</div>}
        </div>
      ))}
    </div>
  );
}
