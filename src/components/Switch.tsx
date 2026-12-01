/** A settings row with a label, a hint and an on/off switch. */
export function Switch({
  label,
  hint,
  checked,
  disabled = false,
  onChange,
}: {
  label: string;
  hint: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <label className={`set-switch ${disabled ? "is-disabled" : ""}`}>
      <span className="set-switch-text">
        <span className="set-switch-label">{label}</span>
        <span className="set-switch-hint">{hint}</span>
      </span>
      <input
        type="checkbox"
        role="switch"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span className="set-switch-track" aria-hidden="true" />
    </label>
  );
}
