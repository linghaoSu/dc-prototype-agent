import type {
  CreateDevTicketRequest,
  DevTicketImportRequest,
  DevTicketImportResponse,
  DevTicketListResponse,
  DevTicketResponse,
  FeishuBotConfigDto,
  FeishuNotificationListResponse,
  SendFeishuBotNotificationRequest,
  SendFeishuBotNotificationResponse,
  SyncDevTicketRequest,
  UpdateFeishuBotConfigRequest,
} from '@open-design/contracts';

async function integrationRequest<T>(
  projectId: string,
  action: string,
  options: { method?: 'POST' | 'PUT'; body?: unknown; signal?: AbortSignal } = {},
): Promise<T> {
  const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/${action}`, {
    cache: 'no-store',
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.method ? {
      method: options.method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(options.body),
    } : {}),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) throw new Error(result?.error?.message ?? `HTTP ${response.status}`);
  return result as T;
}

export function loadWorkbenchTickets(projectId: string, reqId: string, signal: AbortSignal) {
  return integrationRequest<DevTicketListResponse>(projectId, `dev-tickets?reqId=${encodeURIComponent(reqId)}`, { signal });
}

export function createWorkbenchTicket(projectId: string, body: CreateDevTicketRequest) {
  return integrationRequest<DevTicketResponse>(projectId, 'dev-tickets', { method: 'POST', body });
}

export function syncWorkbenchTicket(projectId: string, ticketId: string, body: SyncDevTicketRequest) {
  return integrationRequest<DevTicketResponse>(projectId, `dev-tickets/${encodeURIComponent(ticketId)}/sync`, { method: 'POST', body });
}

export function importWorkbenchIntake(projectId: string, body: DevTicketImportRequest) {
  return integrationRequest<DevTicketImportResponse>(projectId, 'dev-tickets/import', { method: 'POST', body });
}

export function loadWorkbenchFeishuBot(projectId: string, signal: AbortSignal) {
  return integrationRequest<FeishuBotConfigDto>(projectId, 'feishu-bot', { signal });
}

export function loadWorkbenchFeishuNotifications(projectId: string, signal: AbortSignal) {
  return integrationRequest<FeishuNotificationListResponse>(projectId, 'feishu-bot/notifications', { signal });
}

export function updateWorkbenchFeishuBot(projectId: string, body: UpdateFeishuBotConfigRequest) {
  return integrationRequest<FeishuBotConfigDto>(projectId, 'feishu-bot', { method: 'PUT', body });
}

export function notifyWorkbenchFeishuBot(projectId: string, body: SendFeishuBotNotificationRequest) {
  return integrationRequest<SendFeishuBotNotificationResponse>(projectId, 'feishu-bot/notify', { method: 'POST', body });
}
