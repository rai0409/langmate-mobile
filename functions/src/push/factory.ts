import { localRuntime } from '../config/isolation';
import { FakePushProvider } from './fakeProvider';
import type { PushProvider } from './provider';

export function getPushProvider(): PushProvider | null {
  return localRuntime() && process.env.PUSH_PROVIDER === 'fake' ? new FakePushProvider() : null;
}
