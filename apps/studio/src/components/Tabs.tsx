interface Tab<T extends string> {
  id: T;
  label: string;
  badge?: number | undefined;
}

export function Tabs<T extends string>({ tabs, value, onChange, small }: { tabs: Tab<T>[]; value: T; onChange: (id: T) => void; small?: boolean }) {
  return (
    <div className={`tabs${small ? " small" : ""}`} role="tablist">
      {tabs.map((t) => (
        <button key={t.id} role="tab" aria-selected={t.id === value} className={t.id === value ? "active" : ""} onClick={() => onChange(t.id)}>
          {t.label}
          {t.badge ? <span className="badge">{t.badge}</span> : null}
        </button>
      ))}
    </div>
  );
}
