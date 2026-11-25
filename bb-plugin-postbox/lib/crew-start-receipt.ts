import { validInputHttp } from '../vendor/plugin-contracts.mjs';

/** A caller may report a start only after receiving the complete creation receipt. */
export interface CrewStartReceipt {
  id: string;
  state: string;
  createdAt: string;
  supervision?: 'supervised' | 'unbound';
  supervisionReason?: string;
  initialDispatch?: "retry_scheduled" | "deferred";
}

export const START_RESPONSE_UNCERTAIN =
  'Crew start response is missing or invalid. Start is non-idempotent: another call requests a new launch. ' +
  'Inspect the original run and native dispatch before acting. Originating supervised callers should use ' +
  'postbox_supervision and paginate all results. An empty page, planning state, or unknownDispatch=false ' +
  'does not prove that no planner started. Do not automatically resend Start or replace an unresolved launch.';

export function isCrewStartReceipt(value: unknown, supervised: boolean, strict = false): value is CrewStartReceipt {
  if (strict) return validInputHttp(supervised ? 'SupervisedStartReceipt' : 'UnboundStartReceipt', value);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const receipt = value as Record<string, unknown>;
  if (
    typeof receipt.id !== 'string' || !/^[A-Za-z0-9_:.-]{1,200}$/.test(receipt.id) ||
    typeof receipt.state !== 'string' ||
    !['planning', 'executing', 'reviewing', 'paused', 'done', 'stopped', 'failed'].includes(receipt.state) ||
    typeof receipt.createdAt !== 'string' || receipt.createdAt.length > 100 ||
    !Number.isFinite(Date.parse(receipt.createdAt)) ||
    new Date(receipt.createdAt).toISOString() !== receipt.createdAt
  ) return false;
  if (supervised ? receipt.supervision !== 'supervised' :
      receipt.supervision !== undefined && receipt.supervision !== 'unbound') return false;
  return receipt.supervisionReason === undefined ||
    (typeof receipt.supervisionReason === 'string' && receipt.supervisionReason.trim().length > 0 &&
      receipt.supervisionReason.length <= 4096);
}
