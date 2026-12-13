import { SafetyScreen } from './SafetyScreen';
import { compareFirestoreIds } from '../utils/firestoreOrder';
import { useIsFocused } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import React, { useCallback, useEffect, useRef, useState } from 'react';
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
import { LearningSupportBar } from '../components/LearningSupportBar';
import { ProfileAvatar } from '../components/ProfileAvatar';
import { MESSAGE_TEXT_MAX } from '../config/inputLimits';
import { useAuth } from '../context/AuthContext';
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
  const restoredAttempt = useRef(uncertainSends.get(sendKey));
  const [draft, setDraft] = useState(() => restoredAttempt.current?.text ?? '');
  const invalidateSend = useCallback(() => {
    uncertainSends.delete(sendKey);
    restoredAttempt.current = undefined;
    setDraft('');
  }, [sendKey, uncertainSends]);
  const [supportNote, setSupportNote] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [selected, setSelected] = useState<{ target: string; messageId: string } | null>(null);
  const [partnerUid, setPartnerUid] = useState<string | null>(null);
  const [partnerProfile, setPartnerProfile] = useState<Profile | null>(null);
  const [partnerProfileError, setPartnerProfileError] = useState<string | null>(null);
  const [blockedMessage, setBlockedMessage] = useState<string | null>(null);
  const listRef = useRef<FlatList<ChatMessage>>(null);

  const sendLocked = useRef(false);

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
        if (version !== generation.current) return;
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
        if (version !== generation.current) return;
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
      if (version !== generation.current) return;
      if (history !== historyVersion.current) return;
      setHasOlder(page.length === MESSAGES_QUERY_LIMIT);
      setHistoryError(false);
      setMessages((previous) => {
        const known = new Set(previous.map((m) => m.id));
        return [...page.filter((m) => !known.has(m.id)), ...previous];
      });
    } catch (error) {
      if (version !== generation.current) return;
      if ((error as { code?: string }).code === 'permission-denied') {
        invalidateSend();
        generation.current++;
        setMessages([]);
        setHasOlder(false);
        setLoadError('Chat access unavailable.');
      } else setHistoryError(true);
    } finally {
      fetching.current = false;
      setLoadingOlder(false);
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
        setPartnerUid(null);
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
    const unsubscribe = listenBlocksForUser(
      currentUser.uid,
      (blocks) => {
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
        logDevError('ChatScreen.listenBlocks', error);
        setBlockedMessage(
          'Messaging is disabled for this match. Could not verify block status until you reopen this chat.',
        );
      },
    );
    return unsubscribe;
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
    if (!currentUser) {
      notify('Not signed in', 'Please sign in again.');
      return;
    }
    if (blockedMessage) {
      notify('Messaging disabled', blockedMessage);
      return;
    }
    if (sendLocked.current) return;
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
    sendLocked.current = true;
    setSending(true);
    setSendError(null);
    const previousAttempt = restoredAttempt.current ?? uncertainSends.get(sendKey);
    let operation: typeof previousAttempt;
    try {
      // fromUid is always the real authenticated uid — never a placeholder.
      let attempt = previousAttempt;
      if (attempt && attempt.text !== text) {
        throw new Error('Resolve the previous message before changing its text.');
      }
      if (!attempt) {
        attempt = { id: allocateMessageId(matchId), text };
      }
      operation = { ...attempt };
      uncertainSends.set(sendKey, operation);
      restoredAttempt.current = operation;
      await sendMessage(matchId, currentUser.uid, text, attempt.id);
      if (uncertainSends.get(sendKey) !== operation) return;
      uncertainSends.delete(sendKey);
      restoredAttempt.current = undefined;
      setDraft('');
    } catch (e) {
      if (operation && uncertainSends.get(sendKey) !== operation) return;
      logDevError('ChatScreen.send', e);
      const message = getErrorMessage(e);
      setSendError(message);
      if (
        [
          'permission-denied',
          'unauthenticated',
          'failed-precondition',
          'already-exists',
          'invalid-argument',
        ].includes((e as { code?: string }).code ?? '')
      ) {
        uncertainSends.delete(sendKey);
        restoredAttempt.current = undefined;
        setDraft('');
        notify('Messaging unavailable', message);
      } else
        notify(
          'Send status unconfirmed',
          'Check chat history before composing this message again. Retry here to reuse its message ID.',
        );
    } finally {
      sendLocked.current = false;
      setSending(false);
    }
  };

  const inputDisabled = Boolean(blockedMessage) || sending;

  return (
    <KeyboardAvoidingView
      style={styles.screen}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      keyboardVerticalOffset={Platform.OS === 'ios' ? 88 : 0}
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
        <AppButton title="Chat unavailable · Retry" onPress={() => setEpoch((v) => v + 1)} />
      ) : cached ? (
        <Text>Waiting for server connection…</Text>
      ) : null}
      {partnerProfileError ? <Text style={styles.loadError}>{partnerProfileError}</Text> : null}
      {blockedMessage ? (
        <View style={styles.blockedNotice}>
          <Text style={styles.blockedNoticeText}>{blockedMessage}</Text>
        </View>
      ) : null}
      {sendError ? <Text style={styles.loadError}>{sendError}</Text> : null}

      {restoredAttempt.current && !sending ? (
        <View>
          <Text>
            Confirm this send in chat history. Retry reuses its ID. Restarting the app clears this
            draft.
          </Text>
          <AppButton
            title="I checked history · Dismiss draft"
            onPress={() => {
              if (uncertainSends.get(sendKey) === restoredAttempt.current)
                uncertainSends.delete(sendKey);
              restoredAttempt.current = undefined;
              setDraft('');
              setSendError(null);
            }}
          />
        </View>
      ) : null}
      {supportNote ? (
        <Pressable style={styles.supportNote} onPress={() => setSupportNote(null)}>
          <Text style={styles.supportNoteText}>{supportNote}</Text>
          <Text style={styles.supportNoteDismiss}>Tap to dismiss</Text>
        </Pressable>
      ) : null}

      <View style={styles.inputArea}>
        <LearningSupportBar
          onTranslate={() =>
            setSupportNote('Translation preview will appear here. Real AI is not connected yet.')
          }
          onCorrect={() =>
            setSupportNote('Correction preview will appear here. Real AI is not connected yet.')
          }
          onSuggestReply={() =>
            !inputDisabled &&
            !restoredAttempt.current &&
            setDraft('That sounds interesting! Could you tell me more?')
          }
        />
        <View style={styles.inputRow}>
          <TextInput
            style={[styles.input, inputDisabled && styles.inputDisabled]}
            value={draft}
            onChangeText={setDraft}
            editable={!inputDisabled && !restoredAttempt.current}
            placeholder={blockedMessage ? 'Messaging is disabled' : 'Write a message...'}
            placeholderTextColor={colors.textMuted}
            multiline
          />
          <Pressable
            onPress={send}
            disabled={inputDisabled}
            style={({ pressed }) => [
              styles.sendButton,
              pressed && styles.sendPressed,
              inputDisabled && styles.sendDisabled,
            ]}
          >
            <Text style={styles.sendText}>{sending ? 'Sending...' : 'Send'}</Text>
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
  supportNote: {
    marginHorizontal: spacing.lg,
    marginBottom: spacing.sm,
    backgroundColor: colors.accentSoft,
    borderRadius: radius.md,
    padding: spacing.md,
  },
  supportNoteText: {
    ...typography.body,
  },
  supportNoteDismiss: {
    ...typography.caption,
    marginTop: spacing.xs,
  },
  inputArea: {
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.lg,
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
    maxHeight: 120,
  },
  inputDisabled: {
    backgroundColor: colors.chipBg,
    color: colors.textMuted,
  },
  sendButton: {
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
