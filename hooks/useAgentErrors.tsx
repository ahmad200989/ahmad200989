import { ReactNode, useEffect, useRef } from 'react';
import { toast as sonnerToast } from 'sonner';
import { useAgent, useSessionContext } from '@livekit/components-react';
import { WarningIcon } from '@phosphor-icons/react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { requestSessionRecovery } from '@/lib/agents-ui/session-recovery';

interface ToastProps {
  title: ReactNode;
  description: ReactNode;
}

function toastAlert(toast: ToastProps) {
  const { title, description } = toast;

  return sonnerToast.custom(
    (id) => (
      <Alert onClick={() => sonnerToast.dismiss(id)} className="bg-accent w-full md:w-[364px]">
        <WarningIcon weight="bold" />
        <AlertTitle>{title}</AlertTitle>
        {description && <AlertDescription>{description}</AlertDescription>}
      </Alert>
    ),
    { duration: 10_000 }
  );
}

export function useAgentErrors() {
  const agent = useAgent();
  const { isConnected } = useSessionContext();
  const handledFailureRef = useRef<string | null>(null);
  const failureKey = (agent.failureReasons ?? []).join('\n');

  useEffect(() => {
    if (!isConnected) {
      handledFailureRef.current = null;
      return;
    }
    if (agent.state !== 'failed') return;

    const key = `${agent.state}:${failureKey}`;
    if (handledFailureRef.current === key) return;
    handledFailureRef.current = key;

    const reasons = failureKey ? failureKey.split('\n') : [];
    toastAlert({
      title: 'Session interrupted',
      description: (
        <>
          {reasons.length > 1 && (
            <ul className="list-inside list-disc">
              {reasons.map((reason) => (
                <li key={reason}>{reason}</li>
              ))}
            </ul>
          )}
          {reasons.length === 1 && <p className="w-full">{reasons[0]}</p>}
          <p className="w-full">Reconnecting automatically…</p>
        </>
      ),
    });

    // Hand off to the view controller's auto-recovery loop, which ends this
    // call and starts a fresh one (new token/room, fresh agent) with backoff.
    // One request per failure; the dedupe ref above prevents repeated triggers.
    requestSessionRecovery('agent-failed');
  }, [agent.state, failureKey, isConnected]);
}
