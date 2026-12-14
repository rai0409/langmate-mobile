import { Timestamp } from 'firebase/firestore';
import { compareFirestoreIds } from '../utils/firestoreOrder';
import { useIsFocused, useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import React, { useEffect, useRef, useState } from 'react';
import { FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { AppButton } from '../components/AppButton';
import { EmptyState } from '../components/EmptyState';
import { LoadingScreen } from '../components/LoadingScreen';
import { ProfileAvatar } from '../components/ProfileAvatar';
import { useAuth } from '../context/AuthContext';
import { useCurrentProfile } from '../context/ProfileContext';
import { hasFirebaseConfig } from '../firebase/config';
import {
  listenMatchesForUser,
  matchHistoryPage,
  matchActivity,
  type MatchHistoryCursor,
} from '../repositories/matchRepository';
import { listenMemberState } from '../repositories/memberStateRepository';
import { getProfile } from '../repositories/profileRepository';
import {
  isUidBlocked,
  listenBlocksForUser,
  toBlockSets,
  type BlockSets,
} from '../repositories/safetyRepository';
import { calculateMatchScore } from '../services/matchingService';
import { colors, radius, spacing, typography } from '../theme/theme';
import type { Match, Profile } from '../types/domain';
import type { RootStackParamList } from '../types/navigation';
import { logDevError } from '../utils/logging';
import { notify } from '../utils/notify';

const EMPTY_BLOCK_SETS: BlockSets = {
  blockedByMe: new Set<string>(),
  blockedMe: new Set<string>(),
};
type BlockStatus = 'loading' | 'ready' | 'failed';

interface MatchRow {
  match: Match;
  partnerUid: string;
  partnerName: string;
  partnerProfile: Profile | null;
}

function updatedLabel(match: Match) {
  const time =
    match.updatedAt instanceof Timestamp
      ? match.updatedAt
      : match.lastSentAt instanceof Timestamp
        ? match.lastSentAt
        : match.createdAt;
  if (!(time instanceof Timestamp)) return null;
  return time.toDate().toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}
export function MatchesScreen() {
  const { currentUser } = useAuth();
  const focused = useIsFocused();
  return currentUser && focused ? <MatchSession key={currentUser.uid} /> : null;
}
function MatchSession() {
  const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
  const { currentUser } = useAuth();
  const { profile: currentProfile } = useCurrentProfile();
  const [rows, setRows] = useState<MatchRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [blockSets, setBlockSets] = useState<BlockSets>(EMPTY_BLOCK_SETS);
  const [warning, setWarning] = useState<string | null>(null);
  const [blockStatus, setBlockStatus] = useState<BlockStatus>('loading');
  const [blockOwnerUid, setBlockOwnerUid] = useState<string | null>(null);
  const [blockRetry, setBlockRetry] = useState(0);
  const [visibleIds, setVisibleIds] = useState<string[]>([]);
  const visibleChanged = useRef(({ viewableItems }: { viewableItems: { item: MatchRow }[] }) => {
    setVisibleIds(viewableItems.map(({ item }) => item.match.matchId));
  }).current;
  const [unreadByMatch, setUnreadByMatch] = useState<Record<string, number | undefined>>({});
  const [memberRetry, retryMembers] = useState(0);

  const [hasMore, setHasMore] = useState(false);
  const [paging, setPaging] = useState(false);
  const loadPage = useRef<() => Promise<void>>(async () => {});
  useEffect(() => {
    if (!currentUser || !hasFirebaseConfig()) return;
    let active = true;
    let generation = 0;
    let busy = false;
    let after: MatchHistoryCursor | null = null;
    let liveReady = Promise.resolve();
    const data = new Map<string, MatchRow>();
    const profiles = new Map<string, Promise<Profile | null>>();
    let liveIds = new Set<string>();
    const merge = async (matches: Match[], version: number, live = false) => {
      for (const match of matches) {
        if (!live && liveIds.has(match.matchId)) continue;
        const partnerUid = match.memberUids.find((uid) => uid !== currentUser.uid);
        if (!partnerUid) continue;
        if (!profiles.has(partnerUid))
          profiles.set(
            partnerUid,
            getProfile(partnerUid).catch(() => null),
          );
        const partnerProfile = (await profiles.get(partnerUid)) ?? null;
        if (!active || version !== generation) return;
        const saved = data.get(match.matchId);
        if (saved && matchActivity(saved.match) > matchActivity(match)) continue;
        data.set(match.matchId, {
          match,
          partnerUid,
          partnerProfile,
          partnerName: partnerProfile?.displayName ?? 'Partner',
        });
      }
      if (active)
        setRows(
          [...data.values()].sort(
            (a, b) =>
              matchActivity(b.match).localeCompare(matchActivity(a.match)) ||
              compareFirestoreIds(b.match.matchId, a.match.matchId),
          ),
        );
    };
    const fail = (error: Error) => {
      if (!active) return;
      active = false;
      logDevError('MatchesScreen.load', error);
      setRows([]);
      setHasMore(false);
      setWarning('Could not load matches.');
      setLoading(false);
    };
    const page = async () => {
      const version = generation;
      if (busy || !active) return;
      busy = true;
      setPaging(true);
      try {
        const result = await matchHistoryPage(currentUser.uid, after);
        if (!active || version !== generation) return;
        await Promise.all([liveReady, merge(result.matches, version)]);
        if (!active || version !== generation) return;
        after = result.cursor;
        setHasMore(Boolean(after));
        setLoading(false);
      } catch (error) {
        if (version === generation) fail(error as Error);
      } finally {
        if (version === generation) {
          busy = false;
          if (active) setPaging(false);
        }
      }
    };
    loadPage.current = page;
    const unsubscribe = listenMatchesForUser(
      currentUser.uid,
      (matches) => {
        generation++;
        liveIds = new Set(matches.map((m) => m.matchId));
        after = null;
        data.clear();
        profiles.clear();
        setRows([]);
        busy = false;
        setLoading(true);
        liveReady = merge(matches, generation, true).catch(fail);
        void page();
      },
      fail,
    );
    return () => {
      active = false;
      unsubscribe();
    };
  }, [currentUser, blockRetry]);

  useEffect(() => {
    if (!currentUser || !hasFirebaseConfig()) {
      setUnreadByMatch({});
      return;
    }
    let active = true;
    setUnreadByMatch({});
    const unsubscribes = visibleIds.map((matchId) =>
      listenMemberState(
        matchId,
        currentUser.uid,
        (state) => {
          if (!active) return;
          setUnreadByMatch((prev) => ({
            ...prev,
            [matchId]: state.unreadCount,
          }));
        },
        (error) => {
          if (!active) return;
          setUnreadByMatch((prev) => {
            const next = { ...prev };
            next[matchId] = undefined;
            return next;
          });
          logDevError('MatchesScreen.listenMemberState', error);
        },
      ),
    );
    return () => {
      active = false;
      unsubscribes.forEach((unsubscribe) => unsubscribe());
    };
  }, [currentUser, visibleIds, memberRetry]);

  const openPartnerProfile = (row: MatchRow) => {
    if (!currentUser || !currentProfile) {
      notify('Profile unavailable', 'Please reopen Matches and try again.');
      return;
    }
    if (!row.partnerUid || row.partnerUid === currentUser.uid) {
      notify('Profile unavailable', 'This match does not have another profile to show.');
      return;
    }
    if (!row.partnerProfile) {
      notify(
        'Profile unavailable',
        "We could not load this partner's profile. You can still open the chat.",
      );
      return;
    }
    navigation.navigate('UserDetail', {
      profile: row.partnerProfile,
      scoreResult: calculateMatchScore(currentProfile, row.partnerProfile),
    });
  };

  useEffect(() => {
    if (!currentUser || !hasFirebaseConfig()) {
      setBlockSets(EMPTY_BLOCK_SETS);
      setBlockStatus('ready');
      setBlockOwnerUid(null);
      return;
    }
    setBlockSets(EMPTY_BLOCK_SETS);
    setBlockStatus('loading');
    setBlockOwnerUid(currentUser.uid);
    setWarning(null);
    const unsubscribe = listenBlocksForUser(
      currentUser.uid,
      (blocks) => {
        setBlockSets(toBlockSets(currentUser.uid, blocks));
        setBlockStatus('ready');
      },
      (error) => {
        logDevError('MatchesScreen.listenBlocks', error);
        setRows([]);
        setUnreadByMatch({});
        setBlockSets(EMPTY_BLOCK_SETS);
        setBlockStatus('failed');
        setWarning('Could not load your block list. Retry to view matches.');
      },
    );
    return unsubscribe;
  }, [currentUser, blockRetry]);

  // Hide matches with a blocked partner (either direction). Rows whose
  // partner uid could not be resolved stay visible rather than crashing.
  const blocksReady =
    !hasFirebaseConfig() || (blockStatus === 'ready' && blockOwnerUid === currentUser?.uid);
  const visibleRows = blocksReady
    ? rows.filter((row) => Boolean(row.partnerUid) && !isUidBlocked(blockSets, row.partnerUid))
    : [];

  function retry() {
    setLoading(true);
    setWarning(null);
    setBlockRetry((n) => n + 1);
  }
  if (loading && visibleRows.length === 0 && blockStatus !== 'failed') {
    return <LoadingScreen message="Loading your matches..." />;
  }

  if (hasFirebaseConfig() && !blocksReady) {
    return (
      <View style={styles.screen}>
        <EmptyState
          title={blockStatus === 'failed' ? 'Matches unavailable' : 'Loading your matches...'}
          message={warning ?? 'Verifying your block list before showing matches.'}
          actionTitle={blockStatus === 'failed' ? 'Retry' : undefined}
          onAction={blockStatus === 'failed' ? retry : undefined}
        />
      </View>
    );
  }

  if (visibleRows.length === 0) {
    return (
      <View style={styles.screen}>
        {warning ? <Text style={styles.warning}>{warning}</Text> : null}
        <EmptyState
          actionTitle={warning ? 'Retry' : hasMore ? 'Load more' : undefined}
          onAction={warning ? retry : () => loadPage.current()}
          title={
            warning
              ? 'Matches unavailable'
              : hasMore
                ? 'No visible matches on this page'
                : 'No matches yet'
          }
          message={
            warning
              ? 'Check your connection and try again.'
              : 'When you and another learner both choose Connect, your match shows up here.'
          }
        />
      </View>
    );
  }

  return (
    <FlatList
      style={styles.screen}
      contentContainerStyle={styles.list}
      onViewableItemsChanged={visibleChanged}
      data={visibleRows}
      ListFooterComponent={
        hasMore ? (
          <AppButton
            disabled={paging}
            title={paging ? 'Loading…' : 'Load more'}
            onPress={() => loadPage.current()}
          />
        ) : null
      }
      ListHeaderComponent={
        <>
          <View style={styles.infoCard}>
            <Text style={styles.infoTitle}>Unread messages</Text>
            <Text style={styles.infoText}>
              The tab dot covers only the 50 most recently updated matches. Tap a name for the
              profile or Chat to write.
            </Text>
          </View>
          {warning ? <Text style={styles.warning}>{warning}</Text> : null}
        </>
      }
      keyExtractor={(row) => row.match.matchId}
      renderItem={({ item }) =>
        unreadByMatch[item.match.matchId] === undefined ? (
          <View style={styles.row}>
            {Object.hasOwn(unreadByMatch, item.match.matchId) ? (
              <AppButton
                title="Verify match again"
                variant="secondary"
                onPress={() => retryMembers((n) => n + 1)}
              />
            ) : (
              <Text>Checking match availability…</Text>
            )}
          </View>
        ) : (
          <View style={styles.row}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`View profile of ${item.partnerName}, ${unreadByMatch[item.match.matchId]} unread. ${item.match.lastMessage ?? ''}`}
              style={({ pressed }) => [styles.profileTarget, pressed && styles.pressed]}
              onPress={() => openPartnerProfile(item)}
            >
              <View style={styles.avatarWrap}>
                <ProfileAvatar profile={item.partnerProfile} name={item.partnerName} size={44} />
              </View>
              <View style={styles.rowText}>
                <View style={styles.nameRow}>
                  <Text style={styles.name} numberOfLines={1}>
                    {item.partnerName}
                  </Text>
                  {(unreadByMatch[item.match.matchId] ?? 0) > 0 ? (
                    <View style={styles.unreadBadge}>
                      <Text style={styles.unreadBadgeText}>
                        {(unreadByMatch[item.match.matchId] ?? 0) > 99
                          ? '99+'
                          : unreadByMatch[item.match.matchId]}
                      </Text>
                    </View>
                  ) : null}
                </View>
                <Text style={styles.lastMessage} numberOfLines={2}>
                  {item.match.lastMessage || 'Say hello!'}
                </Text>
                <Text style={styles.lastMessage}>{updatedLabel(item.match)}</Text>
              </View>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Chat with ${item.partnerName}`}
              style={({ pressed }) => [styles.chatButton, pressed && styles.pressed]}
              onPress={() =>
                navigation.navigate('Chat', {
                  matchId: item.match.matchId,
                  partnerName: item.partnerName,
                })
              }
            >
              <Text style={styles.chatButtonText}>Chat</Text>
            </Pressable>
          </View>
        )
      }
    />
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
  warning: {
    ...typography.caption,
    color: colors.danger,
    marginBottom: spacing.md,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
  },
  infoCard: {
    backgroundColor: colors.primarySoft,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.md,
    marginBottom: spacing.md,
  },
  infoTitle: {
    ...typography.caption,
    color: colors.primary,
    fontWeight: '700',
  },
  infoText: {
    ...typography.caption,
    marginTop: spacing.xs,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    padding: spacing.md,
    marginBottom: spacing.md,
  },
  profileTarget: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
  },
  pressed: {
    opacity: 0.8,
  },
  avatarWrap: {
    marginRight: spacing.md,
  },
  rowText: {
    flex: 1,
    marginRight: spacing.sm,
  },
  name: {
    ...typography.subtitle,
    fontSize: 16,
    flexShrink: 1,
  },
  nameRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  lastMessage: {
    ...typography.caption,
    marginTop: 2,
  },
  chatButton: {
    minHeight: 44,
    justifyContent: 'center',
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.primary,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  chatButtonText: {
    ...typography.button,
    color: colors.primary,
    fontSize: 14,
  },
  unreadBadge: {
    minWidth: 20,
    minHeight: 20,
    borderRadius: radius.pill,
    backgroundColor: colors.danger,
    alignItems: 'center',
    justifyContent: 'center',
    marginLeft: spacing.sm,
    paddingHorizontal: spacing.xs,
  },
  unreadBadgeText: {
    color: '#FFFFFF',
    fontSize: 11,
    fontWeight: '700',
  },
});
