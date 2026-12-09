import { isFinalStop, type DriverRoute } from './model';

/**
 * Detecção de chegada e saída pelo GPS, para quando o entregador esquece o
 * aplicativo.
 *
 * Função pura: recebe a rota, o estado anterior e uma leitura, e devolve o
 * estado novo e o que aconteceu. Quem chama decide o que fazer — registrar a
 * chegada, avisar a saída. Os raios são os mesmos da API
 * (`route-metrics.calculator.ts`), para o app e o painel concordarem.
 */

/** Raio em volta do endereço dentro do qual o veículo "chegou". */
export const ARRIVAL_RADIUS_M = 60;

/** Maior que o de chegada: o GPS parado oscila, e com um raio só a borda "sairia" e "chegaria" de novo. */
export const DEPARTURE_RADIUS_M = 100;

/** Passar em frente não é chegar: precisa ficar no raio pelo menos isto. */
export const MIN_DWELL_MS = 60_000;

/** Leitura com incerteza maior que isto não decide nada. */
export const MAX_ACCURACY_M = 50;

export interface DetectorState {
  /** Parada em cujo raio o veículo está (ou null). */
  orderId: number | null;
  /** Primeira leitura dentro do raio: é a hora da chegada. */
  enteredAt: string | null;
  /** Última leitura dentro do raio: é a hora da saída. */
  lastInsideAt: string | null;
  /** A chegada desta visita já foi registrada pelo detector. */
  autoArrived: boolean;
}

export const EMPTY_STATE: DetectorState = {
  orderId: null,
  enteredAt: null,
  lastInsideAt: null,
  autoArrived: false,
};

export interface Reading {
  latitude: number;
  longitude: number;
  accuracy_m?: number | null;
  /** Hora da leitura (ISO). */
  at: string;
}

export type DetectorEvent =
  /** Ficou no raio de uma parada sem "Cheguei": registrar a chegada na hora em que entrou. */
  | { type: 'arrived'; orderId: number; at: string; reading: Reading }
  /** Saiu do endereço sem dar baixa: sugerir a baixa com a hora em que saiu. */
  | { type: 'departed'; orderId: number; at: string };

const EARTH_RADIUS_M = 6371000;

export function distanceMeters(
  a: { latitude: number; longitude: number },
  b: { latitude: number; longitude: number },
): number {
  const rad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = rad(b.latitude - a.latitude);
  const dLon = rad(b.longitude - a.longitude);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

const ms = (iso: string | null) => (iso ? new Date(iso).getTime() : NaN);

/** Parada aberta mais próxima dentro do raio de chegada. */
function stopInRange(route: DriverRoute, reading: Reading) {
  let melhor: { orderId: number; distancia: number } | null = null;
  for (const stop of route.stops) {
    if (isFinalStop(stop) || stop.latitude == null || stop.longitude == null) continue;
    const distancia = distanceMeters(reading, { latitude: stop.latitude, longitude: stop.longitude });
    if (distancia <= ARRIVAL_RADIUS_M && (!melhor || distancia < melhor.distancia)) {
      melhor = { orderId: stop.order_id, distancia };
    }
  }
  return melhor?.orderId ?? null;
}

export function evaluateReading(
  route: DriverRoute,
  previous: DetectorState,
  reading: Reading,
): { state: DetectorState; events: DetectorEvent[] } {
  if (route.status !== 'active') return { state: EMPTY_STATE, events: [] };
  if (reading.accuracy_m != null && reading.accuracy_m > MAX_ACCURACY_M) {
    return { state: previous, events: [] };
  }

  const events: DetectorEvent[] = [];
  let state = previous;

  if (state.orderId != null) {
    const stop = route.stops.find((item) => item.order_id === state.orderId);
    if (!stop || isFinalStop(stop) || stop.latitude == null || stop.longitude == null) {
      // Deu baixa (ou a parada saiu da rota): nada a acompanhar.
      state = EMPTY_STATE;
    } else {
      const distancia = distanceMeters(reading, { latitude: stop.latitude, longitude: stop.longitude });

      if (distancia <= ARRIVAL_RADIUS_M) {
        state = { ...state, lastInsideAt: reading.at };
        const ficou = ms(reading.at) - ms(state.enteredAt) >= MIN_DWELL_MS;
        if (ficou && !stop.arrived_at && !state.autoArrived && state.enteredAt) {
          events.push({ type: 'arrived', orderId: stop.order_id, at: state.enteredAt, reading });
          state = { ...state, autoArrived: true };
        }
        return { state, events };
      }

      if (distancia <= DEPARTURE_RADIUS_M) {
        // Entre os dois raios: ainda não saiu.
        return { state, events };
      }

      // Saiu. Só vira sugestão se ele de fato esteve lá (ficou o mínimo ou
      // marcou "Cheguei") e a parada continua sem baixa.
      const ficou = ms(state.lastInsideAt) - ms(state.enteredAt) >= MIN_DWELL_MS;
      if ((ficou || stop.arrived_at || state.autoArrived) && state.lastInsideAt) {
        events.push({ type: 'departed', orderId: stop.order_id, at: state.lastInsideAt });
      }
      state = EMPTY_STATE;
    }
  }

  // Fora de qualquer parada acompanhada: entrou no raio de alguma?
  const orderId = stopInRange(route, reading);
  if (orderId != null) {
    state = { orderId, enteredAt: reading.at, lastInsideAt: reading.at, autoArrived: false };
  }
  return { state, events };
}
