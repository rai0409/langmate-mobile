import { useEffect } from 'react';
import { AppState, Platform } from 'react-native';
import * as Notifications from 'expo-notifications';
import { useAuth } from './AuthContext';
import { cancelPushRegistration, registerExpoPushToken } from '../repositories/pushTokenRepository';

export function PushTokenRegistration(): null {
  const { currentUser, sendAttempts } = useAuth();
  useEffect(() => {
    if (!currentUser || Platform.OS === 'web') return;
    const refresh = () => void registerExpoPushToken(currentUser.uid);
    refresh();
    const foreground = AppState.addEventListener('change', (state) => {
      if (state === 'active') refresh();
    });
    const tokens = Notifications.addPushTokenListener(refresh);
    return () => {
      cancelPushRegistration();
      foreground.remove();
      tokens.remove();
    };
  }, [currentUser, sendAttempts]);
  return null;
}
