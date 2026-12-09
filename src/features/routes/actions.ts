import { applyAction } from '@/features/sync/apply';
import type { NewOutboxItem, OutboxKind, OutboxPayload } from '@/features/sync/model';
import { uuid } from '@/lib/uuid';
import { lastKnownPosition, startTracking, stopTracking } from '@/services/location/tracking';
import { store } from '@/services/store';
import { requestNotificationPermission } from '@/services/notifications';
import { refreshSyncCounts, requestSync } from '@/services/sync';
import { clearDeparture, clearRouteDetection } from './auto-arrival-store';
import { isFinalStop, type DriverRoute, type OccurrenceType } from './model';

export interface RouteActionInput {
  kind: OutboxKind;
  routeId: number;
  orderId?: number;
  notes?: string;
  occurrenceType?: OccurrenceType;
  /** Obrigatório no cancelamento da rota. */
  reason?: string;
  /** Hora do fato, quando não é a do toque: chegada detectada pelo GPS ou saída sugerida. */
  occurredAt?: string;
  /** Ausente = toque do entregador. */
  source?: 'auto' | 'suggested';
  /** Posição da leitura que detectou a chegada, no lugar da última conhecida. */
  position?: { latitude: number; longitude: number; accuracy_m?: number };
}

/**
 * Confere, com a cópia local, o que o servidor também vai conferir. Recusar
 * aqui evita pôr na fila uma ação que só seria rejeitada horas depois,
 * quando o entregador já não está na frente do cliente.
 */
function validate(route: DriverRoute, input: RouteActionInput): void {
  const stop = input.orderId
    ? route.stops.find((item) => item.order_id === input.orderId)
    : undefined;

  switch (input.kind) {
    case 'route_start':
      if (route.status !== 'planned') throw new Error('Esta rota já foi iniciada.');
      if (route.stops.length === 0) throw new Error('A rota não tem paradas.');
      return;

    case 'route_cancel':
      if (route.status !== 'active')
        throw new Error('Só é possível cancelar uma rota em andamento.');
      if (!input.reason || input.reason.trim().length < 3) {
        throw new Error('Informe o motivo do cancelamento.');
      }
      return;

    case 'route_finish': {
      if (route.status !== 'active') throw new Error('A rota não está em andamento.');
      const abertas = route.stops.filter((item) => !isFinalStop(item)).length;
      if (abertas > 0) {
        throw new Error(
          `Ainda há ${abertas} parada(s) sem baixa. Registre a entrega ou a ocorrência de cada uma.`,
        );
      }
      return;
    }

    default:
      if (route.status !== 'active') throw new Error('Inicie a rota antes de registrar paradas.');
      if (!stop) throw new Error('Esta parada não faz parte da rota.');
      if (isFinalStop(stop)) throw new Error('Esta parada já foi encerrada.');
      if (input.kind === 'stop_fail' && !input.occurrenceType) {
        throw new Error('Informe o motivo da ocorrência.');
      }
  }
}

/** Ações em andamento por rota: cada nova espera a anterior da mesma rota. */
const chains = new Map<number, Promise<unknown>>();

/**
 * Registra uma ação do entregador.
 *
 * Grava primeiro no aparelho — fila e rota já atualizada, na mesma transação
 * — e só então tenta a rede. A tela não espera o servidor: sem sinal, a ação
 * fica na fila e sobe sozinha depois, com a hora em que foi feita.
 *
 * As ações de uma mesma rota acontecem uma de cada vez, e cada uma relê e
 * valida a rota só quando chega a sua vez: um toque duplo em "Iniciar rota"
 * enfileira uma saída só; o segundo toque é recusado pela validação.
 */
export function performRouteAction(input: RouteActionInput): Promise<DriverRoute> {
  const previous = chains.get(input.routeId) ?? Promise.resolve();
  const result = previous.then(() => perform(input));
  const tail = result.catch(() => undefined);
  chains.set(input.routeId, tail);
  void tail.then(() => {
    if (chains.get(input.routeId) === tail) chains.delete(input.routeId);
  });
  return result;
}

async function perform(input: RouteActionInput): Promise<DriverRoute> {
  const route = await store.getRoute(input.routeId);
  if (!route) throw new Error('Rota não encontrada neste aparelho. Atualize a lista.');

  validate(route, input);

  // Uma rota por vez: o GPS acompanha uma rota só, e duas em andamento
  // embaralham trajeto, horários e indicadores.
  if (input.kind === 'route_start') {
    const { routes } = await store.getRoutes();
    const outra = routes.find((item) => item.route_id !== input.routeId && item.status === 'active');
    if (outra) {
      throw new Error(
        `A rota #${outra.route_id} ainda está em andamento. Encerre ou cancele essa rota antes de iniciar outra.`,
      );
    }
  }

  // A hora é a do toque (ou a detectada/sugerida); a posição, a última
  // conhecida, sem esperar o GPS.
  const occurredAt = input.occurredAt ?? new Date().toISOString();
  const position = input.position ?? (await lastKnownPosition());

  const payload: OutboxPayload = {
    occurred_at: occurredAt,
    ...position,
    ...(input.notes?.trim() ? { notes: input.notes.trim() } : {}),
    ...(input.kind === 'stop_fail' ? { occurrence_type: input.occurrenceType } : {}),
    ...(input.kind === 'route_cancel' ? { reason: input.reason?.trim() } : {}),
    ...(input.source ? { source: input.source } : {}),
  };

  const item: NewOutboxItem = {
    id: uuid(),
    route_id: input.routeId,
    order_id: input.orderId ?? null,
    kind: input.kind,
    payload,
  };

  const updated = applyAction(route, item);
  await store.enqueue(item, updated);

  if (input.kind === 'route_start') {
    await startTracking(input.routeId);
    // Com a tela na mão: é agora que o Android deixa pedir a permissão.
    void requestNotificationPermission();
  }
  if (input.kind === 'route_finish' || input.kind === 'route_cancel') {
    await stopTracking();
    await clearRouteDetection(input.routeId);
  }
  if ((input.kind === 'stop_deliver' || input.kind === 'stop_fail') && input.orderId) {
    await clearDeparture(input.routeId, input.orderId);
  }

  await refreshSyncCounts();
  void requestSync();

  return updated;
}
