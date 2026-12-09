import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';

/**
 * Avisos locais do aplicativo (sem servidor de push): chegada registrada
 * pelo GPS e saída de um endereço sem baixa.
 *
 * Tudo aqui é melhor esforço: sem permissão, ou num aparelho que não
 * suporta, o aviso simplesmente não aparece — a chegada continua registrada
 * e a sugestão continua na tela da parada.
 */

const CHANNEL_ID = 'route-stops';

/** Dados levados no aviso, para abrir a parada certa ao tocar. */
export interface StopNotificationData {
  routeId: number;
  orderId: number;
  [key: string]: unknown;
}

let configurado = false;

async function configure(): Promise<void> {
  if (configurado) return;
  configurado = true;
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: true,
      shouldSetBadge: false,
    }),
  });
  if (Platform.OS === 'android') {
    await Notifications.setNotificationChannelAsync(CHANNEL_ID, {
      name: 'Paradas da rota',
      description: 'Chegada registrada pelo GPS e lembrete de baixa ao sair do endereço',
      importance: Notifications.AndroidImportance.HIGH,
    });
  }
}

/**
 * Pede a permissão de notificação. Chamado ao iniciar a rota, com o
 * entregador olhando a tela: no Android 13+ a permissão é pedida em tempo de
 * execução, e pedir em segundo plano não mostra nada.
 */
export async function requestNotificationPermission(): Promise<boolean> {
  try {
    await configure();
    const atual = await Notifications.getPermissionsAsync();
    if (atual.granted) return true;
    if (!atual.canAskAgain) return false;
    return (await Notifications.requestPermissionsAsync()).granted;
  } catch {
    return false;
  }
}

export async function notifyStop(
  title: string,
  body: string,
  data: StopNotificationData,
): Promise<void> {
  try {
    await configure();
    await Notifications.scheduleNotificationAsync({
      content: { title, body, data },
      trigger: Platform.OS === 'android' ? { channelId: CHANNEL_ID } : null,
    });
  } catch {
    // Sem permissão ou sem suporte: o registro e a sugestão continuam valendo.
  }
}

/** Toque no aviso: entrega os dados da parada para a tela abrir. */
export function onStopNotificationTap(handler: (data: StopNotificationData) => void): () => void {
  try {
    const sub = Notifications.addNotificationResponseReceivedListener((response) => {
      const data = response.notification.request.content.data as Partial<StopNotificationData>;
      if (typeof data?.routeId === 'number' && typeof data?.orderId === 'number') {
        handler({ routeId: data.routeId, orderId: data.orderId });
      }
    });
    return () => sub.remove();
  } catch {
    return () => undefined;
  }
}
