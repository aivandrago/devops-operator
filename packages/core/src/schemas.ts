/**
 * JSON Schemas of the structured answers (SPEC §7): triage, plan and report.
 * Every object is closed. The model never chooses a tier: tiers come from the playbook (§8), and core
 * checks every answer again before it acts on it.
 */

const str = (description: string, extra: object = {}) => ({ type: 'string', description, ...extra });
const strs = (description: string, maxItems = 10) => ({ type: 'array', items: { type: 'string' }, maxItems, description });

export interface TriageAnswer {
  summary: string;
  /** A playbook name from the catalogue, or "none". */
  playbook: string;
  /** An environment from the workspace policy, or "unknown". */
  environment: string;
  inputs: { name: string; value: string }[];
  /** Questions for the requester; non-empty means the task goes to Clarifying. */
  questions: string[];
  /** 1–3 theme tags for recurring work (SPEC §5.11), from the workspace's vocabulary. */
  tags: string[];
  /** What it chose for the questions a person left to dop ("dop decides", SPEC §5.6.20): "<question>: <choice, why>". */
  assumptions?: string[];
  /**
   * Why this playbook fits the ticket better than the others offered (for "none": why none fits), one sentence. Core
   * redacts it and keeps 200 characters; the task page and MCP show it. Optional: older answers have none.
   */
  why?: string;
}

/** The longest triage `why` kept (one sentence on the task page). */
export const TRIAGE_WHY_MAX = 200;

export function triageSchema(playbooks: string[], environments: string[], themes?: readonly string[]): object {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['summary', 'playbook', 'why', 'environment', 'inputs', 'questions', 'tags'],
    properties: {
      summary: str('one or two plain sentences: what is asked and why'),
      playbook: str('the playbook that fits, or "none"', { enum: [...playbooks, 'none'] }),
      why: str('one short sentence (at most 200 characters): why this playbook fits the ticket better than the others in the list; for "none", why none fits. No secrets, no values from the ticket that look like credentials'),
      environment: str('the environment the change touches, or "unknown"', { enum: [...environments, 'unknown'] }),
      inputs: {
        type: 'array',
        maxItems: 20,
        description: "values for the chosen playbook's inputs, under the names listed with it, only when the ticket states them",
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['name', 'value'],
          properties: { name: str('input name'), value: str('value as written in the ticket') },
        },
      },
      questions: strs('questions for the requester when something needed is missing or unclear; empty when nothing is', 5),
      assumptions: strs('only for questions the person left to you (dop decides): one line each, "<the question>: <what you chose and why>"; otherwise leave it out', 10),
      tags: themes?.length
        ? { type: 'array', items: { type: 'string', enum: [...themes] }, maxItems: 3, description: '1 to 3 themes of the ticket, from the list; "other" when none fits' }
        : strs('1 to 3 theme tags, lower case', 3),
    },
  };
}

export interface PlanAnswer {
  steps: { id: string; detail: string }[];
  risks: string[];
  rollback: string;
}

export function planSchema(stepIds: string[]): object {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['steps', 'risks', 'rollback'],
    properties: {
      steps: {
        type: 'array',
        minItems: stepIds.length,
        maxItems: stepIds.length,
        description: "one entry per playbook step, in the playbook's order",
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'detail'],
          properties: {
            id: str('the playbook step id', { enum: stepIds }),
            detail: str('what exactly this step does for this ticket: names, values, commands'),
          },
        },
      },
      risks: strs('what could go wrong, plainly', 5),
      rollback: str('how to undo the change'),
    },
  };
}

export interface ReportAnswer {
  outcome: 'done' | 'blocked' | 'failed';
  summary: string;
  links: string[];
}

export const reportSchema: object = {
  type: 'object',
  additionalProperties: false,
  required: ['outcome', 'summary', 'links'],
  properties: {
    outcome: str('how the task ended', { enum: ['done', 'blocked', 'failed'] }),
    summary: str('a short report for the ticket: what was done, the result, anything the requester must do'),
    links: strs('pull requests, runs and other links the report refers to'),
  },
};
