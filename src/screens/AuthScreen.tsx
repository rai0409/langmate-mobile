import { SafeAreaView } from 'react-native-safe-area-context';
import { PolicyPanel } from '../components/PolicyPanel';
import React, { useState } from 'react';
import { KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, View } from 'react-native';
import { AppButton } from '../components/AppButton';
import { AppTextInput } from '../components/AppTextInput';
import { useAuth } from '../context/AuthContext';
import { colors, spacing, typography } from '../theme/theme';
import { logAppError } from '../utils/errorLogging';
import { errorMessage } from '../utils/notify';

export function AuthScreen() {
  const { signIn, signUp } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<'login' | 'signup' | null>(null);
  const busy = pending !== null;

  const validate = (): boolean => {
    if (!email.trim()) {
      setError('Please enter your email address.');
      return false;
    }
    if (!password) {
      setError('Please enter your password.');
      return false;
    }
    return true;
  };

  // On success, onAuthStateChanged moves the app forward; on failure we show
  // the error and never a success state.
  const handle = async (action: 'login' | 'signup') => {
    setError(null);
    if (!validate()) return;
    setPending(action);
    try {
      if (action === 'login') {
        await signIn(email, password);
      } else {
        await signUp(email, password);
      }
    } catch (e) {
      logAppError('auth_screen_submit_failed', e, { action });
      setError(errorMessage(e));
    } finally {
      setPending(null);
    }
  };

  return (
    <SafeAreaView style={styles.screen}>
      <KeyboardAvoidingView
        style={styles.screen}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
          <Text style={styles.logo}>Pairchi</Text>
          <Text style={styles.tagline}>Find a language partner and practice together.</Text>

          <AppTextInput
            editable={!busy}
            label="Email"
            value={email}
            onChangeText={setEmail}
            placeholder="you@example.com"
            autoCapitalize="none"
            keyboardType="email-address"
          />
          <AppTextInput
            editable={!busy}
            label="Password"
            value={password}
            onChangeText={setPassword}
            placeholder="At least 6 characters"
            secureTextEntry
          />

          {error ? (
            <Text accessibilityRole="alert" style={styles.error}>
              {error}
            </Text>
          ) : null}

          <Text style={typography.caption}>
            18+ only · Review the draft policies below before creating an account.
          </Text>
          <View style={styles.buttons}>
            <AppButton
              title={pending === 'login' ? 'Signing in…' : 'Sign in'}
              onPress={() => handle('login')}
              disabled={busy}
            />
            <View style={styles.buttonGap} />
            <AppButton
              title={pending === 'signup' ? 'Creating account…' : 'Create account'}
              onPress={() => handle('signup')}
              variant="secondary"
              disabled={busy}
            />
          </View>
          <PolicyPanel />
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: colors.background,
  },
  content: {
    flexGrow: 1,
    width: '100%',
    maxWidth: 520,
    alignSelf: 'center',
    justifyContent: 'center',
    padding: spacing.xl,
  },
  logo: {
    fontSize: 34,
    fontWeight: '800',
    color: colors.primary,
    textAlign: 'center',
  },
  tagline: {
    ...typography.caption,
    textAlign: 'center',
    marginTop: spacing.xs,
    marginBottom: spacing.xxl,
  },
  error: {
    ...typography.body,
    color: colors.danger,
    marginBottom: spacing.md,
  },
  buttons: {
    marginTop: spacing.sm,
  },
  buttonGap: {
    height: spacing.md,
  },
});
