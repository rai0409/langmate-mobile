import { fieldStyle } from '../theme/theme';
import React, { useState, useEffect } from 'react';
import { Button, Text, TextInput, View, ScrollView } from 'react-native';
import { doc, collection } from 'firebase/firestore';
import { useAuth } from '../context/AuthContext';
import { callSafety } from '../repositories/callSafety';
import { getConfiguredDb } from '../repositories/firestoreHelpers';
import { blockUser, reportUser } from '../repositories/safetyRepository';

type Summary = { accepted?: boolean; action: string; generation: number; until: number | null };
export function useSafety(uid?: string, session = 0) {
  const [result, setResult] = useState<{ uid: string; session: number; state: Summary } | null>(
    null,
  );
  useEffect(() => {
    setResult(null);
    if (!uid) return;
    let mounted = true;
    let latest = 0;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    async function refresh(owner: string) {
      const attempt = ++latest;
      const failed = () => {
        if (mounted && latest === attempt)
          setResult({
            uid: owner,
            session,
            state: { action: 'unavailable', generation: 0, until: null },
          });
      };
      clearTimeout(expiry);
      expiry = setTimeout(() => {
        failed();
        if (latest === attempt) latest++;
      }, 10000);
      try {
        const state = (await callSafety(owner, { kind: 'access' })) as Summary;
        if (mounted && latest === attempt) {
          clearTimeout(expiry);
          if (
            !['none', 'warn', 'restrict', 'suspend', 'ban'].includes(state.action) ||
            !Number.isSafeInteger(state.generation) ||
            state.generation < 0 ||
            (state.action === 'suspend' && (!state.until || state.until <= Date.now()))
          )
            return failed();
          setResult({ uid: owner, state, session });
          if (state.action === 'suspend')
            expiry = setTimeout(failed, Math.min(40000, state.until! - Date.now()));
        }
      } catch {
        failed();
      }
    }
    void refresh(uid);
    const timer = setInterval(() => void refresh(uid), 30000);
    return () => {
      mounted = false;
      clearInterval(timer);
      clearTimeout(expiry);
    };
  }, [uid, session]);
  return result && result.session === session && result.uid === uid ? result.state : null;
}
export function SafetyScreen({
  state,
  children,
  onDelete,
  onContinue,
  fixedTarget,
  evidence,
}: {
  fixedTarget?: string;
  evidence?: { matchId: string; messageId: string };
  state: Summary;
  children?: React.ReactNode;
  onDelete: () => void;
  onContinue?: () => void;
}) {
  const { currentUser, signOut } = useAuth();
  const [text, setText] = useState('');
  const [target, setTarget] = useState(fixedTarget ?? '');
  const [reason, setReason] = useState<
    'other' | 'spam' | 'harassment' | 'fake_profile' | 'inappropriate_content'
  >('other');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = React.useRef(new Map<string, string>());
  const locked = React.useRef(false);
  const [sent, setSent] = useState('');
  if (!currentUser) return null;
  const uid = currentUser.uid;
  const reportKey = JSON.stringify([uid, target, reason, text.trim(), evidence]);
  async function submit(key: string, operation: (id: string) => Promise<unknown>) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setNotice('');
    try {
      const operationId =
        pending.current.get(key) ?? doc(collection(getConfiguredDb(), 'reports')).id;
      pending.current.set(key, operationId);
      await operation(operationId);
      pending.current.delete(key);
      if (key === reportKey) setSent(key);
      setNotice('Request received.');
    } catch (e) {
      const message = e instanceof Error ? e.message : '';
      const rejected = [
        'invalid-argument',
        'permission-denied',
        'already-exists',
        'failed-precondition',
      ].includes((e as { code?: string })?.code ?? '');
      if (rejected) pending.current.delete(key);
      setNotice(
        message.startsWith('Limit reached')
          ? message
          : rejected
            ? 'Request rejected. Check your details.'
            : 'Result unknown. Retry with the same details.',
      );
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  return (
    <ScrollView
      automaticallyAdjustKeyboardInsets
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ padding: 24, gap: 16 }}
    >
      <Text accessibilityRole="header">
        {fixedTarget
          ? 'Safety options'
          : state.action === 'checking'
            ? 'Checking account status…'
            : state.action === 'unavailable'
              ? 'Could not verify account status. Retrying…'
              : 'Account status · ' + state.action}
      </Text>
      {children}
      {state.until && <Text>Until {new Date(state.until).toLocaleString()}</Text>}
      {state.action === 'restrict' && (
        <Text>Discovery, chat, profile changes and notifications are paused.</Text>
      )}
      {onContinue && <Button title="Continue" onPress={onContinue} />}
      <View>
        <TextInput
          style={fieldStyle}
          accessibilityLabel="Appeal or report details"
          placeholder="Appeal or report details"
          multiline
          maxLength={2000}
          value={text}
          onChangeText={setText}
        />
        {state.generation > 0 && state.action !== 'none' && (
          <Button
            title="Submit appeal"
            disabled={busy || !text.trim()}
            onPress={() =>
              submit(
                JSON.stringify(['appeal', uid, state.generation, text.trim()]),
                (operationId) =>
                  callSafety(uid, {
                    kind: 'appeal',
                    generation: state.generation,
                    text,
                    operationId,
                  }),
              )
            }
          />
        )}
      </View>
      {!fixedTarget && (
        <TextInput
          style={fieldStyle}
          accessibilityLabel="Account ID for block or report"
          placeholder="Account ID for block or report"
          value={target}
          autoCapitalize="none"
          onChangeText={setTarget}
        />
      )}
      <Button
        disabled={busy || !target || target === uid}
        title="Block"
        onPress={() => submit('block', () => blockUser(uid, target))}
      />
      {evidence &&
        (['spam', 'harassment', 'inappropriate_content', 'fake_profile', 'other'] as const).map(
          (value) => (
            <Button
              key={value}
              title={(reason === value ? '✓ ' : '') + value}
              onPress={() => setReason(value)}
            />
          ),
        )}
      {sent === reportKey ? (
        <Button
          title="Start another report"
          onPress={() => {
            setSent('');
            setNotice('');
            setText('');
          }}
        />
      ) : (
        <Button
          disabled={busy || !target || target === uid}
          title={evidence ? 'Submit message report' : 'Report account'}
          onPress={() =>
            submit(reportKey, (operationId) =>
              reportUser(uid, target, reason, text, operationId, evidence),
            )
          }
        />
      )}
      <Text accessibilityLiveRegion="polite">{notice}</Text>
      {!fixedTarget && (
        <>
          <Button title="Manage account deletion" onPress={onDelete} />
          <Button title="Sign out" onPress={signOut} />
        </>
      )}
    </ScrollView>
  );
}
