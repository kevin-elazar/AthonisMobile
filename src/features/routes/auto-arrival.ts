import { formatTime } from '@/lib/format';
import { notifyStop } from '@/services/notifications';
import { store } from '@/services/store';
import { performRouteAction } from './actions';
import { evaluateReading, type Reading } from './arrival-detector';
import {
  loadDetectorState,
  markAutoArrival,
  saveDeparture,
  saveDetectorState,
} from './auto-arrival-store';

/**
 * Chegada automática e lembrete de baixa, a partir das leituras de GPS.
 *
 * Chamado pela tarefa de rastreamento a cada lote de leituras, inclusive com
 * o aplicativo fechado:
 * - ficou 1 min no endereço sem tocar "Cheguei" → a chegada é registrada com
 *   a hora em que ele entrou no raio (origem "auto") e um aviso confirma;
 * - saiu do endereço sem dar baixa → a hora da saída fica guardada como
 *   sugestão e um aviso pede a baixa. A entrega nunca é registrada sozinha:
 *   só o entregador sabe se entregou.
 */
export async function handleLocations(routeId: number, readings: Reading[]): Promise<void> {
  let route = await store.getRoute(routeId);
  if (!route || route.status !== 'active' || readings.length === 0) return;

  let state = await loadDetectorState(routeId);

  for (const reading of readings) {
    const result = evaluateReading(route, state, reading);
    state = result.state;

    for (const event of result.events) {
      const stop = route.stops.find((item) => item.order_id === event.orderId);
      const nome = stop?.client_name ?? stop?.title ?? `Parada ${event.orderId}`;

      if (event.type === 'arrived') {
        try {
          route = await performRouteAction({
            kind: 'stop_arrive',
            routeId,
            orderId: event.orderId,
            occurredAt: event.at,
            source: 'auto',
            position: {
              latitude: event.reading.latitude,
              longitude: event.reading.longitude,
              ...(event.reading.accuracy_m != null ? { accuracy_m: event.reading.accuracy_m } : {}),
            },
          });
          await markAutoArrival(routeId, event.orderId);
          await notifyStop('Chegada registrada', `${nome} às ${formatTime(event.at)}, pelo GPS.`, {
            routeId,
            orderId: event.orderId,
          });
        } catch {
          // A parada pode ter recebido baixa no meio do caminho: nada a registrar.
        }
      } else {
        await saveDeparture(routeId, event.orderId, event.at);
        await notifyStop(
          'Você saiu sem registrar a baixa',
          `${nome}: saída às ${formatTime(event.at)}. Toque para registrar a entrega ou a ocorrência.`,
          { routeId, orderId: event.orderId },
        );
      }
    }
  }

  await saveDetectorState(routeId, state);
}
