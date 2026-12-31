import fs from 'node:fs';
import path from 'node:path';
import { getTranscriptPaths } from '../shared/paths.js';

export interface TranscriptStep {
  step_index: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  content?: string;
  thinking?: string;
  tool_calls?: Array<{ name?: string; args?: Record<string, unknown> }>;
  truncated_fields?: string[];
}

export interface TurnSnapshot {
  userStepIndex: number;
  lastStepIndex: number;
  userPrompt: string;
  assistantText: string;
  toolSteps: string[];
  hasFinalAnswer: boolean;
}

export function stripUserRequestWrapper(raw: string): string {
  const match = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (match) return match[1].trim();
  return raw.trim();
}

export function readTranscriptSteps(transcriptPath: string): TranscriptStep[] {
  const fullCandidate = transcriptPath.endsWith('transcript.jsonl')
    ? path.join(path.dirname(transcriptPath), 'transcript_full.jsonl')
    : transcriptPath;
  const target = fs.existsSync(fullCandidate) ? fullCandidate : transcriptPath;
  if (!fs.existsSync(target)) return [];

  let raw: string;
  try {
    raw = fs.readFileSync(target, 'utf8');
  } catch {
    return [];
  }

  const steps: TranscriptStep[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as TranscriptStep;
      steps.push(parsed);
    } catch {
      // Ignore partial trailing line while being written
    }
  }
  return steps;
}

export function getLatestStepIndex(conversationId: string): number {
  const { transcriptPath } = getTranscriptPaths(conversationId);
  const steps = readTranscriptSteps(transcriptPath);
  if (steps.length === 0) return -1;
  return steps[steps.length - 1].step_index ?? steps.length - 1;
}

function summarizeToolCall(call: { name?: string; args?: Record<string, unknown> }): string {
  const name = call.name || 'tool';
  const args = call.args || {};
  if (typeof args.toolSummary === 'string' && args.toolSummary) {
    return `\`${name}\`: ${args.toolSummary}`;
  }
  if (typeof args.CommandLine === 'string' && args.CommandLine) {
    return `\`${name}\`: \`${args.CommandLine.slice(0, 60)}\``;
  }
  if (typeof args.Path === 'string' && args.Path) {
    return `\`${name}\`: ${path.basename(args.Path)}`;
  }
  if (typeof args.query === 'string' && args.query) {
    return `\`${name}\`: ${args.query.slice(0, 50)}`;
  }
  return `\`${name}\``;
}

/**
 * Extracts the latest turn (user input + subsequent planner responses & tool steps).
 * If `afterStepIndex` is provided, only considers USER_INPUT strictly after that step index.
 */
export function extractLatestTurn(
  transcriptPath: string,
  afterStepIndex = -1,
): TurnSnapshot | null {
  const steps = readTranscriptSteps(transcriptPath);
  if (steps.length === 0) return null;

  let userIdx = -1;
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    const stepNo = step.step_index ?? i;
    if (stepNo <= afterStepIndex) break;
    if (step.type === 'USER_INPUT') {
      userIdx = i;
      break;
    }
  }

  if (userIdx === -1) return null;

  const userStep = steps[userIdx];
  const userPrompt = stripUserRequestWrapper(userStep.content || '');
  const toolSteps: string[] = [];
  let lastProgressText = '';
  let finalAnswerText = '';

  for (let i = userIdx + 1; i < steps.length; i++) {
    const step = steps[i];
    if (step.type !== 'PLANNER_RESPONSE') continue;

    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    for (const call of calls) {
      if (call.name === 'update_focus' || call.name === 'update_steps') continue;
      toolSteps.push(summarizeToolCall(call));
    }

    const content = (step.content || '').trim();
    if (content) {
      lastProgressText = content;
      if (calls.length === 0) {
        finalAnswerText = content;
      }
    }
  }

  const lastStep = steps[steps.length - 1];
  return {
    userStepIndex: userStep.step_index ?? userIdx,
    lastStepIndex: lastStep.step_index ?? steps.length - 1,
    userPrompt,
    assistantText: finalAnswerText || lastProgressText,
    toolSteps,
    hasFinalAnswer: Boolean(finalAnswerText),
  };
}
