// dop · the server's answers as the dashboard reads them: core's own types, named here once for the page's
// TypeScript, never copied. Types only: nothing of it is in the built page (the UI build does not follow the import).
declare namespace DopApi {
  /** GET /api/device/pending?code= */
  type DevicePending = import('@devops-operator/core').DevicePending;
  /** POST /api/device/approve | deny */
  type DeviceDecision = import('@devops-operator/core').DeviceDecision;
  /** An agent's schedule (Agent spec.schedule): its windows, holidays, who it pages. */
  type AgentSchedule = import('@devops-operator/resources').AgentSchedule;
  /** A pre-approved night action of the Policy. */
  type NightAction = import('@devops-operator/resources').NightAction;
  /** A page of an agent on duty (GET /api/oncall, /api/agents/<name>/schedule: pages). */
  type PageView = import('@devops-operator/core').PageView;
  /** An agent's duty now (/api/oncall agents, /api/agents/<name>/schedule status). */
  type DutyStatus = ReturnType<import('@devops-operator/core').OnCall['status']>[number];
  /** The night report of an agent (/api/agents/<name>/schedule report). */
  type NightReport = import('@devops-operator/core').NightReport;
}
