import type { Ref } from 'react';

export default function CodeInput({
  inputRef,
  value,
  onChange,
}: {
  inputRef: Ref<HTMLInputElement>;
  value: string;
  onChange: (code: string) => void;
}) {
  return (
    <label className="q-auth-code">
      6 位验证码
      <input
        ref={inputRef}
        required
        value={value}
        inputMode="numeric"
        pattern="[0-9]{6}"
        autoComplete="one-time-code"
        enterKeyHint="done"
        onChange={(e) => onChange(e.target.value.replace(/\D/g, '').slice(0, 6))}
      />
    </label>
  );
}
