import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from 'react';
import { useAppContext } from '../context/AppContext';

export type RiskyActionType = 'download' | 'purchase' | 'external-send' | 'cli-execution';
export type RiskyAction = { id: string; type: RiskyActionType; title: string; details: string };
type GateContextValue = { pending: RiskyAction | null; requestApproval: (action: Omit<RiskyAction, 'id'>) => Promise<boolean>; decide: (approved: boolean) => void };
const GateContext = createContext<GateContextValue | null>(null);

export function ReviewerGateProvider({ children }: { children: ReactNode }) {
  const [pending, setPending] = useState<RiskyAction | null>(null);
  const [resolve, setResolve] = useState<((approved: boolean) => void) | null>(null);
  const currentAction = useRef<RiskyAction | null>(null);
  const requestApproval = useCallback((action: Omit<RiskyAction, 'id'>) => {
    if (currentAction.current) return Promise.resolve(false);
    const nextAction = { ...action, id: crypto.randomUUID() };
    currentAction.current = nextAction;
    setPending(nextAction);
    return new Promise<boolean>((done) => setResolve(() => done));
  }, []);
  const decide = useCallback((approved: boolean) => {
    const action = currentAction.current;
    if (action) void fetch('/api/review/action', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: action.type, approved }),
    }).catch(() => undefined);
    resolve?.(approved);
    currentAction.current = null;
    setResolve(null);
    setPending(null);
  }, [resolve]);
  const value = useMemo(() => ({ pending, requestApproval, decide }), [pending, requestApproval, decide]);
  return <GateContext.Provider value={value}>{children}<ReviewDialog /></GateContext.Provider>;
}
export function useReviewerGate() {
  const context = useContext(GateContext);
  if (!context) throw new Error('useReviewerGate must be used within ReviewerGateProvider');
  return context;
}

function ReviewDialog() {
  const { pending, decide } = useReviewerGate();
  const { t } = useAppContext();
  if (!pending) return null;
  return <div className="modal-backdrop" role="presentation"><section className="review-dialog" role="dialog" aria-modal="true" aria-labelledby="review-title">
    <div className="eyebrow">{t('reviewRequired')}</div><h2 id="review-title">{pending.title}</h2><p>{pending.details}</p>
    <div className="risk-label">{pending.type.replace('-', ' ')}</div>
    <div className="dialog-actions"><button className="button quiet" onClick={() => decide(false)}>{t('discard')}</button><button className="button primary" onClick={() => decide(true)}>{t('approve')}</button></div>
  </section></div>;
}
