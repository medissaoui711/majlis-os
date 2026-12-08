import type { Council } from '../context/AppContext';

export type CouncilDefinition = {
  council: Council;
  chief: string;
  members: readonly string[];
};

/** Canonical marketing-agency team directory. */
export const councils: Record<Council, CouncilDefinition> = {
  marketing: {
    council: 'marketing',
    chief: 'Chief of Staff',
    members: [
      'Chief of Staff',
      'Researcher',
      'Strategist',
      'Copywriter',
      'Designer',
      'Media Buyer',
      'Sales',
      'Support',
    ],
  },
};
