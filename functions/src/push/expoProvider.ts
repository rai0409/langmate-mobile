import {
  classifyProviderCode,
  type PushPayload,
  type PushProvider,
  type PushResult,
  type PushTarget,
  type ReceiptResult,
} from './provider';

type ExpoTicket = { status?: string; id?: string; details?: { error?: string } };
type ExpoReceipt = { status?: string; details?: { error?: string } };

export class ExpoPushProvider implements PushProvider {
  readonly name = 'expo';

  constructor(
    private readonly accessToken: string,
    private readonly transport: typeof fetch,
  ) {}

  async sendPushBatch(targets: PushTarget[], payload: PushPayload): Promise<PushResult[]> {
    const response = await this.transport('https://exp.host/--/api/v2/push/send', {
      method: 'POST',
      signal: AbortSignal.timeout(10_000),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.accessToken}` },
      body: JSON.stringify(
        targets.map((target) => ({
          to: target.token,
          title: payload.title,
          body: payload.body,
          data: payload.data,
        })),
      ),
    });
    if (response.status === 401 || response.status === 403)
      return targets.map((target) =>
        normalizeTicket(target, { status: 'error', details: { error: 'InvalidCredentials' } }),
      );
    if (!response.ok) throw new Error(`Expo HTTP ${response.status}`);
    const body = (await response.json()) as { data?: ExpoTicket[] };
    if (!Array.isArray(body.data) || body.data.length !== targets.length) {
      throw new Error('Incomplete Expo acceptance response');
    }
    return targets.map((target, index) => normalizeTicket(target, body.data?.[index]));
  }

  async getReceipts(ticketIds: string[]): Promise<ReceiptResult[]> {
    if (ticketIds.length === 0) return [];
    const response = await this.transport('https://exp.host/--/api/v2/push/getReceipts', {
      method: 'POST',
      signal: AbortSignal.timeout(10_000),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.accessToken}` },
      body: JSON.stringify({ ids: ticketIds }),
    });
    if (!response.ok) throw new Error(`Expo receipts HTTP ${response.status}`);
    const body = (await response.json()) as { data?: Record<string, ExpoReceipt> };
    return ticketIds.map((ticketId) => normalizeReceipt(ticketId, body.data?.[ticketId]));
  }
}

export function normalizeTicket(target: PushTarget, ticket: ExpoTicket | undefined): PushResult {
  const code = ticket?.details?.error;
  if (
    ticket?.status !== 'error' &&
    !(
      ticket?.status === 'ok' &&
      typeof ticket.id === 'string' &&
      ticket.id.trim() &&
      ticket.id.length <= 256
    )
  )
    return {
      target,
      ok: false,
      retryable: false,
      permanent: false,
      invalidToken: false,
      code: 'acceptance_unknown',
    };
  if (ticket?.status === 'ok' && ticket.id)
    return {
      target,
      ok: true,
      retryable: false,
      permanent: false,
      invalidToken: false,
      ticketId: ticket.id,
    };
  return { target, ok: false, code, ...classifyProviderCode(code) };
}

export function normalizeReceipt(
  ticketId: string,
  receipt: ExpoReceipt | undefined,
): ReceiptResult {
  if (!receipt || (receipt.status !== 'ok' && receipt.status !== 'error')) {
    return {
      ticketId,
      ok: false,
      retryable: true,
      permanent: false,
      invalidToken: false,
      code: 'ReceiptUnavailable',
    };
  }
  const code = receipt.details?.error;
  if (receipt?.status === 'ok')
    return { ticketId, ok: true, retryable: false, permanent: false, invalidToken: false };
  return { ticketId, ok: false, code, ...classifyProviderCode(code) };
}
