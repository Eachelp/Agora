"use strict";

// 프로젝트의 작업 기록(결정·작업): 화면에 보낼 프로젝트별 묶음, 확정된 결정과 진행 중인 작업을 프롬프트에 넣을 글.
// ctx는 createChatFeature(chat-ipc.js)가 넘기는 공용 상태와 함수다. let 상태는 접근자라 늘 지금 값을 읽는다.

const { ROLE_DEFS, TASK_STATUSES } = require("../../agora/workflow-store");

const TASK_STATUS_LABELS = Object.freeze({
  todo: "할 일",
  in_progress: "진행 중",
  review: "검토 중",
  blocked: "막힘",
});

function createWorkflowContext(ctx) {
  function workflowForProject(projectId = ctx.getActiveProjectId()) {
    const workflow = ctx.ensureWorkflowStore();
    if (!workflow || !projectId) {
      return {
        decisions: [],
        tasks: [],
        roles: ROLE_DEFS,
        statuses: TASK_STATUSES,
        readOnly: Boolean(ctx.workflowStoreError),
      };
    }
    return workflow.forProject(projectId);
  }

  function buildWorkflowContext(projectId) {
    const workflow = ctx.ensureWorkflowStore();
    if (!workflow || !projectId) return "";
    const decisions = workflow.listDecisions(projectId).filter((d) => d.status === "confirmed");
    const tasks = workflow
      .listTasks(projectId)
      // 옛 Planner 카드(origin "planner")는 진행 중에 머문 채 매 프롬프트에 새지 않게 뺀다. 데이터는 그대로 둔다.
      .filter((t) => t.origin !== "planner" && ["todo", "in_progress", "review", "blocked"].includes(t.status));
    if (decisions.length === 0 && tasks.length === 0) return "";
    const lines = [];
    if (decisions.length > 0) {
      lines.push("[확정된 결정]");
      for (const d of decisions) {
        const summary = d.content.length > 200 ? `${d.content.slice(0, 200)}...` : d.content;
        lines.push(`- ${d.title || "(제목 없음)"}: ${summary}`);
      }
    }
    if (tasks.length > 0) {
      if (lines.length > 0) lines.push("");
      lines.push("[진행 중 작업]");
      for (const t of tasks) {
        lines.push(`- ${t.title} (${TASK_STATUS_LABELS[t.status] || t.status})`);
      }
    }
    return lines.join("\n");
  }

  return { workflowForProject, buildWorkflowContext };
}

module.exports = { createWorkflowContext };
