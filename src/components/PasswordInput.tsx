import React, { useId, useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';

interface PasswordInputProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type'> {
  toggleSubject?: string;
  toggleTestId?: string;
  controlledVisible?: boolean;
  onVisibleChange?: (next: boolean) => void;
}

export const PasswordInput: React.FC<PasswordInputProps> = ({
  id,
  className = '',
  toggleSubject = 'password',
  toggleTestId,
  controlledVisible,
  onVisibleChange,
  ...inputProps
}) => {
  const generatedId = useId();
  const inputId = id || generatedId;
  const [internalVisible, setInternalVisible] = useState(false);

  const isControlled = typeof controlledVisible === 'boolean';
  const visible = isControlled ? controlledVisible : internalVisible;

  const handleToggle = () => {
    const next = !visible;
    if (onVisibleChange) {
      onVisibleChange(next);
    }
    if (!isControlled) {
      setInternalVisible(next);
    }
  };

  const label = visible ? `Hide ${toggleSubject}` : `Show ${toggleSubject}`;

  return (
    <div className="relative">
      <input
        {...inputProps}
        id={inputId}
        type={visible ? 'text' : 'password'}
        className={`${className} pr-12`}
      />
      <button
        type="button"
        onClick={handleToggle}
        aria-label={label}
        aria-pressed={visible}
        aria-controls={inputId}
        title={label}
        data-testid={toggleTestId}
        className="vr-control-transition absolute right-1.5 top-1/2 -translate-y-1/2 min-h-[36px] min-w-[36px] flex items-center justify-center rounded-md text-[var(--vr-text-secondary)] hover:bg-[var(--vr-surface-secondary)] hover:text-[var(--vr-text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--vr-focus-ring)]"
      >
        {visible ? <EyeOff className="h-4 w-4" aria-hidden="true" /> : <Eye className="h-4 w-4" aria-hidden="true" />}
      </button>
    </div>
  );
};
