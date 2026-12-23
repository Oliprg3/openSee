// Risk assessment for actions an agent wants to perform. Pure functions, shared by direct and
// OpenCode engines. (Kept separate from risk.ts so the runner can import types without the catalog.)

export type RiskDecision = 'allow' | 'allow_run' | 'deny';

export interface RiskAssessment {
  risky: boolean;
  reason: string;
  /** "Allow for this run" groups decisions by this key. */
  key: string;
  label: string;
}

export interface RiskContext {
  elementName?: string;
  focusedName?: string;
}
