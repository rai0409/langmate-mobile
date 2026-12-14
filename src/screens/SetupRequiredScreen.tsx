import React from 'react';
import { ScrollView, StyleSheet, Text } from 'react-native';
import { colors, spacing, typography } from '../theme/theme';

import { getFirebaseConfigurationError } from '../firebase/config';

export function SetupRequiredScreen() {
  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Text style={styles.title}>Firebase setup required</Text>
      <Text style={styles.body}>{getFirebaseConfigurationError()}</Text>
      <Text style={styles.body}>
        This build cannot connect. For local development, check the development build identity and
        Firebase Emulator Suite settings in .env.example.
      </Text>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: colors.background,
  },
  content: {
    padding: spacing.xl,
    paddingTop: spacing.xxl * 2,
  },
  title: {
    ...typography.title,
    marginBottom: spacing.lg,
  },
  body: {
    ...typography.body,
    marginBottom: spacing.md,
  },
});
