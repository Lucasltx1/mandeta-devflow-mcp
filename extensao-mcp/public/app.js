const tokenInput = document.getElementById("token-input");
const refreshBtn = document.getElementById("refresh-btn");
const demoBtn = document.getElementById("demo-btn");
const alertBanner = document.getElementById("alert-banner");
const agentsGrid = document.getElementById("agents-grid");
const tasksContainer = document.getElementById("tasks-container");
const logsContainer = document.getElementById("logs-container");
const agentsSummary = document.getElementById("agents-summary");
const tasksSummary = document.getElementById("tasks-summary");
const logsSummary = document.getElementById("logs-summary");

const TOKEN_STORAGE_KEY = "extensao_mcp_admin_token";

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function showLoading() {
  alertBanner.classList.add("hidden");
  agentsGrid.innerHTML = Array.from({ length: 3 }, () => '<div class="skeleton"></div>').join("");
  tasksContainer.innerHTML = '<div class="skeleton"></div>';
  logsContainer.innerHTML = '<div class="skeleton"></div>';
}

function showBanner(message) {
  alertBanner.textContent = message;
  alertBanner.classList.remove("hidden");
}

function getAgentStatus(agent) {
  const ratio = agent.daily_quota > 0 ? agent.used_quota / agent.daily_quota : 1;
  if (!agent.active || ratio >= 1) {
    return { label: "esgotado", cls: "badge-exhausted", ratio };
  }
  if (ratio >= 0.9) {
    return { label: "ocupado", cls: "badge-busy", ratio };
  }
  return { label: "disponível", cls: "badge-available", ratio };
}

function renderAgents(agents) {
  agentsSummary.textContent = `${agents.length} ativo(s)`;
  if (!agents.length) {
    agentsGrid.innerHTML = '<div class="empty-state">Nenhum agente ativo cadastrado.</div>';
    return [];
  }

  const nearLimit = [];
  agentsGrid.innerHTML = agents
    .map((agent) => {
      const { label, cls, ratio } = getAgentStatus(agent);
      const pct = Math.min(100, Math.round(ratio * 100));
      const isAlert = ratio >= 0.9;
      if (isAlert) nearLimit.push(`${agent.name} (${pct}%)`);

      const fillCls = isAlert ? "danger" : pct >= 70 ? "warn" : "";
      const specialties = Array.isArray(agent.specialties) ? agent.specialties : [];

      return `
        <article class="agent-card ${isAlert ? "quota-alert" : ""}">
          <div class="agent-top">
            <div>
              <div class="agent-name">${escapeHtml(agent.name)}</div>
              <div class="agent-family">${escapeHtml(agent.family)} · max: ${escapeHtml(agent.max_weight)}</div>
            </div>
            <span class="badge ${cls}">${label}</span>
          </div>
          <div class="specialties">
            ${specialties.map((s) => `<span class="chip">${escapeHtml(s)}</span>`).join("")}
          </div>
          <div>
            <div class="quota-row">
              <span>Cota diária</span>
              <span>${agent.used_quota} / ${agent.daily_quota} (${pct}%)</span>
            </div>
            <div class="progress-track">
              <div class="progress-fill ${fillCls}" style="width: ${pct}%"></div>
            </div>
          </div>
        </article>
      `;
    })
    .join("");

  return nearLimit;
}

function renderTasks(tasks) {
  tasksSummary.textContent = `${tasks.length} na fila`;
  if (!tasks.length) {
    tasksContainer.innerHTML = '<div class="empty-state">Nenhuma tarefa na fila</div>';
    return;
  }

  tasksContainer.innerHTML = `
    <table>
      <thead>
        <tr>
          <th>Tarefa</th>
          <th>Peso</th>
          <th>Implementador</th>
          <th>Revisor</th>
          <th>Status</th>
        </tr>
      </thead>
      <tbody>
        ${tasks
          .map((t) => {
            const weightCls = t.weight === "heavy" ? "badge-heavy" : "badge-light";
            const prLink = t.pr_url
              ? ` <a href="${escapeHtml(t.pr_url)}" target="_blank" rel="noreferrer">(PR)</a>`
              : "";
            return `
              <tr>
                <td>${escapeHtml(t.title)}${prLink}</td>
                <td><span class="badge ${weightCls}">${escapeHtml(t.weight)}</span></td>
                <td>${escapeHtml(t.assignee_id || "—")}</td>
                <td>${escapeHtml(t.reviewer_id || "fila")}</td>
                <td>${escapeHtml(t.status)}</td>
              </tr>
            `;
          })
          .join("")}
      </tbody>
    </table>
  `;
}

function renderLogs(logs) {
  logsSummary.textContent = `${logs.length} registro(s)`;
  if (!logs.length) {
    logsContainer.innerHTML = '<div class="empty-state">Nenhuma decisão registrada ainda.</div>';
    return;
  }

  logsContainer.innerHTML = logs
    .map(
      (log) => `
      <div class="log-item">
        <div class="log-main">
          <strong>${escapeHtml(log.task_id)} → ${escapeHtml(log.selected_agent_id)}</strong>
          <span class="log-reason">${escapeHtml(log.reason)}</span>
        </div>
        <div class="log-score">score ${Number(log.score).toFixed(2)}</div>
      </div>
    `
    )
    .join("");
}

function renderDashboard(data) {
  const nearLimit = renderAgents(data.agents || []);
  renderTasks(data.tasks || []);
  renderLogs(data.routing_logs || []);
  if (nearLimit.length) {
    showBanner(`Alerta de cota (>= 90%): ${nearLimit.join(", ")}`);
  } else {
    alertBanner.classList.add("hidden");
  }
}

async function fetchDashboard() {
  showLoading();
  const token = tokenInput.value.trim();
  try {
    if (token) {
      sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
    } else {
      sessionStorage.removeItem(TOKEN_STORAGE_KEY);
    }
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    const res = await fetch("/dashboard/data", { headers });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = await res.json();
    renderDashboard(data);
  } catch (err) {
    agentsGrid.innerHTML = "";
    tasksContainer.innerHTML = "";
    logsContainer.innerHTML = "";
    showBanner(`Não foi possível carregar /dashboard/data (${err.message}). Use "Simular Estados" para pré-visualizar.`);
  }
}

function runDemo() {
  showLoading();
  setTimeout(() => {
    renderDashboard({
      agents: [
        {
          id: "copilot-1",
          name: "GitHub Copilot",
          family: "copilot",
          specialties: ["crud", "docs"],
          max_weight: "light",
          daily_quota: 20,
          used_quota: 4,
          active: true,
        },
        {
          id: "claude-1",
          name: "Claude",
          family: "claude",
          specialties: ["security", "tests"],
          max_weight: "heavy",
          daily_quota: 10,
          used_quota: 9,
          active: true,
        },
        {
          id: "codex-1",
          name: "Codex",
          family: "codex",
          specialties: ["crud", "review"],
          max_weight: "heavy",
          daily_quota: 15,
          used_quota: 15,
          active: true,
        },
      ],
      tasks: [
        {
          id: "task-101",
          title: "Validar assinatura HMAC do webhook",
          kind: "security",
          weight: "heavy",
          status: "in_review",
          assignee_id: "claude-1",
          reviewer_id: "codex-1",
          pr_url: "",
        },
      ],
      routing_logs: [
        {
          id: "log-1",
          task_id: "task-101",
          selected_agent_id: "claude-1",
          reason: "especialidade=security, peso=heavy, menor uso relativo",
          score: 0.94,
        },
      ],
    });
  }, 350);
}

refreshBtn.addEventListener("click", fetchDashboard);
demoBtn.addEventListener("click", runDemo);

if (window.location.protocol === "file:") {
  runDemo();
} else {
  tokenInput.value = sessionStorage.getItem(TOKEN_STORAGE_KEY) || "";
  fetchDashboard();
}
