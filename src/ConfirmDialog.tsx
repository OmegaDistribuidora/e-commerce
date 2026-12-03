import { useEffect, useRef, useState } from "react";
import { CircleAlert, Trash2, CircleX } from "lucide-react";

export type ConfirmOptions = {
  title: string;
  message?: React.ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: "danger" | "warning" | "primary";
  icon?: "cancel" | "delete" | "alert";
};

type Request = ConfirmOptions & { resolve: (value: boolean) => void };

let openDialog: ((request: Request) => void) | null = null;

// Substitui o window.confirm do navegador por um popup no visual da loja.
export function confirmDialog(options: ConfirmOptions): Promise<boolean> {
  return new Promise((resolve) => {
    if (!openDialog) {
      resolve(window.confirm([options.title, typeof options.message === "string" ? options.message : ""].filter(Boolean).join("\n\n")));
      return;
    }
    openDialog({ ...options, resolve });
  });
}

export function ConfirmDialogHost() {
  const [request, setRequest] = useState<Request | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    openDialog = (next) => setRequest((current) => {
      current?.resolve(false);
      return next;
    });
    return () => { openDialog = null; };
  }, []);

  useEffect(() => {
    if (!request) return;
    cancelRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") close(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  function close(value: boolean) {
    setRequest((current) => {
      current?.resolve(value);
      return null;
    });
  }

  if (!request) return null;
  const tone = request.tone || "danger";
  const Icon = request.icon === "delete" ? Trash2 : request.icon === "cancel" ? CircleX : CircleAlert;

  return (
    <div className="confirm-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) close(false); }}>
      <section className={`confirm-dialog ${tone}`} role="alertdialog" aria-modal="true" aria-labelledby="confirm-dialog-title" aria-describedby="confirm-dialog-message">
        <span className="confirm-dialog-icon"><Icon /></span>
        <h2 id="confirm-dialog-title">{request.title}</h2>
        {request.message && <div id="confirm-dialog-message" className="confirm-dialog-message">{request.message}</div>}
        <footer>
          <button type="button" ref={cancelRef} className="confirm-dialog-cancel" onClick={() => close(false)}>
            {request.cancelLabel || "Voltar"}
          </button>
          <button type="button" className="confirm-dialog-confirm" onClick={() => close(true)}>
            {request.confirmLabel || "Confirmar"}
          </button>
        </footer>
      </section>
    </div>
  );
}
