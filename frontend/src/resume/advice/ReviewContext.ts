import { createContext } from 'react';
import type { ResumePriorIssue } from '@techspar/contracts';

export type PreviousReport = {
  account: string;
  copyId: string;
  issues: ResumePriorIssue[];
  score: number;
  targetRole: string;
  jdText: string;
};

// Keep diagnostic data in this editor session only, never in router history or resume storage.
export const ReviewContext = createContext<{
  previous: PreviousReport | null;
  setPrevious: (report: PreviousReport | null) => void;
} | null>(null);
