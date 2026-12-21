import React from 'react';
import { CloseIcon } from './Icons';
import type { ToastState } from './types';

export default function Toast({
  toast,
  onDismiss,
}: {
  toast: ToastState | null;
  onDismiss: () => void;
}) {
  if (!toast) return null;

  return (
    <div className="toast-region">
      <div className="toast-card" role="status" aria-live="polite">
        <span className="toast-text">{toast.message}</span>
        {toast.actions && toast.actions.length > 0 && (
          <div className="toast-actions">
            {toast.actions.map((action, index) => (
              <button
                key={`${toast.id}-${index}-${action.label}`}
                type="button"
                className={
                  action.variant === 'secondary'
                    ? 'toast-action-secondary'
                    : 'toast-action-primary'
                }
                onClick={() => void action.onClick()}
              >
                {action.label}
              </button>
            ))}
          </div>
        )}
        <button
          type="button"
          className="toast-dismiss"
          aria-label="Dismiss notification"
          onClick={onDismiss}
        >
          <CloseIcon size={16} />
        </button>
      </div>
    </div>
  );
}
