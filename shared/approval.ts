/** Durable human decisions exchanged between the hub and the executor. */
export type ApprovalReason = 'review-limit' | 'evaluator-dispute' | 'high-risk'
export type ApprovalDecision = 'approve' | 'invalid' | 'counterexample' | 'uphold' | 'confirm'
export interface ApprovalTest { testId: string; kind: string; scenario: string; expect: string; failure: string }
export interface ApprovalRequest { reason: ApprovalReason; evalRef?: string; tests?: ApprovalTest[]; testId?: string; test?: string; evidence?: string }
export interface Approval { pr: string; head: string; at: string; reason?: ApprovalReason; decision?: ApprovalDecision; evalRef?: string; testId?: string; kind?: string; scenario?: string; expect?: string; failure?: string; test?: string; evidence?: string; rationale?: string; consumedAt?: string }
