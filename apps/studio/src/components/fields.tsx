import { type ReactNode, useEffect, useState } from "react";

/** A number input that commits on Enter or blur, not on every keystroke. */
export function NumberField(props: { label: string; value: number; onCommit: (value: number) => void; min?: number; max?: number; step?: number; unit?: string; disabled?: boolean; title?: string }) {
  const { label, value, onCommit, min, max, step, unit, disabled, title } = props;
  const [text, setText] = useState(String(round(value)));
  useEffect(() => setText(String(round(value))), [value]);
  const commit = () => {
    const n = Number(text);
    if (!Number.isFinite(n) || text.trim() === "") return setText(String(round(value)));
    const clamped = Math.min(max ?? Infinity, Math.max(min ?? -Infinity, n));
    if (Math.abs(clamped - value) > 1e-9) onCommit(clamped);
    else setText(String(round(value)));
  };
  return (
    <label className="field" title={title}>
      <span>{label}</span>
      <span className="input-unit">
        <input
          type="number"
          value={text}
          step={step ?? "any"}
          min={min}
          max={max}
          disabled={disabled}
          onChange={(e) => setText(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
            if (e.key === "Escape") {
              setText(String(round(value)));
              (e.target as HTMLInputElement).blur();
            }
          }}
        />
        {unit && <em>{unit}</em>}
      </span>
    </label>
  );
}

/** A slider that commits when released. */
export function SliderField(props: { label: string; value: number; min: number; max: number; step?: number; onCommit: (value: number) => void; format?: (v: number) => string }) {
  const { label, value, min, max, step, onCommit, format } = props;
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  return (
    <label className="field slider">
      <span>{label}</span>
      <input type="range" min={min} max={max} step={step ?? (max - min) / 200} value={v} onChange={(e) => setV(Number(e.target.value))} onPointerUp={() => v !== value && onCommit(v)} onKeyUp={() => v !== value && onCommit(v)} />
      <em>{format ? format(v) : round(v)}</em>
    </label>
  );
}

export function TextField(props: { label: string; value: string; onCommit: (value: string) => void; placeholder?: string; maxLength?: number }) {
  const [text, setText] = useState(props.value);
  useEffect(() => setText(props.value), [props.value]);
  return (
    <label className="field">
      <span>{props.label}</span>
      <input
        value={text}
        placeholder={props.placeholder}
        maxLength={props.maxLength ?? 256}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => text !== props.value && props.onCommit(text)}
        onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
      />
    </label>
  );
}

export function Toggle(props: { label: string; checked: boolean; onChange: (checked: boolean) => void; disabled?: boolean }) {
  return (
    <label className="check">
      <input type="checkbox" checked={props.checked} disabled={props.disabled} onChange={(e) => props.onChange(e.target.checked)} />
      {props.label}
    </label>
  );
}

export function Section({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="section">
      <h3>
        {title}
        {aside}
      </h3>
      {children}
    </section>
  );
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}
