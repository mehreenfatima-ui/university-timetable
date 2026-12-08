import { useEffect } from "react";

export const Spinner = ({ label = "Loading…" }) => (
  <div className="spinner-row" role="status"><span className="spinner" />{label}</div>
);
export const EmptyState = ({ title, children }) => (
  <div className="empty"><strong>{title}</strong>{children && <p>{children}</p>}</div>
);
export const ErrorBox = ({ error, onRetry }) =>
  error ? (
    <div className="alert error" role="alert">
      <span>{typeof error === "string" ? error : error.message}</span>
      {onRetry && <button className="btn small" onClick={onRetry}>Retry</button>}
    </div>
  ) : null;
export const Badge = ({ tone = "grey", children, title }) => <span className={`badge ${tone}`} title={title}>{children}</span>;
export const Card = ({ title, actions, children, className = "" }) => (
  <section className={`card ${className}`}>
    {(title || actions) && (
      <header className="card-head"><h3>{title}</h3><div className="row gap">{actions}</div></header>
    )}
    {children}
  </section>
);
export const Stat = ({ label, value, tone }) => (
  <div className={`stat ${tone || ""}`}><span className="stat-value">{value}</span><span className="stat-label">{label}</span></div>
);

export function Modal({ title, onClose, children, footer, wide }) {
  useEffect(() => {
    const h = (e) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [onClose]);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${wide ? "wide" : ""}`} role="dialog" aria-modal="true" aria-label={title}>
        <header className="modal-head"><h3>{title}</h3><button className="icon-btn" onClick={onClose} aria-label="Close">×</button></header>
        <div className="modal-body">{children}</div>
        {footer && <footer className="modal-foot">{footer}</footer>}
      </div>
    </div>
  );
}
export function ConfirmDialog({ title, children, confirmLabel = "Confirm", busy, danger, onConfirm, onCancel }) {
  return (
    <Modal title={title} onClose={onCancel}
      footer={<>
        <button className="btn" onClick={onCancel} disabled={busy}>Cancel</button>
        <button className={`btn ${danger ? "danger" : "primary"}`} onClick={onConfirm} disabled={busy}>{busy ? "Working…" : confirmLabel}</button>
      </>}>
      {children}
    </Modal>
  );
}
export const DataTable = ({ children, className = "" }) => <div className={`table-wrap ${className}`}><table className="data">{children}</table></div>;
