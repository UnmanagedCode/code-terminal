// A command to run elsewhere, with a button that copies it.
import { useEffect, useRef, useState } from 'react';

const COPIED_MS = 2000;

export function CommandLine({ command }: { command: string }) {
  const code = useRef<HTMLElement>(null);
  const [result, setResult] = useState<{ command: string; copied: boolean } | null>(null);
  const copied = result?.command === command ? result.copied : null;

  useEffect(() => {
    if (!result?.copied) return;
    const timer = setTimeout(() => setResult(null), COPIED_MS);
    return () => clearTimeout(timer);
  }, [result]);

  const copy = async () => {
    let ok = true;
    try {
      // There is no `navigator.clipboard` on a plain-http page that is not on loopback.
      await navigator.clipboard.writeText(command);
    } catch {
      // Selects the command where it stands: a modal dialog leaves the rest of the document inert,
      // so a textarea appended to the body could not be selected.
      const selection = window.getSelection()!;
      selection.selectAllChildren(code.current!);
      ok = document.execCommand?.('copy') === true;
      if (ok) selection.removeAllRanges();
    }
    setResult({ command, copied: ok });
  };

  return (
    <div className="command">
      <div className="command-row">
        <code ref={code}>{command}</code>
        <button type="button" className="button button-outline" aria-label={`Copy ${command}`} onClick={() => void copy()}>{copied ? 'Copied' : 'Copy'}</button>
      </div>
      <span role="status" className={copied === false ? 'command-failed' : 'sr-only'}>
        {copied === null ? '' : copied ? 'Copied' : 'Not copied. The command is selected: copy it yourself.'}
      </span>
    </div>
  );
}
