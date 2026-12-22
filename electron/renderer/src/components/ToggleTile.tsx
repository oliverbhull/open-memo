export const ToggleTile = ({ title, description, checked, disabled = false, experimental = false, requires, onChange }: {
  title: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  experimental?: boolean;
  requires?: string;
  onChange: (checked: boolean) => void;
}) => (
  <label className="settings-tile settings-toggle-tile" data-active={checked && !disabled} data-disabled={disabled}>
    <span className="settings-tile__top">
      <span className="settings-tile__title">{title}</span>
      <input type="checkbox" role="switch" checked={checked} disabled={disabled}
        onChange={event => onChange(event.target.checked)} aria-label={title} />
      <span className="settings-switch" aria-hidden="true" />
    </span>
    <span className="settings-tile__description">{description}</span>
    {((disabled && requires) || experimental) && <span className="settings-tile__state">{disabled && requires ? `${experimental ? 'Experimental · ' : ''}Requires ${requires}` : 'Experimental'}</span>}
  </label>
);
