import * as Notifications from 'expo-notifications';
import type { DriverRoute } from '@/features/routes/model';
import { store } from '@/services/store';
import { performRouteAction } from '../actions';
import {
  ARRIVAL_RADIUS_M,
  EMPTY_STATE,
  evaluateReading,
  type DetectorState,
  type Reading,
} from '../arrival-detector';
import { handleLocations } from '../auto-arrival';
import { departureSuggestion, isAutoArrival } from '../auto-arrival-store';

jest.mock('@/services/store', () => {
  const { MemoryStore: Store } = jest.requireActual('@/services/store/memory-store');
  return { store: new Store() };
});

jest.mock('@/services/location/tracking', () => ({
  lastKnownPosition: jest.fn(async () => undefined),
  startTracking: jest.fn(async () => 'background'),
  stopTracking: jest.fn(async () => undefined),
}));

jest.mock('@/services/sync', () => ({
  refreshSyncCounts: jest.fn(async () => undefined),
  requestSync: jest.fn(async () => undefined),
}));

let mockCounter = 0;
jest.mock('@/lib/uuid', () => ({
  uuid: () => {
    mockCounter += 1;
    return `evt-${mockCounter}`;
  },
}));

/** 0,001 grau de latitude ≈ 111,19 m. */
const GRAU_M = 111194.9;
const BASE = { latitude: -26.5, longitude: -49.0 };
const T0 = Date.parse('2026-10-08T14:00:00.000Z');
const em = (segundos: number) => new Date(T0 + segundos * 1000).toISOString();

/** Leitura `metros` ao norte da parada 1, `segundos` depois de T0. */
const leitura = (segundos: number, metros: number, extra: Partial<Reading> = {}): Reading => ({
  latitude: BASE.latitude + metros / GRAU_M,
  longitude: BASE.longitude,
  accuracy_m: 8,
  at: em(segundos),
  ...extra,
});

const rota = (overrides: Partial<DriverRoute['stops'][number]> = {}): DriverRoute =>
  ({
    route_id: 7,
    status: 'active',
    planned_date: '2026-10-08',
    region: null,
    simulated: false,
    total_distance_m: null,
    total_duration_min: null,
    started_at: em(-600),
    finished_at: null,
    vehicle: null,
    stops: [
      {
        order_id: 71,
        stop_sequence: 1,
        status: 'in_route',
        client_name: 'Mercado Bom Preço',
        title: 'Pedido 71',
        latitude: BASE.latitude,
        longitude: BASE.longitude,
        arrived_at: null,
        completed_at: null,
        ...overrides,
      },
      {
        order_id: 72,
        stop_sequence: 2,
        status: 'in_route',
        title: 'Pedido 72',
        // 2 km ao norte: longe da primeira.
        latitude: BASE.latitude + 2000 / GRAU_M,
        longitude: BASE.longitude,
        arrived_at: null,
        completed_at: null,
      },
    ],
  }) as unknown as DriverRoute;

/** Aplica uma sequência de leituras ao detector puro. */
function percorrer(route: DriverRoute, leituras: Reading[]) {
  let state: DetectorState = EMPTY_STATE;
  const eventos = [];
  for (const item of leituras) {
    const result = evaluateReading(route, state, item);
    state = result.state;
    eventos.push(...result.events);
  }
  return { state, eventos };
}

describe('detector de chegada e saída', () => {
  it('ficou 1 min no endereço: chegada na hora em que entrou no raio', () => {
    const { eventos } = percorrer(rota(), [
      leitura(0, 500),
      leitura(30, 40),
      leitura(60, 10),
      leitura(90, 5),
    ]);
    expect(eventos).toEqual([
      expect.objectContaining({ type: 'arrived', orderId: 71, at: em(30) }),
    ]);
  });

  it('passar em frente não é chegar', () => {
    const { eventos } = percorrer(rota(), [leitura(0, 500), leitura(20, 30), leitura(40, 400)]);
    expect(eventos).toEqual([]);
  });

  it('saiu sem baixa: sugere a hora da última leitura no endereço', () => {
    const { eventos } = percorrer(rota(), [
      leitura(0, 30),
      leitura(60, 10),
      leitura(300, 15),
      leitura(330, 80), // entre os raios: ainda não saiu
      leitura(360, 300),
    ]);
    expect(eventos.map((e) => e.type)).toEqual(['arrived', 'departed']);
    expect(eventos[1]).toMatchObject({ type: 'departed', orderId: 71, at: em(300) });
  });

  it('com "Cheguei" tocado, não registra de novo, mas avisa a saída', () => {
    const { eventos } = percorrer(rota({ arrived_at: em(10) }), [
      leitura(0, 20),
      leitura(90, 10),
      leitura(120, 500),
    ]);
    expect(eventos.map((e) => e.type)).toEqual(['departed']);
  });

  it('parada com baixa não gera nada', () => {
    const { eventos } = percorrer(rota({ status: 'delivered', completed_at: em(0) }), [
      leitura(0, 10),
      leitura(120, 10),
      leitura(200, 500),
    ]);
    expect(eventos).toEqual([]);
  });

  it('leitura imprecisa não decide nada', () => {
    const { eventos } = percorrer(rota(), [
      leitura(0, 10, { accuracy_m: 120 }),
      leitura(120, 10, { accuracy_m: 120 }),
    ]);
    expect(eventos).toEqual([]);
  });

  it('o raio de chegada é o mesmo da API', () => {
    expect(ARRIVAL_RADIUS_M).toBe(60);
  });
});

describe('chegada automática no aparelho', () => {
  beforeEach(async () => {
    mockCounter = 0;
    jest.mocked(Notifications.scheduleNotificationAsync).mockClear();
    await store.clear();
    await store.replaceRoutes('2026-10-08', [rota()], em(-700));
  });

  it('registra a chegada pela fila, com origem "auto", e avisa', async () => {
    await handleLocations(7, [leitura(0, 500), leitura(30, 40)]);
    // O app foi acordado de novo pelo GPS: o estado veio do banco local.
    await handleLocations(7, [leitura(95, 10)]);

    const fila = await store.listOutbox();
    expect(fila).toHaveLength(1);
    expect(fila[0]).toMatchObject({
      kind: 'stop_arrive',
      order_id: 71,
      payload: expect.objectContaining({ occurred_at: em(30), source: 'auto' }),
    });
    expect((await store.getRoute(7))?.stops[0].arrived_at).toBe(em(30));
    expect(await isAutoArrival(7, 71)).toBe(true);
    expect(Notifications.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({
          title: 'Chegada registrada',
          data: { routeId: 7, orderId: 71 },
        }),
      }),
    );
  });

  it('saída sem baixa vira sugestão; a baixa usa a hora da saída e limpa a sugestão', async () => {
    await handleLocations(7, [leitura(0, 20), leitura(70, 10), leitura(240, 12), leitura(270, 400)]);

    expect(await departureSuggestion(7, 71)).toBe(em(240));
    expect(Notifications.scheduleNotificationAsync).toHaveBeenLastCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({ title: 'Você saiu sem registrar a baixa' }),
      }),
    );

    await performRouteAction({
      kind: 'stop_deliver',
      routeId: 7,
      orderId: 71,
      occurredAt: em(240),
      source: 'suggested',
    });

    const baixa = (await store.listOutbox()).find((item) => item.kind === 'stop_deliver');
    expect(baixa?.payload).toMatchObject({ occurred_at: em(240), source: 'suggested' });
    expect(await departureSuggestion(7, 71)).toBeNull();
  });

  it('não faz nada com a rota parada ou encerrada', async () => {
    await store.replaceRoutes('2026-10-08', [{ ...rota(), status: 'planned' }], em(-700));
    await handleLocations(7, [leitura(0, 10), leitura(120, 10)]);
    expect(await store.listOutbox()).toHaveLength(0);
  });
});
