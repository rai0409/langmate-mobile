import { SafetyScreen } from './SafetyScreen';
import { compareFirestoreIds } from '../utils/firestoreOrder';
import { useIsFocused } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  FlatList,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { AppButton } from '../components/AppButton';
import { useHeaderHeight } from '@react-navigation/elements';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ProfileAvatar } from '../components/ProfileAvatar';
import { MESSAGE_TEXT_MAX } from '../config/inputLimits';
import { useAuth, type SendAttempts } from '../context/AuthContext';
import { useCurrentProfile } from '../context/ProfileContext';
import { hasFirebaseConfig } from '../firebase/config';
import { getMatch } from '../repositories/matchRepository';
import { markMatchRead } from '../repositories/memberStateRepository';
import {
  allocateMessageId,
  listenMessages,
  olderMessages,
  MESSAGES_QUERY_LIMIT,
  sendMessage,
} from '../repositories/messageRepository';
import { getProfile } from '../repositories/profileRepository';
import { isUidBlocked, listenBlocksForUser, toBlockSets } from '../repositories/safetyRepository';
import { calculateMatchScore } from '../services/matchingService';
import { colors, radius, spacing, typography } from '../theme/theme';
import type { ChatMessage, Profile } from '../types/domain';
import type { RootStackParamList } from '../types/navigation';
import { getErrorMessage } from '../utils/errorMessage';
import { logDevError } from '../utils/logging';
import { notify } from '../utils/notify';

type Props = NativeStackScreenProps<RootStackParamList, 'Chat'>;

// AuthProvider replaces this Map on every auth/deletion generation, including same-UID login.
// Pending requests can outlive a screen. Only live subscribers should receive UI updates.
type SendFailure = { message: string; definitive: boolean };
type SendListener = (key: string, failure?: SendFailure) => void;
const sendListeners = new WeakMap<SendAttempts, Set<SendListener>>();

function publishSend(attempts: SendAttempts, key: string, failure?: SendFailure) {
  sendListeners.get(attempts)?.forEach((listener) => listener(key, failure));
}

export function ChatScreen(props: Props) {
  const { currentUser, sendAttempts } = useAuth();
  const generation = useRef({ attempts: sendAttempts, value: 0 });
  if (generation.current.attempts !== sendAttempts)
    generation.current = { attempts: sendAttempts, value: generation.current.value + 1 };
  const focused = useIsFocused();
  if (!currentUser || !focused) return null;
  return (
    <ChatSession
      key={JSON.stringify([generation.current.value, currentUser.uid, props.route.params.matchId])}
      {...props}
    />
  );
}

function ChatSession({ route, navigation }: Props) {
  const { matchId, partnerName: routePartnerName } = route.params;
  const { currentUser, sendAttempts: uncertainSends } = useAuth();
  const { profile: currentProfile } = useCurrentProfile();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const sendKey = JSON.stringify([currentUser?.uid, matchId]);
  const [attempt, setAttempt] = useState(() => uncertainSends.get(sendKey));
  const [composition, setDraft] = useState('');
  const draft = attempt?.text ?? composition;
  const mounted = useRef(false);
  const invalidateSend = useCallback(() => {
    if (!mounted.current) return;
    uncertainSends.delete(sendKey);
    setDraft('');
    publishSend(uncertainSends, sendKey);
  }, [sendKey, uncertainSends]);
  const headerHeight = useHeaderHeight();
  const { bottom } = useSafeAreaInsets();
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [selected, setSelected] = useState<{ target: string; messageId: string } | null>(null);
  const [partnerUid, setPartnerUid] = useState<string | null>(null);
  const [partnerProfile, setPartnerProfile] = useState<Profile | null>(null);
  const [partnerProfileError, setPartnerProfileError] = useState<string | null>(null);
  const [blockedMessage, setBlockedMessage] = useState<string | null>(null);
  const listRef = useRef<FlatList<ChatMessage>>(null);

  useLayoutEffect(() => {
    const listeners = sendListeners.get(uncertainSends) ?? new Set<SendListener>();
    sendListeners.set(uncertainSends, listeners);
    const update: SendListener = (key, failure) => {
      if (key !== sendKey) return;
      setAttempt(uncertainSends.get(key));
      setSending(false);
      setSendError(failure?.message ?? null);
      if (!failure) return;
      if (failure.definitive) notify('Messaging unavailable', failure.message);
      else
        notify(
          'Send status unconfirmed',
          'Check chat history before composing this message again. Retry here to reuse its message ID.',
        );
    };
    mounted.current = true;
    listeners.add(update);
    // Also cover a response arriving between render and subscription.
    update(sendKey);
    return () => {
      mounted.current = false;
      listeners.delete(update);
    };
  }, [sendKey, uncertainSends]);

  const partnerName = partnerProfile?.displayName ?? routePartnerName ?? 'Language partner';

  const [epoch, setEpoch] = useState(0);
  const [cached, setCached] = useState(true);
  const [hasOlder, setHasOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [historyError, setHistoryError] = useState(false);
  const generation = useRef(0);
  const fetching = useRef(false);
  const historyVersion = useRef(0);

  useEffect(() => {
    if (!hasFirebaseConfig()) return;
    const version = ++generation.current;
    let previousHead: string | undefined;
    let first = true;
    const unsubscribe = listenMessages(
      matchId,
      (next, fromCache) => {
        if (!mounted.current || version !== generation.current) return;
        setCached(fromCache);
        if (fromCache) return;
        const gap =
          previousHead !== undefined && !next.some((message) => message.id === previousHead);
        previousHead = next[next.length - 1]?.id;
        if (first || gap) setHasOlder(next.length === MESSAGES_QUERY_LIMIT);
        if (gap) historyVersion.current++;
        first = false;
        setMessages((previous) => {
          if (gap || !previous.length || !next.length) return next;
          const retained = previous.filter((message) => {
            const time = message.createdAt as { valueOf(): string };
            const boundary = next[0].createdAt as { valueOf(): string };
            if (!time || !boundary) return false;
            if (Boolean(message.sentAt) !== Boolean(next[0].sentAt)) return !message.sentAt;
            return (
              time.valueOf() < boundary.valueOf() ||
              (time.valueOf() === boundary.valueOf() &&
                compareFirestoreIds(message.id!, next[0].id!) < 0)
            );
          });
          return [...retained, ...next];
        });
        setLoadError(null);
      },
      (error) => {
        if (!mounted.current || version !== generation.current) return;
        if ((error as { code?: string }).code === 'permission-denied') invalidateSend();
        generation.current++;
        fetching.current = false;
        setLoadingOlder(false);
        setHasOlder(false);
        setMessages([]);
        logDevError('ChatScreen.listenMessages', error);
        setLoadError('Could not load messages.');
      },
    );
    return () => {
      generation.current = version + 1;
      unsubscribe();
    };
  }, [matchId, epoch, invalidateSend]);

  const loadOlder = async () => {
    if (fetching.current || !messages[0] || cached || loadError) return;
    const version = generation.current;
    const history = historyVersion.current;
    fetching.current = true;
    setLoadingOlder(true);
    try {
      const page = await olderMessages(matchId, messages[0]);
      if (!mounted.current || version !== generation.current) return;
      if (history !== historyVersion.current) return;
      setHasOlder(page.length === MESSAGES_QUERY_LIMIT);
      setHistoryError(false);
      setMessages((previous) => {
        const known = new Set(previous.map((m) => m.id));
        return [...page.filter((m) => !known.has(m.id)), ...previous];
      });
    } catch (error) {
      if (!mounted.current || version !== generation.current) return;
      if ((error as { code?: string }).code === 'permission-denied') {
        invalidateSend();
        generation.current++;
        fetching.current = false;
        setLoadingOlder(false);
        setMessages([]);
        setHasOlder(false);
        setLoadError('Chat access unavailable.');
      } else setHistoryError(true);
    } finally {
      if (mounted.current && version === generation.current) {
        fetching.current = false;
        setLoadingOlder(false);
      }
    }
  };

  const [visibleIds, setVisibleIds] = useState<string[]>([]);
  const visibleChanged = useRef(({ viewableItems }: { viewableItems: { item: ChatMessage }[] }) => {
    setVisibleIds(viewableItems.flatMap(({ item }) => (item.id ? [item.id] : [])));
  }).current;
  const latestId = messages[messages.length - 1]?.id;
  const [readRetry, setReadRetry] = useState(0);
  const [readFailed, setReadFailed] = useState(false);
  const latestVisible = !!latestId && visibleIds.includes(latestId);
  useEffect(() => {
    if (!latestId || !latestVisible || cached || blockedMessage || loadError) return;
    setReadFailed(false);
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const retry = async (attempt: number) => {
      try {
        await markMatchRead(matchId, latestId);
      } catch (error) {
        logDevError('ChatScreen.markMatchRead', error);
        const code = (error as { code?: string }).code;
        if (
          !cancelled &&
          attempt < 3 &&
          ['functions/unavailable', 'functions/deadline-exceeded'].includes(code ?? '')
        ) {
          timer = setTimeout(() => void retry(attempt + 1), 1000 * 2 ** attempt);
        } else if (
          !cancelled &&
          ['functions/unavailable', 'functions/deadline-exceeded'].includes(code ?? '')
        )
          setReadFailed(true);
      }
    };
    void retry(0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [matchId, latestId, latestVisible, cached, blockedMessage, loadError, readRetry]);

  useEffect(() => {
    if (!currentUser || !hasFirebaseConfig()) return;
    let cancelled = false;
    (async () => {
      try {
        const match = await getMatch(matchId);
        const otherUid = match?.memberUids.find((uid) => uid !== currentUser.uid) ?? null;
        if (cancelled) return;
        setPartnerUid(otherUid);
        if (!match || !otherUid) {
          setPartnerProfile(null);
          setPartnerProfileError('Could not load this chat partner.');
          return;
        }
        if (otherUid === currentUser.uid) {
          setPartnerProfile(null);
          setPartnerProfileError('This chat does not have another profile to show.');
          return;
        }
        const profile = await getProfile(otherUid);
        if (cancelled) return;
        setPartnerProfile(profile);
        setPartnerProfileError(profile ? null : "Could not load this chat partner's profile.");
      } catch (e) {
        if (cancelled) return;
        logDevError('ChatScreen.partnerProfile', e);
        // A private profile does not invalidate membership or the block subscription.
        setPartnerProfile(null);
        setPartnerProfileError("Could not load this chat partner's profile.");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [currentUser, matchId]);

  useEffect(() => {
    if (!currentUser || !partnerUid || !hasFirebaseConfig()) {
      setBlockedMessage(null);
      return;
    }
    let active = true;
    const unsubscribe = listenBlocksForUser(
      currentUser.uid,
      (blocks) => {
        if (!active || !mounted.current) return;
        const blockSets = toBlockSets(currentUser.uid, blocks);
        if (isUidBlocked(blockSets, partnerUid)) invalidateSend();
        if (blockSets.blockedByMe.has(partnerUid)) {
          setBlockedMessage('Messaging is disabled for this match. You blocked this user.');
        } else if (blockSets.blockedMe.has(partnerUid)) {
          setBlockedMessage('Messaging is disabled for this match. This user blocked you.');
        } else if (isUidBlocked(blockSets, partnerUid)) {
          setBlockedMessage('Messaging is disabled for this match.');
        } else {
          setBlockedMessage(null);
        }
      },
      (error) => {
        if (!active || !mounted.current) return;
        logDevError('ChatScreen.listenBlocks', error);
        setBlockedMessage(
          'Messaging is disabled for this match. Could not verify block status until you reopen this chat.',
        );
      },
    );
    return () => {
      active = false;
      unsubscribe();
    };
  }, [currentUser, partnerUid, invalidateSend]);

  const openPartnerProfile = useCallback(() => {
    if (!currentProfile) {
      notify('Profile unavailable', 'Please reopen this chat and try again.');
      return;
    }
    if (!partnerProfile || !partnerUid || partnerUid === currentUser?.uid) {
      notify(
        'Profile unavailable',
        partnerProfileError ?? "We could not load this partner's profile.",
      );
      return;
    }
    navigation.navigate('UserDetail', {
      profile: partnerProfile,
      scoreResult: calculateMatchScore(currentProfile, partnerProfile),
    });
  }, [
    currentProfile,
    currentUser?.uid,
    navigation,
    partnerProfile,
    partnerProfileError,
    partnerUid,
  ]);

  useEffect(() => {
    navigation.setOptions({
      headerTitle: () => (
        <Pressable
          style={styles.headerProfile}
          onPress={openPartnerProfile}
          disabled={!partnerProfile}
        >
          <View style={styles.headerAvatarWrap}>
            <ProfileAvatar profile={partnerProfile} name={partnerName} size={28} />
          </View>
          <Text style={styles.headerName} numberOfLines={1}>
            {partnerName}
          </Text>
        </Pressable>
      ),
    });
  }, [navigation, openPartnerProfile, partnerName, partnerProfile]);

  const send = async () => {
    // A second press in the same render sees the first operation already in the Map.
    if (!mounted.current || sending || uncertainSends.get(sendKey) !== attempt) return;
    if (!currentUser) {
      notify('Not signed in', 'Please sign in again.');
      return;
    }
    if (blockedMessage) {
      notify('Messaging disabled', blockedMessage);
      return;
    }
    const text = draft.trim();
    if (!text) {
      setSendError('Write a message before sending.');
      return;
    }
    if (text.length > MESSAGE_TEXT_MAX) {
      setSendError(`Message text must be ${MESSAGE_TEXT_MAX} characters or fewer.`);
      return;
    }
    if (!uncertainSends.has(sendKey) && uncertainSends.size >= 32) {
      setSendError('Check and resolve an earlier pending send first.');
      return;
    }
    let operation: typeof attempt;
    try {
      // Explicit retry keeps the message ID and immutable text but takes new ownership.
      operation = { id: attempt?.id ?? allocateMessageId(matchId), text };
      uncertainSends.set(sendKey, operation);
      publishSend(uncertainSends, sendKey);
      setDraft('');
      setSending(true);
      await sendMessage(matchId, currentUser.uid, text, operation.id);
    } catch (e) {
      if (operation && uncertainSends.get(sendKey) !== operation) return;
      logDevError('ChatScreen.send', e);
      const definitive = [
        'permission-denied',
        'unauthenticated',
        'failed-precondition',
        'already-exists',
        'invalid-argument',
      ].includes((e as { code?: string } | null)?.code ?? '');
      if (definitive) uncertainSends.delete(sendKey);
      publishSend(uncertainSends, sendKey, { message: getErrorMessage(e), definitive });
      return;
    }
    if (uncertainSends.get(sendKey) !== operation) return;
    uncertainSends.delete(sendKey);
    publishSend(uncertainSends, sendKey);
  };

  const inputDisabled = Boolean(blockedMessage) || sending;
  const sendDisabled = inputDisabled || !draft.trim();
  const sendTitle = sending ? 'Sending…' : attempt ? 'Retry' : 'Send';

  return (
    <KeyboardAvoidingView
      style={styles.screen}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      keyboardVerticalOffset={Platform.OS === 'ios' ? headerHeight : 0}
    >
      {selected && (
        <>
          <AppButton title="Close safety options" onPress={() => setSelected(null)} />
          <SafetyScreen
            key={selected.messageId}
            fixedTarget={selected.target}
            evidence={{ matchId, messageId: selected.messageId }}
            state={{ action: 'none', generation: 0, until: null }}
            onDelete={() => {}}
          />
        </>
      )}
      <FlatList
        ref={listRef}
        style={styles.list}
        contentContainerStyle={styles.listContent}
        onViewableItemsChanged={visibleChanged}
        inverted
        maintainVisibleContentPosition={{ minIndexForVisible: 0 }}
        data={[...messages].reverse()}
        ListFooterComponent={
          hasOlder ? (
            <AppButton
              title={
                loadingOlder ? 'Loading…' : historyError ? 'Retry history' : 'Load older messages'
              }
              disabled={cached || loadingOlder}
              onPress={loadOlder}
            />
          ) : null
        }
        keyExtractor={(item, index) => item.id ?? String(index)}
        renderItem={({ item }) => {
          const isMine = item.fromUid === currentUser?.uid;
          return (
            <View style={[styles.bubble, isMine ? styles.bubbleMine : styles.bubbleTheirs]}>
              <Text style={isMine ? styles.textMine : styles.textTheirs}>{item.text}</Text>
              {!isMine && partnerUid && item.fromUid === partnerUid && item.id && !cached && (
                <AppButton
                  variant="ghost"
                  title="Report message"
                  onPress={() => setSelected({ target: item.fromUid, messageId: item.id! })}
                />
              )}
            </View>
          );
        }}
        ListEmptyComponent={
          cached || loadError ? null : (
            <View style={styles.emptyCard}>
              <Text style={styles.emptyTitle}>Start the conversation</Text>
              <Text style={styles.emptyText}>
                Send a first message about what you want to practice.
              </Text>
              <Text style={styles.starterText}>
                Try: "Hi, what language goal are you working on this week?"
              </Text>
              <Text style={styles.starterText}>
                Or: "Want to trade short text practice messages today?"
              </Text>
            </View>
          )
        }
      />

      {readFailed && latestVisible && !blockedMessage && !loadError ? (
        <AppButton title="Retry read receipt" onPress={() => setReadRetry((n) => n + 1)} />
      ) : null}
      {loadError ? (
        <AppButton
          title="Chat unavailable · Retry"
          onPress={() => {
            setCached(true);
            setLoadError(null);
            setEpoch((v) => v + 1);
          }}
        />
      ) : cached ? (
        <Text>Waiting for server connection…</Text>
      ) : null}
      {partnerProfileError ? <Text style={styles.loadError}>{partnerProfileError}</Text> : null}
      {blockedMessage ? (
        <View style={styles.blockedNotice}>
          <Text style={styles.blockedNoticeText}>{blockedMessage}</Text>
        </View>
      ) : null}
      {sendError ? (
        <Text accessibilityRole="alert" style={styles.loadError}>
          {sendError}
        </Text>
      ) : null}

      {attempt && !sending ? (
        <View>
          <Text>
            Send unconfirmed. Check history first. Retry uses the same message ID. Restarting clears
            this draft.
          </Text>
          <AppButton
            variant="secondary"
            title="I checked history · Dismiss draft"
            onPress={() => {
              if (uncertainSends.get(sendKey) === attempt) invalidateSend();
            }}
          />
        </View>
      ) : null}
      <View style={[styles.inputArea, { paddingBottom: Math.max(bottom, spacing.md) }]}>
        <View style={styles.inputRow}>
          <TextInput
            accessibilityLabel="Message"
            style={[styles.input, inputDisabled && styles.inputDisabled]}
            value={draft}
            onChangeText={(text) => {
              if (mounted.current && !uncertainSends.has(sendKey) && !inputDisabled) setDraft(text);
            }}
            editable={!inputDisabled && !attempt}
            placeholder={blockedMessage ? 'Messaging is disabled' : 'Write a message...'}
            placeholderTextColor={colors.textMuted}
            multiline
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={sendTitle}
            accessibilityState={{ disabled: sendDisabled, busy: sending }}
            onPress={send}
            disabled={sendDisabled}
            style={({ pressed }) => [
              styles.sendButton,
              pressed && styles.sendPressed,
              sendDisabled && styles.sendDisabled,
            ]}
          >
            <Text style={styles.sendText}>{sendTitle}</Text>
          </Pressable>
        </View>
      </View>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: colors.background,
  },
  list: {
    flex: 1,
  },
  listContent: {
    padding: spacing.lg,
    flexGrow: 1,
  },
  headerProfile: {
    maxWidth: 240,
    flexDirection: 'row',
    alignItems: 'center',
  },
  headerAvatarWrap: {
    marginRight: spacing.sm,
  },
  headerName: {
    ...typography.subtitle,
    fontSize: 16,
    maxWidth: 190,
  },
  emptyCard: {
    alignSelf: 'stretch',
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    padding: spacing.lg,
    marginTop: spacing.xxl,
  },
  emptyTitle: {
    ...typography.subtitle,
    fontSize: 16,
    textAlign: 'center',
    marginBottom: spacing.xs,
  },
  emptyText: {
    ...typography.body,
    color: colors.textMuted,
    textAlign: 'center',
    marginBottom: spacing.md,
  },
  starterText: {
    ...typography.caption,
    backgroundColor: colors.primarySoft,
    borderRadius: radius.sm,
    padding: spacing.sm,
    marginTop: spacing.sm,
  },
  bubble: {
    maxWidth: '80%',
    borderRadius: radius.lg,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    marginBottom: spacing.sm,
  },
  bubbleMine: {
    alignSelf: 'flex-end',
    backgroundColor: colors.primary,
  },
  bubbleTheirs: {
    alignSelf: 'flex-start',
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  textMine: {
    ...typography.body,
    color: '#FFFFFF',
  },
  textTheirs: {
    ...typography.body,
  },
  loadError: {
    ...typography.caption,
    color: colors.danger,
    marginHorizontal: spacing.lg,
    marginBottom: spacing.sm,
  },
  blockedNotice: {
    marginHorizontal: spacing.lg,
    marginBottom: spacing.sm,
    backgroundColor: colors.dangerSoft,
    borderRadius: radius.md,
    padding: spacing.md,
  },
  blockedNoticeText: {
    ...typography.body,
    color: colors.danger,
  },
  inputArea: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
    backgroundColor: colors.background,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  inputRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: spacing.sm,
  },
  input: {
    ...typography.body,
    flex: 1,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.lg,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    minHeight: 46,
    maxHeight: 110,
  },
  inputDisabled: {
    backgroundColor: colors.chipBg,
    color: colors.textMuted,
  },
  sendButton: {
    minHeight: 46,
    justifyContent: 'center',
    maxWidth: '45%',
    backgroundColor: colors.primary,
    borderRadius: radius.lg,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm + 2,
  },
  sendPressed: {
    opacity: 0.75,
  },
  sendDisabled: {
    opacity: 0.45,
  },
  sendText: {
    ...typography.button,
    color: '#FFFFFF',
  },
});
