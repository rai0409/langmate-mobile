import { useIsFocused, useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { FlatList, RefreshControl, StyleSheet, Text, View } from 'react-native';
import { EmptyState } from '../components/EmptyState';
import { LoadingScreen } from '../components/LoadingScreen';
import { ProfileCard } from '../components/ProfileCard';
import { useAuth } from '../context/AuthContext';
import { useCurrentProfile } from '../context/ProfileContext';
import { createMatchIfMutualConnect } from '../repositories/matchRepository';
import { discoverPage, type ProfileCursor } from '../repositories/profileRepository';
import { AppButton } from '../components/AppButton';
import { createSwipe } from '../repositories/swipeRepository';
import { filterAndRankCandidates, type RankedCandidate } from '../services/matchingService';
import { colors, spacing, typography } from '../theme/theme';
import type { RootStackParamList } from '../types/navigation';
import { getErrorMessage } from '../utils/errorMessage';
import { logDevError } from '../utils/logging';
import { notify } from '../utils/notify';

type BlockStatus = 'loading' | 'ready' | 'failed';

export function DiscoverScreen() {
  const focused = useIsFocused();
  const { currentUser } = useAuth();
  const { profile } = useCurrentProfile();
  if (!focused) return null;
  if (!currentUser || profile?.uid !== currentUser.uid)
    return <LoadingScreen message="Loading profile..." />;
  return <DiscoverySession key={currentUser.uid} />;
}

function DiscoverySession() {
  const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
  const { currentUser } = useAuth();
  const { profile } = useCurrentProfile();

  const [candidates, setCandidates] = useState<RankedCandidate[]>([]);
  const [loading, setLoading] = useState(true);
  const [hiddenUids, setHiddenUids] = useState<Set<string>>(new Set());
  const [blockWarning, setBlockWarning] = useState<string | null>(null);
  const [blockStatus, setBlockStatus] = useState<BlockStatus>('loading');

  const cursor = useRef<ProfileCursor | null>(null);
  const generation = useRef(0);
  const busy = useRef(false);
  const pageStart = useRef<ProfileCursor | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const load = useCallback(
    async (reset = false, recheck = false) => {
      if (!profile || (!reset && !recheck && busy.current)) return;
      const version = ++generation.current;
      busy.current = true;
      if (reset) {
        cursor.current = null;
        setCandidates([]);
        setHasMore(false);
      }
      setLoading(true);
      setBlockWarning(null);
      try {
        if (!recheck) pageStart.current = cursor.current;
        const page = await discoverPage(pageStart.current);
        if (version !== generation.current) return;
        cursor.current = page.cursor;
        setHasMore(Boolean(page.cursor));
        setCandidates(filterAndRankCandidates(profile, page.profiles));
        setBlockStatus('ready');
      } catch (error) {
        if (version !== generation.current) return;
        logDevError('DiscoverScreen.load', error);
        setCandidates([]);
        cursor.current = null;
        setHasMore(false);
        setBlockStatus('failed');
        setBlockWarning('Could not load partners. Reload to try again.');
      } finally {
        if (version === generation.current) {
          busy.current = false;
          setLoading(false);
        }
      }
    },
    [profile],
  );

  useEffect(() => {
    const cancel = () => {
      generation.current += 1;
    };
    void load(true);
    const timer = setInterval(() => void load(false, true), 30000);
    return () => {
      clearInterval(timer);
      cancel();
    };
  }, [load]);

  const hide = (uid: string) => {
    setHiddenUids((prev) => new Set(prev).add(uid));
  };

  const locks = useRef(new Set<string>());
  const [pending, setPending] = useState(new Set<string>());
  const decide = async (candidate: RankedCandidate, action: 'skip' | 'connect') => {
    const target = candidate.profile.uid;
    if (!currentUser || locks.current.has(target)) return;
    locks.current.add(target);
    setPending(new Set(locks.current));
    try {
      await createSwipe(currentUser.uid, target, action);
      hide(target);
      if (action === 'connect') {
        const match = await createMatchIfMutualConnect(currentUser.uid, target).catch(() => null);
        notify(
          match ? "It's a match!" : 'Connect request sent',
          match ? 'Say hello in Matches.' : 'A match opens when you both connect.',
        );
      }
    } catch (error) {
      logDevError('DiscoverScreen.decide', error);
      notify('Could not save your decision', getErrorMessage(error));
    } finally {
      locks.current.delete(target);
      setPending(new Set(locks.current));
    }
  };

  const visible = candidates.filter((c) => !hiddenUids.has(c.profile.uid));
  const blockVerificationFailed = blockStatus === 'failed';

  if (loading) {
    return <LoadingScreen message="Finding language partners..." />;
  }

  return (
    <View style={styles.screen}>
      {blockWarning ? <Text style={styles.blockWarning}>{blockWarning}</Text> : null}
      {visible.length === 0 ? (
        <EmptyState
          title={
            blockVerificationFailed
              ? 'Partners unavailable'
              : hasMore
                ? 'No partners on this page'
                : 'No more partners right now'
          }
          message={
            blockVerificationFailed
              ? 'Reload to try again.'
              : hasMore
                ? 'Try the next page to find more language partners.'
                : 'Reload or check back later for more partners.'
          }
          actionTitle={hasMore ? 'Load more' : 'Reload'}
          onAction={() => {
            void load(!hasMore);
          }}
        />
      ) : (
        <FlatList
          data={visible}
          keyExtractor={(item) => item.profile.uid}
          contentContainerStyle={styles.list}
          refreshControl={<RefreshControl refreshing={loading} onRefresh={() => load(true)} />}
          ListFooterComponent={
            hasMore ? <AppButton title="Load more" onPress={() => load()} /> : null
          }
          renderItem={({ item }) => (
            <ProfileCard
              profile={item.profile}
              scoreResult={item.scoreResult}
              pending={pending.has(item.profile.uid)}
              onSkip={() => decide(item, 'skip')}
              onConnect={() => decide(item, 'connect')}
              onViewProfile={() =>
                navigation.navigate('UserDetail', {
                  profile: item.profile,
                  scoreResult: item.scoreResult,
                  isPreview: false,
                  discoveryOwner: currentUser?.uid,
                })
              }
            />
          )}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: colors.background,
  },
  list: {
    padding: spacing.lg,
  },
  previewNote: {
    ...typography.caption,
    color: colors.danger,
    marginBottom: spacing.md,
  },
  blockWarning: {
    ...typography.caption,
    color: colors.danger,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
  },
});
