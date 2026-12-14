import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { availabilityLabel, learningGoalLabel, levelLabel } from '../constants/options';
import { colors, radius, spacing, typography } from '../theme/theme';
import type { MatchScoreResult, Profile } from '../types/domain';
import {
  formatLanguageList,
  nativeLanguagesForProfile,
  targetLanguagesForProfile,
} from '../utils/profileLanguages';
import { AppButton } from './AppButton';
import { Chip } from './Chip';
import { MatchReasonList } from './MatchReasonList';
import { ProfileAvatar } from './ProfileAvatar';

interface ProfileCardProps {
  profile: Profile;
  scoreResult: MatchScoreResult;
  previewLabel?: string;
  pending?: boolean;
  onConnect: () => void;
  onSkip: () => void;
  onViewProfile: () => void;
}

export function ProfileCard({
  profile,
  scoreResult,
  previewLabel,
  pending,
  onConnect,
  onSkip,
  onViewProfile,
}: ProfileCardProps) {
  return (
    <View style={styles.card}>
      {previewLabel ? (
        <View style={styles.previewBadge}>
          <Text style={styles.previewText}>{previewLabel}</Text>
        </View>
      ) : null}

      <View style={styles.header}>
        <ProfileAvatar profile={profile} size={52} />
        <View style={styles.headerText}>
          <Text style={styles.name}>{profile.displayName}</Text>
          {profile.country ? <Text style={styles.country}>{profile.country}</Text> : null}
        </View>
        <View style={styles.scoreBox}>
          {scoreResult.score !== null ? (
            <>
              <Text style={styles.scoreValue}>{scoreResult.score}</Text>
              <Text style={styles.scoreLabel}>match</Text>
            </>
          ) : (
            <Text style={styles.scoreMissing}>Needs more profile data</Text>
          )}
        </View>
      </View>

      <View style={styles.langRow}>
        <Text style={styles.langItem}>
          Native: {formatLanguageList(nativeLanguagesForProfile(profile))}
        </Text>
        <Text style={styles.langItem}>
          Learning: {formatLanguageList(targetLanguagesForProfile(profile))}
        </Text>
      </View>
      <View style={styles.langRow}>
        <Text style={styles.langItem}>Level: {levelLabel(profile.level)}</Text>
        <Text style={styles.langItem}>Goal: {learningGoalLabel(profile.learningGoal)}</Text>
      </View>

      {profile.bio ? (
        <Text style={styles.bio} numberOfLines={4}>
          {profile.bio}
        </Text>
      ) : null}
      {profile.interests.length > 0 ? (
        <View style={styles.chipRow}>
          {profile.interests.map((interest) => (
            <Chip key={interest} label={interest} />
          ))}
        </View>
      ) : null}

      {profile.availableTimes.length > 0 ? (
        <View style={styles.chipRow}>
          {profile.availableTimes.map((slot) => (
            <Chip key={slot} label={availabilityLabel(slot)} />
          ))}
        </View>
      ) : null}

      {scoreResult.whyMatched.length > 0 || scoreResult.missingFields.length > 0 ? (
        <View style={styles.reasons}>
          <MatchReasonList
            reasons={scoreResult.whyMatched}
            missingFields={scoreResult.missingFields}
          />
        </View>
      ) : null}

      {pending ? (
        <Text accessibilityLiveRegion="polite">Saving choice…</Text>
      ) : (
        <Text style={typography.caption}>
          Choose Skip to pass. Choose Connect to chat if they connect too.
        </Text>
      )}
      <View style={styles.actions}>
        <View style={styles.actionButton}>
          <AppButton title="Skip" disabled={pending} onPress={onSkip} variant="secondary" />
        </View>
        <View style={styles.actionButton}>
          <AppButton title="Connect" disabled={pending} onPress={onConnect} variant="primary" />
        </View>
      </View>
      <AppButton title="View Profile" onPress={onViewProfile} variant="ghost" />
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.lg,
    marginBottom: spacing.lg,
  },
  previewBadge: {
    alignSelf: 'flex-start',
    backgroundColor: colors.dangerSoft,
    borderRadius: radius.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    marginBottom: spacing.sm,
  },
  previewText: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.danger,
  },
  bio: { ...typography.body, lineHeight: 22, marginTop: spacing.sm },
  header: {
    flexWrap: 'wrap',
    rowGap: spacing.sm,
    flexDirection: 'row',
    alignItems: 'flex-start',
    marginBottom: spacing.sm,
  },
  headerText: { minWidth: 110, flex: 1, marginLeft: spacing.md, marginRight: spacing.md },
  name: {
    ...typography.subtitle,
  },
  country: {
    ...typography.caption,
  },
  scoreBox: {
    alignItems: 'center',
    backgroundColor: colors.accentSoft,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    maxWidth: 120,
  },
  scoreValue: {
    fontSize: 22,
    fontWeight: '700',
    color: colors.accent,
  },
  scoreLabel: {
    fontSize: 11,
    color: colors.textMuted,
  },
  scoreMissing: {
    fontSize: 12,
    color: colors.textMuted,
    textAlign: 'center',
  },
  langRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.xs,
    marginBottom: spacing.xs,
  },
  langItem: { width: '100%', ...typography.body },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    marginTop: spacing.sm,
  },
  reasons: {
    marginBottom: spacing.sm,
    marginTop: spacing.md,
    backgroundColor: colors.background,
    borderRadius: radius.md,
    padding: spacing.md,
  },
  actions: {
    flexWrap: 'wrap',
    flexDirection: 'row',
    gap: spacing.md,
    marginTop: spacing.lg,
    marginBottom: spacing.xs,
  },
  actionButton: { minWidth: 102, flex: 1 },
});
