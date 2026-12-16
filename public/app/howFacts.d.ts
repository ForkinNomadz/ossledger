/**
 * Types for public/app/howFacts.js, so the node tests (under tsconfig.json, which does not
 * allowJs) can read the page's facts and copy directly. The client program
 * (tsconfig.client.json) typechecks the .js itself.
 */
export interface HowFacts {
  claimDays: number;
  snoozeDays: number;
  followUpDays: number;
  turnDays: number;
  windowDays: number;
  notNowCap: number;
  starveThreshold: number;
  reviewLapseDays: number;
  reviewPoints: number;
  pointsMin: number;
  pointsMax: number;
  searchCap: number;
  weightMerged: number;
  weightFirstTime: number;
  weightLesson: number;
  stuckOpenDays: number;
  leaderboardFrozenWeeks: number;
  activityWindowDays: number;
  activityPageSize: number;
  turnLengthWeeks: number[];
  extensionDays: number;
  extendLimit: number;
  quietDays: number;
  quietReturnDays: number;
  creditWeeks: number;
  roundPenalty: number;
  metricsSparkWeeks: number;
  metricsWindowDays: number[];
  mcpTools: number;
  permissionsAsked: number;
}

export type HowFactChip = [string | number, string, string];

export interface HowTopic {
  id: string;
  title: string;
  icon: string;
  page: string;
  href: string;
  lead: (facts: HowFacts) => string;
  facts: (facts: HowFacts) => HowFactChip[];
  steps: (facts: HowFacts) => [string, string][];
  example: (facts: HowFacts) => { title: string; lines: string[] };
  know: (facts: HowFacts) => string[];
  faq: (facts: HowFacts) => [string, string][];
}

export interface HowGroup {
  id: string;
  title: string;
  blurb: string;
  sections: string[];
}

export interface HowSection {
  id: string;
  title: string;
  body: (facts: HowFacts) => string[];
  links: { label: string; href: string }[];
}

export declare const HOW_FACTS: HowFacts;
export declare const HOW_GROUPS: HowGroup[];
export declare const HOW_TOPICS: HowTopic[];
export declare const HOW_ORDER: string[];
export declare function howTopic(id: string): HowTopic | undefined;
export declare function topicStrings(topic: HowTopic, facts?: HowFacts): string[];
export declare function howStrings(facts?: HowFacts): string[];
export declare const HOW_SECTIONS: HowSection[];
export declare function agentGuideLines(endpoint?: string): string[];
