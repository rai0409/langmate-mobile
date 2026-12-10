import type { MatchScoreResult, Profile } from './domain';

export type RootStackParamList = {
  ProfileEntry: undefined;
  MainTabs: undefined;
  UserDetail: {
    profile: Profile;
    scoreResult: MatchScoreResult;
    isPreview?: boolean;
    discoveryOwner?: string;
  };
  Chat: {
    matchId: string;
    partnerName?: string;
  };
  EditProfile: undefined;
  AccountDeletion: undefined;
};

export type MainTabsParamList = {
  Discover: undefined;
  Matches: undefined;
  Profile: undefined;
};
