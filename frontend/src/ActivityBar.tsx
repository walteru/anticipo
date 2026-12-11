import { explorerUrl } from "./chain.js";
import type { Activity } from "./useAnticipo.js";

const STEP_TEXT: Record<Activity["step"], string> = {
  building: "Preparing the transaction…",
  signing: "Review and sign it in your wallet.",
  confirming: "Sent. Waiting for a block, usually under a minute…",
  done: "Done.",
  slow: "It may have been sent, but it is not confirmed yet. Doing it again could pay twice: check the transaction first.",
  failed: "It did not go through.",
};

/** The transaction in progress, or how the last one ended. */
export function ActivityBar({ activity, onDismiss }: {
  activity: Activity | undefined;
  onDismiss: () => void;
}) {
  const ended = activity !== undefined && ["done", "slow", "failed"].includes(activity.step);
  const link = activity?.txHash && explorerUrl(activity.txHash);
  return (
    <div className="activity" role="status" data-step={activity?.step}>
      {activity !== undefined && (
        <div>
          <p>
            <b>{activity.label}</b>
            <span>{activity.error ?? STEP_TEXT[activity.step]}</span>
            {link && (
              <a href={link} target="_blank" rel="noreferrer">
                See the transaction
              </a>
            )}
          </p>
          {ended && (
            <button type="button" onClick={onDismiss}>
              Close
            </button>
          )}
        </div>
      )}
    </div>
  );
}
