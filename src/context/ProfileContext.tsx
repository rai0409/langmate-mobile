import React, { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { hasFirebaseConfig } from '../firebase/config';
import { listenProfile } from '../repositories/profileRepository';
import { listenDeletionRequest } from '../repositories/accountDeletionRepository';
import type { Profile } from '../types/domain';
import { useAuth } from './AuthContext';

interface ProfileContextValue {
  profile: Profile | null;
  profileLoading: boolean;
  status: 'loading' | 'missing' | 'ready' | 'error' | 'restricted';
  retry: () => void;
}

const ProfileContext = createContext<ProfileContextValue | undefined>(undefined);

export function ProfileProvider({ children }: { children: React.ReactNode }) {
  const { currentUser } = useAuth();
  const [attempt, setAttempt] = useState(0);
  return (
    <ProfileSubscription
      key={JSON.stringify([currentUser?.uid, attempt])}
      uid={currentUser?.uid}
      retry={() => setAttempt((n) => n + 1)}
    >
      {children}
    </ProfileSubscription>
  );
}

function ProfileSubscription({
  uid,
  retry,
  children,
}: {
  uid?: string;
  retry: () => void;
  children: React.ReactNode;
}) {
  const [state, setState] = useState<Pick<ProfileContextValue, 'profile' | 'status'>>({
    profile: null,
    status: 'loading',
  });
  useEffect(() => {
    if (!uid || !hasFirebaseConfig()) return;
    let active = true;
    let revision = 0;
    let stopProfile: (() => void) | undefined;
    function clear(status: ProfileContextValue['status']) {
      revision++;
      stopProfile?.();
      stopProfile = undefined;
      if (active) setState({ profile: null, status });
    }
    const stopAccess = listenDeletionRequest(
      uid,
      (request) => {
        if (!active) return;
        if (request === undefined) return clear('loading');
        if (request && !['scheduled', 'cancelled'].includes(request.status))
          return clear('restricted');
        if (stopProfile) return;
        const subscription = ++revision;
        setState({ profile: null, status: 'loading' });
        stopProfile = listenProfile(
          uid,
          (profile) => {
            if (active && subscription === revision)
              setState({ profile, status: profile ? 'ready' : 'missing' });
          },
          () => {
            if (active && subscription === revision) clear('error');
          },
        );
      },
      () => clear('error'),
    );
    return () => {
      active = false;
      revision++;
      stopProfile?.();
      stopAccess();
    };
  }, [uid]);
  const value = useMemo(
    () => ({ ...state, profileLoading: state.status === 'loading', retry }),
    [state, retry],
  );

  return <ProfileContext.Provider value={value}>{children}</ProfileContext.Provider>;
}

export function useCurrentProfile(): ProfileContextValue {
  const context = useContext(ProfileContext);
  if (!context) {
    throw new Error('useCurrentProfile must be used inside a ProfileProvider');
  }
  return context;
}

export function isProfileComplete(profile: Profile | null): boolean {
  return Boolean(
    profile &&
    profile.displayName &&
    profile.nativeLang &&
    profile.targetLang &&
    profile.level &&
    profile.learningGoal &&
    profile.bio,
  );
}
