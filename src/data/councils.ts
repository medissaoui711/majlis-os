import type { Council } from '../context/AppContext';

export type CouncilDefinition = {
  council: Council;
  chief: string;
  members: readonly string[];
};

/**
 * Canonical client-side council directory.
 * Keep names and counts aligned with GET /api/councils and
 * docs/COUNCIL-GOVERNANCE.md.
 */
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
  security: {
    council: 'security',
    chief: 'Chief Security Architect',
    members: [
      'Chief Security Architect',
      'Vibe Coding Security',
      'Application Security',
      'Ethical Penetration Tester',
      'Red Team',
      'Blue Team',
      'API Security',
      'Cloud & Infra',
      'DevSecOps & Supply Chain',
      'AI & LLM Security',
      'OWASP Auditor',
      'Risk & Remediation',
    ],
  },
};
