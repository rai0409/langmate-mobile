import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  createUserWithEmailAndPassword,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signOut as firebaseSignOut,
  type User,
} from 'firebase/auth';
import { auth, hasFirebaseConfig } from '../firebase/config';
import { listenDeletionRequest } from '../repositories/accountDeletionRepository';
import { invalidateCurrentExpoPushToken } from '../repositories/pushTokenRepository';

export type SendAttempts = Map<string, { id: string; text: string }>;
interface AuthContextValue {
  sessionGeneration: number;
  sendAttempts: SendAttempts;
  currentUser: User | null;
  loading: boolean;
  signIn: (email: string, password: string) => Promise<User>;
  signUp: (email: string, password: string) => Promise<User>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

function notConfiguredError(): Error {
  return new Error(
    'Firebase is not configured. Copy .env.example to .env and fill in your Firebase settings.',
  );
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [sendAttempts, setSendAttempts] = useState<SendAttempts>(() => new Map());
  const [sessionGeneration, setSessionGeneration] = useState(0);
  const activeAttempts = useRef(sendAttempts);
  const rotateAttempts = useCallback(() => {
    activeAttempts.current.clear();
    activeAttempts.current = new Map();
    setSessionGeneration((n) => n + 1);
    setSendAttempts(activeAttempts.current);
  }, []);
  const [loading, setLoading] = useState<boolean>(hasFirebaseConfig());

  useEffect(() => {
    if (!auth) {
      setLoading(false);
      return;
    }
    const unsubscribe = onAuthStateChanged(auth, (user) => {
      rotateAttempts();
      setCurrentUser(user);
      setLoading(false);
    });
    return () => {
      activeAttempts.current.clear();
      unsubscribe();
    };
  }, [rotateAttempts]);

  useEffect(() => {
    if (!currentUser) return;
    let active = true;
    const invalidate = () => {
      if (active && auth?.currentUser === currentUser) rotateAttempts();
    };
    const stop = listenDeletionRequest(
      currentUser.uid,
      (request) => {
        if (request && request.status !== 'cancelled') invalidate();
      },
      invalidate,
    );
    return () => {
      active = false;
      stop();
    };
  }, [currentUser, rotateAttempts]);

  const value = useMemo<AuthContextValue>(
    () => ({
      currentUser,
      sendAttempts,
      sessionGeneration,
      loading,
      signIn: async (email, password) => {
        if (!auth) throw notConfiguredError();
        const credential = await signInWithEmailAndPassword(auth, email.trim(), password);
        return credential.user;
      },
      signUp: async (email, password) => {
        if (!auth) throw notConfiguredError();
        const credential = await createUserWithEmailAndPassword(auth, email.trim(), password);
        return credential.user;
      },
      signOut: async () => {
        if (!auth) throw notConfiguredError();
        if (currentUser) {
          let timeout: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              invalidateCurrentExpoPushToken(currentUser.uid),
              new Promise<void>((resolve) => {
                timeout = setTimeout(resolve, 4500);
              }),
            ]);
          } finally {
            clearTimeout(timeout);
          }
        }
        await firebaseSignOut(auth);
      },
    }),
    [currentUser, loading, sendAttempts, sessionGeneration],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used inside an AuthProvider');
  }
  return context;
}
