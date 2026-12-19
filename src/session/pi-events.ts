// Maps pi-agent-core events to session log events. Assign `logger.handle` to agent.subscribe: the agent awaits it,
// so an event is durable before the loop moves on (for example before a tool executes).
import type { AgentEvent } from '@earendil-works/pi-agent-core';
import type { SessionRecorder } from './recorder';
import type { AgentMode, ApprovalOutcome, LogMessage, TurnEndReason } from './types';

export interface TurnContext {
  mode: AgentMode;
  provider: string;
  model: string;
}

export interface ApprovalAsk {
  id: string;
  tool: string;
  argsHash: string;
  revision: number;
  summary: string;
}

const plain = (m: unknown) => JSON.parse(JSON.stringify(m)) as LogMessage;

export class PiEventLogger {
  private turnOpen = false;
  private stepOpen = false;

  constructor(
    private readonly recorder: SessionRecorder,
    private readonly ctx: TurnContext,
  ) {}

  readonly handle = async (event: AgentEvent): Promise<void> => {
    switch (event.type) {
      case 'agent_start':
        this.turnOpen = true;
        return this.recorder.record({ type: 'turn/start', data: { ...this.ctx } });
      case 'turn_start':
        this.stepOpen = true;
        return this.recorder.record({ type: 'step/start', data: {} });
      case 'turn_end':
        if (!this.stepOpen) return; // a run failure can emit turn_end without a step; the step was already closed or never opened
        this.stepOpen = false;
        return this.recorder.record({ type: 'step/end', data: {} });
      case 'message_end':
        return this.inStep().then(() => this.message(plain(event.message)));
      case 'tool_execution_start':
        return this.inStep().then(() => this.recorder.record({ type: 'tool/call', data: { toolCallId: event.toolCallId, name: event.toolName } }));
      default:
        return;
    }
  };

  /** pi-agent-core's run-failure path emits a message without turn_start; open a step so the log nests correctly. */
  private async inStep(): Promise<void> {
    if (this.turnOpen && !this.stepOpen) {
      this.stepOpen = true;
      await this.recorder.record({ type: 'step/start', data: {} });
    }
  }

  private message(message: LogMessage): Promise<void> {
    switch (message.role) {
      case 'system':
        return this.recorder.record({ type: 'system/message', data: { message } });
      case 'user':
        return this.recorder.record({ type: 'user/message', data: { message } });
      case 'assistant': {
        // Failed, aborted and empty answers are attempts: they stay visible in the log but never enter the model's history.
        const parts = Array.isArray(message.content) ? message.content as { type?: string; text?: string }[] : [];
        const empty = message.stopReason === 'stop' && !parts.some((p) => (p.type === 'text' && !!p.text?.trim()) || p.type === 'toolCall');
        const attempt = message.stopReason === 'error' || message.stopReason === 'aborted' || empty;
        return this.recorder.record({ type: attempt ? 'assistant/attempt' : 'assistant/message', data: { message } });
      }
      case 'toolResult':
        return this.recorder.record({ type: 'tool/result', data: { message } });
      default:
        return Promise.resolve();
    }
  }

  /** Close an open step and turn. Call in `finally` after agent.prompt: an aborted or failed run may not emit turn_end/agent_end. */
  async endTurn(reason: TurnEndReason): Promise<void> {
    if (this.stepOpen) {
      this.stepOpen = false;
      await this.recorder.record({ type: 'step/end', data: {} });
    }
    if (this.turnOpen) {
      this.turnOpen = false;
      await this.recorder.record({ type: 'turn/end', data: { reason } });
    }
  }

  /** Only valid while the log holds just `session/start`; the caller decides. */
  logLeadingSystem(message: unknown): Promise<void> {
    return this.recorder.record({ type: 'system/message', data: { message: plain(message) } });
  }

  approvalAsked(r: ApprovalAsk): Promise<void> {
    return this.recorder.record({
      type: 'approval/asked',
      data: { approvalId: r.id, tool: r.tool, argsHash: r.argsHash, revision: r.revision, summary: r.summary },
    });
  }

  approvalDecided(id: string, outcome: ApprovalOutcome): Promise<void> {
    return this.recorder.record({ type: 'approval/decided', data: { approvalId: id, outcome } });
  }
}
