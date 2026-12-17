import type { OutboundMessage } from '../core/index.ts'
import type { Tone } from '../../shared/notice.ts'
import type { ApprovalRequest } from '../../shared/approval.ts'

/** 发件箱里的通知：能归到一个 PR 的带上 `pr`（`owner/repo#编号`）和 `tone`；等你放行的带上 `approve`（放行的是哪个头提交）。 */
export interface HubMessage extends OutboundMessage { pr?: string; tone?: Tone; approve?: string; approval?: ApprovalRequest }
