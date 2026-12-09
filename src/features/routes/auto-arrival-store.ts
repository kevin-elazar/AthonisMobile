import { store } from '@/services/store';
import { EMPTY_STATE, type DetectorState } from './arrival-detector';

/**
 * O que o detector de chegada guarda no aparelho entre uma leitura e outra.
 *
 * Fica no mesmo banco local da rota porque o GPS acorda o aplicativo em
 * segundo plano, sem tela: a memória do processo não sobrevive entre as
 * leituras, o banco sim.
 */

const STATE_KEY = 'autoArrival.state';
/** Hora em que o entregador saiu de cada parada sem dar baixa, por `rota:pedido`. */
const DEPARTURES_KEY = 'autoArrival.departures';
/** Paradas cuja chegada foi registrada pelo GPS, por `rota:pedido`. */
const AUTO_ARRIVALS_KEY = 'autoArrival.arrivals';

const key = (routeId: number, orderId: number) => `${routeId}:${orderId}`;

async function readJson<T>(name: string, fallback: T): Promise<T> {
  const raw = await store.getValue(name);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

const writeJson = (name: string, value: unknown) => store.setValue(name, JSON.stringify(value));

export async function loadDetectorState(routeId: number): Promise<DetectorState> {
  const salvo = await readJson<(DetectorState & { routeId?: number }) | null>(STATE_KEY, null);
  if (!salvo || salvo.routeId !== routeId) return EMPTY_STATE;
  return {
    orderId: salvo.orderId,
    enteredAt: salvo.enteredAt,
    lastInsideAt: salvo.lastInsideAt,
    autoArrived: salvo.autoArrived,
  };
}

export async function saveDetectorState(routeId: number, state: DetectorState): Promise<void> {
  await writeJson(STATE_KEY, { ...state, routeId });
}

export async function saveDeparture(routeId: number, orderId: number, at: string): Promise<void> {
  const mapa = await readJson<Record<string, string>>(DEPARTURES_KEY, {});
  mapa[key(routeId, orderId)] = at;
  await writeJson(DEPARTURES_KEY, mapa);
}

/** Hora em que ele saiu do endereço sem dar baixa, se o GPS percebeu. */
export async function departureSuggestion(routeId: number, orderId: number): Promise<string | null> {
  const mapa = await readJson<Record<string, string>>(DEPARTURES_KEY, {});
  return mapa[key(routeId, orderId)] ?? null;
}

export async function markAutoArrival(routeId: number, orderId: number): Promise<void> {
  const lista = await readJson<string[]>(AUTO_ARRIVALS_KEY, []);
  if (!lista.includes(key(routeId, orderId))) lista.push(key(routeId, orderId));
  await writeJson(AUTO_ARRIVALS_KEY, lista);
}

export async function isAutoArrival(routeId: number, orderId: number): Promise<boolean> {
  return (await readJson<string[]>(AUTO_ARRIVALS_KEY, [])).includes(key(routeId, orderId));
}

/** A parada recebeu baixa: a sugestão de horário não serve mais. */
export async function clearDeparture(routeId: number, orderId: number): Promise<void> {
  const mapa = await readJson<Record<string, string>>(DEPARTURES_KEY, {});
  if (!(key(routeId, orderId) in mapa)) return;
  delete mapa[key(routeId, orderId)];
  await writeJson(DEPARTURES_KEY, mapa);
}

/** Rota encerrada ou cancelada: esquece tudo o que o detector guardou dela. */
export async function clearRouteDetection(routeId: number): Promise<void> {
  const prefixo = `${routeId}:`;
  const saidas = await readJson<Record<string, string>>(DEPARTURES_KEY, {});
  const chegadas = await readJson<string[]>(AUTO_ARRIVALS_KEY, []);
  await writeJson(
    DEPARTURES_KEY,
    Object.fromEntries(Object.entries(saidas).filter(([chave]) => !chave.startsWith(prefixo))),
  );
  await writeJson(
    AUTO_ARRIVALS_KEY,
    chegadas.filter((chave) => !chave.startsWith(prefixo)),
  );
  await store.setValue(STATE_KEY, null);
}
