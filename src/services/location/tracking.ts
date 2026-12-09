import NetInfo from '@react-native-community/netinfo';
import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import { getLocationConsent } from '@/features/consent/location-consent';
import type { PingRow } from '@/features/sync/model';
import { uuid } from '@/lib/uuid';
import { store } from '@/services/store';
import { ensureSessionLoaded } from '@/services/session';
import { requestSync } from '@/services/sync';

/**
 * Rastreamento de GPS de uma rota em andamento.
 *
 * Liga na saída e desliga no encerramento: fora de uma rota ativa o
 * aplicativo não lê a posição de ninguém. No Android o rastreamento roda
 * como serviço em primeiro plano, com notificação fixa, que é o que o
 * sistema exige para continuar lendo o GPS com a tela apagada.
 *
 * Nada é lido sem o consentimento registrado do motorista logado (LGPD):
 * a permissão do sistema sozinha não basta.
 */

const TASK_NAME = 'athonis-route-tracking';
const ROUTE_KEY = 'tracking.routeId';

/**
 * Uma leitura a cada 5 s, desde que o veículo tenha andado 10 m.
 *
 * No Android as duas condições valem juntas: com 15 s e 50 m, a 60 km/h, os
 * pontos ficavam 250 m distantes e o trajeto no mapa cortava quarteirões.
 * Parado, o filtro de distância segura as leituras repetidas.
 */
export const TIME_INTERVAL_MS = 5_000;
export const DISTANCE_INTERVAL_M = 10;

/**
 * A tarefa de GPS pede sincronização a cada leitura; o envio em si acontece
 * no máximo a cada 20 s, para o painel acompanhar quase ao vivo sem abrir
 * uma conexão a cada leitura.
 */
export const SYNC_MIN_INTERVAL_MS = 20_000;

export type TrackingMode =
  /** Serviço em segundo plano: continua com a tela apagada. */
  | 'background'
  /** Só com o aplicativo aberto (permissão "sempre" negada, ou Expo Go). */
  | 'foreground'
  /** Sem permissão de localização: a rota segue, sem medição de trajeto. */
  | 'off';

function toPing(routeId: number, location: Location.LocationObject): PingRow {
  const { coords, timestamp } = location;
  return {
    id: uuid(),
    route_id: routeId,
    latitude: coords.latitude,
    longitude: coords.longitude,
    accuracy_m: coords.accuracy ?? null,
    speed_mps: coords.speed != null && coords.speed >= 0 ? coords.speed : null,
    recorded_at: new Date(timestamp).toISOString(),
  };
}

async function record(locations: Location.LocationObject[]): Promise<void> {
  const routeId = Number(await store.getValue(ROUTE_KEY));
  if (!routeId || locations.length === 0) return;

  const pings = locations.map((location) => toPing(routeId, location));
  await store.addPings(pings);

  // Chegada automática e lembrete de baixa. Importado na hora: o módulo de
  // ações usa este, e um import no topo fecharia um ciclo.
  try {
    const { handleLocations } = await import('@/features/routes/auto-arrival');
    await handleLocations(
      routeId,
      pings.map((ping) => ({
        latitude: ping.latitude,
        longitude: ping.longitude,
        accuracy_m: ping.accuracy_m,
        at: ping.recorded_at,
      })),
    );
  } catch {
    // A detecção nunca derruba o registro do trajeto.
  }

  // Envia já em segundo plano, mesmo com o app fechado: carrega a sessão se
  // o sistema acordou o app sem tela.
  if (await ensureSessionLoaded().catch(() => null)) {
    // Com o app fechado, ninguém escuta a volta da rede: a fila ficava na
    // espera entre tentativas (até 15 min) e o trajeto, preso atrás dela.
    // Se o aparelho está online, tenta já; o intervalo mínimo segura a bateria.
    const net = await NetInfo.fetch().catch(() => null);
    const online = net?.isConnected === true && net.isInternetReachable !== false;
    void requestSync({ minIntervalMs: SYNC_MIN_INTERVAL_MS, ignoreBackoff: online });
  }
}

/**
 * Precisa ser definida no escopo do módulo: quando o sistema acorda o
 * aplicativo em segundo plano só para entregar uma leitura, nenhuma tela é
 * montada — só os módulos são carregados.
 */
TaskManager.defineTask<{ locations: Location.LocationObject[] }>(
  TASK_NAME,
  async ({ data, error }) => {
    if (error || !data?.locations) return;
    await record(data.locations);
  },
);

let foregroundWatch: Location.LocationSubscription | null = null;

async function backgroundRunning(): Promise<boolean> {
  try {
    return await Location.hasStartedLocationUpdatesAsync(TASK_NAME);
  } catch {
    return false;
  }
}

export async function trackingMode(): Promise<TrackingMode> {
  if (await backgroundRunning()) return 'background';
  return foregroundWatch ? 'foreground' : 'off';
}

/**
 * Pede as permissões em duas etapas, como o Android e o iOS exigem: primeiro
 * "durante o uso", depois "o tempo todo". Chamar só depois de explicar ao
 * entregador por que o aplicativo quer a localização.
 */
export async function requestTrackingPermissions(): Promise<TrackingMode> {
  const foreground = await Location.requestForegroundPermissionsAsync();
  if (!foreground.granted) return 'off';

  try {
    if (!(await Location.isBackgroundLocationAvailableAsync())) return 'foreground';
    const background = await Location.requestBackgroundPermissionsAsync();
    return background.granted ? 'background' : 'foreground';
  } catch {
    // No Expo Go o módulo de segundo plano não está disponível.
    return 'foreground';
  }
}

/** O que já foi concedido, sem abrir nenhum diálogo. */
export async function grantedTrackingMode(): Promise<TrackingMode> {
  try {
    const foreground = await Location.getForegroundPermissionsAsync();
    if (!foreground.granted) return 'off';
    const background = await Location.getBackgroundPermissionsAsync();
    return background.granted ? 'background' : 'foreground';
  } catch {
    return 'off';
  }
}

/** O motorista logado aceitou o registro do trajeto? Sem decisão, vale como não. */
async function hasConsent(): Promise<boolean> {
  try {
    return (await getLocationConsent())?.accepted === true;
  } catch {
    return false;
  }
}

/**
 * Liga o rastreamento da rota no melhor modo que as permissões permitem.
 * Sem consentimento registrado, não liga nada. Nunca lança erro: sem GPS a
 * rota continua, apenas sem trajeto medido.
 */
export async function startTracking(
  routeId: number,
  options: { restart?: boolean } = {},
): Promise<TrackingMode> {
  if (!(await hasConsent())) return 'off';

  await store.setValue(ROUTE_KEY, String(routeId));
  const granted = await grantedTrackingMode();
  if (granted === 'off') return 'off';

  if (granted === 'background') {
    try {
      // Quando o processo morre, o Android restaura a tarefa sem o serviço em
      // primeiro plano ("cannot be started while the app is in the
      // background"): a tarefa consta como ligada, mas o GPS para assim que o
      // app sai da tela. Com o app aberto, religar sobe o serviço de novo.
      if (options.restart && (await backgroundRunning())) {
        await Location.stopLocationUpdatesAsync(TASK_NAME);
      }
      if (!(await backgroundRunning())) {
        await Location.startLocationUpdatesAsync(TASK_NAME, {
          accuracy: Location.Accuracy.High,
          timeInterval: TIME_INTERVAL_MS,
          distanceInterval: DISTANCE_INTERVAL_M,
          pausesUpdatesAutomatically: false,
          showsBackgroundLocationIndicator: true,
          foregroundService: {
            notificationTitle: 'Rota em andamento',
            notificationBody: 'O Athonis está registrando o trajeto desta rota.',
            notificationColor: '#2f5de3',
          },
        });
      }
      return 'background';
    } catch {
      // Cai para o modo com o aplicativo aberto.
    }
  }

  try {
    if (!foregroundWatch) {
      foregroundWatch = await Location.watchPositionAsync(
        {
          accuracy: Location.Accuracy.High,
          timeInterval: TIME_INTERVAL_MS,
          distanceInterval: DISTANCE_INTERVAL_M,
        },
        (location) => void record([location]),
      );
    }
    return 'foreground';
  } catch {
    return 'off';
  }
}

export async function stopTracking(): Promise<void> {
  foregroundWatch?.remove();
  foregroundWatch = null;

  try {
    if (await backgroundRunning()) {
      await Location.stopLocationUpdatesAsync(TASK_NAME);
    }
  } catch {
    // Já estava parado.
  }

  await store.setValue(ROUTE_KEY, null);
}

/**
 * Ao abrir o aplicativo: se há uma rota em andamento, garante que o
 * rastreamento está ligado (o sistema pode tê-lo encerrado); se não há,
 * garante que está desligado.
 */
export async function reconcileTracking(activeRouteId: number | null): Promise<void> {
  if (activeRouteId == null) {
    if ((await trackingMode()) !== 'off' || (await store.getValue(ROUTE_KEY))) {
      await stopTracking();
    }
    return;
  }
  await startTracking(activeRouteId, { restart: true });
}

/**
 * Posição para anexar a uma baixa. Usa a última leitura conhecida e nunca
 * segura a tela esperando o GPS: a baixa vale mais do que a coordenada.
 */
export async function lastKnownPosition(): Promise<
  { latitude: number; longitude: number; accuracy_m?: number } | undefined
> {
  if (!(await hasConsent())) return undefined;

  try {
    const permission = await Location.getForegroundPermissionsAsync();
    if (!permission.granted) return undefined;

    const location = await Location.getLastKnownPositionAsync({ maxAge: 60_000 });
    if (!location) return undefined;

    return {
      latitude: location.coords.latitude,
      longitude: location.coords.longitude,
      ...(location.coords.accuracy != null ? { accuracy_m: location.coords.accuracy } : {}),
    };
  } catch {
    return undefined;
  }
}
