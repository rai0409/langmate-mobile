import React, { useState } from 'react';
import { Button, Text, View, Switch } from 'react-native';
import documents from '../../functions/src/documents.json';
import { callSafety } from '../repositories/callSafety';

export const hash = '9e14948e9fd0b9feef7fee5e028cb606b1c868083121df83d794e0218ab1d60c';
const labels = {
  terms: '利用規約',
  privacy: 'プライバシーポリシー',
  community: 'コミュニティ指針',
  help: '設定・請求・問い合わせ',
};
export function PolicyPanel({ uid, onAccepted }: { uid?: string; onAccepted?: () => void }) {
  const [section, open] = useState<keyof typeof labels | null>(null);
  const [adult, setAdult] = useState(false);
  const [agree, setAgree] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  async function submit() {
    if (!uid || !adult || !agree || busy || documents.status !== 'draft') return;
    setBusy(true);
    setError(false);
    try {
      await callSafety(uid, {
        kind: 'acceptPolicy',
        adult,
        agree,
        version: documents.version,
        hash,
      });
      onAccepted?.();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <View style={{ gap: 8, paddingVertical: 12 }}>
      <Text accessibilityRole="header">Pairchi · 18歳以上限定（開発版・未承認）</Text>
      {(Object.keys(labels) as (keyof typeof labels)[]).map((key) => (
        <View key={key}>
          <Button title={labels[key]} onPress={() => open(section === key ? null : key)} />
          {section === key && (
            <Text selectable style={{ lineHeight: 23, padding: 12 }}>
              {documents[key]}
            </Text>
          )}
        </View>
      ))}
      {uid && onAccepted && (
        <>
          <Text>私は18歳以上です（自己申告）</Text>
          <Switch accessibilityLabel="18歳以上" value={adult} onValueChange={setAdult} />
          <Text>規約案と指針に同意し、プライバシー説明を確認しました。開発用の記録です。</Text>
          <Switch accessibilityLabel="規約案に同意" value={agree} onValueChange={setAgree} />
          <Button title="開発版の同意を記録" disabled={!adult || !agree || busy} onPress={submit} />
          {error && <Text>記録を確認できません。最新版を確認し再試行してください。</Text>}
        </>
      )}
    </View>
  );
}
