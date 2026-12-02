/**
 * Mandeta DevFlow MCP — Console UI (Shell, Auth-Gate persistente e Barra de Comando).
 */

const state = {
  auth: null,
  activeView: "board",
  selectedProjectSlug: null,
  agentFilter: "all",
  selectedTaskId: null,
  memoryCategory: "all",
  memoryQuery: "",
  memoriesList: null,
  searchScope: "repo-code",
  searchQuery: "",
  searchHits: null,
  dashboard: null,
  loading: false,
  error: null,
};

const els = {
  authGate: document.getElementById("auth-gate"),
  loginForm: document.getElementById("login-form"),
  loginEmail: document.getElementById("login-email"),
  loginKey: document.getElementById("login-key"),
  loginError: document.getElementById("login-error"),
  loginSubmit: document.getElementById("login-submit"),
  appShell: document.getElementById("app-shell"),
  sidebar: document.getElementById("sidebar"),
  sidebarOpen: document.getElementById("sidebar-open"),
  sidebarClose: document.getElementById("sidebar-close"),
  sidebarRepo: document.getElementById("sidebar-repo"),
  userEmail: document.getElementById("user-email"),
  userAuthMethod: document.getElementById("user-auth-method"),
  logoutBtn: document.getElementById("logout-btn"),
  projectSelect: document.getElementById("project-select"),
  refreshBtn: document.getElementById("refresh-btn"),
  commandForm: document.getElementById("command-form"),
  commandInput: document.getElementById("command-input"),
  commandSubmit: document.getElementById("command-submit"),
  commandChips: document.getElementById("command-chips"),
  commandOutput: document.getElementById("command-output"),
  globalError: document.getElementById("global-error"),
  globalErrorText: document.getElementById("global-error-text"),
  globalRetryBtn: document.getElementById("global-retry-btn"),
  loadingSkeleton: document.getElementById("loading-skeleton"),
  drawerBackdrop: document.getElementById("drawer-backdrop"),
  taskDrawer: document.getElementById("task-drawer"),
  modalBackdrop: document.getElementById("modal-backdrop"),
  appModal: document.getElementById("app-modal"),
  toastStack: document.getElementById("toast-stack"),
};

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function toast(message, kind = "info") {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = message;
  els.toastStack.appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

export async function apiFetch(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (options.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const response = await fetch(path, {
    ...options,
    headers,
    credentials: "same-origin",
  });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok || (payload && payload.success === false)) {
    const err = new Error(payload?.error || `HTTP ${response.status}`);
    err.status = response.status;
    err.payload = payload;
    throw err;
  }
  return payload?.data ?? payload;
}

function showAuthGate(message = null) {
  els.appShell.classList.add("hidden");
  els.authGate.classList.remove("hidden");
  if (message) {
    els.loginError.textContent = message;
    els.loginError.classList.remove("hidden");
  } else {
    els.loginError.classList.add("hidden");
  }
}

function showAppShell() {
  els.authGate.classList.add("hidden");
  els.appShell.classList.remove("hidden");
  els.userEmail.textContent = state.auth?.email || "Operador autorizado";
  const methodLabel =
    state.auth?.method === "cloudflare_access"
      ? "Cloudflare Access"
      : state.auth?.method === "session_cookie"
        ? "Sessão persistente (30d)"
        : state.auth?.method || "Autenticado";
  els.userAuthMethod.textContent = methodLabel;
  els.logoutBtn.classList.toggle("hidden", state.auth?.method === "cloudflare_access");
}

function setActiveView(viewName) {
  state.activeView = viewName;
  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.view === viewName);
  });
  document.querySelectorAll(".view").forEach((section) => {
    section.classList.toggle("active", section.dataset.view === viewName);
  });
  els.sidebar.classList.remove("open");
}

function setLoading(isLoading) {
  state.loading = isLoading;
  els.loadingSkeleton.classList.toggle("hidden", !isLoading || state.dashboard !== null);
  els.refreshBtn.disabled = isLoading;
  els.refreshBtn.textContent = isLoading ? "Carregando..." : "↻ Atualizar";
}

function setGlobalError(err) {
  state.error = err;
  if (!err) {
    els.globalError.classList.add("hidden");
    return;
  }
  const statusTag = err.status ? `[HTTP ${err.status}] ` : "";
  els.globalErrorText.textContent = `${statusTag}${err.message || "Falha ao comunicar com o servidor."}`;
  els.globalError.classList.remove("hidden");
}

function renderProjectSelect() {
  const projects = state.dashboard?.projects || [];
  if (projects.length === 0) {
    els.projectSelect.innerHTML = `<option value="">Sem projetos</option>`;
    return;
  }
  const current = state.selectedProjectSlug || state.dashboard?.project?.project?.slug || projects[0].slug;
  state.selectedProjectSlug = current;
  els.projectSelect.innerHTML = projects
    .map((p) => `<option value="${escapeHtml(p.slug)}"${p.slug === current ? " selected" : ""}>${escapeHtml(p.name)} (${escapeHtml(p.slug)})</option>`)
    .join("");
}

function formatRemaining(expiresAt) {
  if (!expiresAt) return "—";
  const diffSec = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
  if (diffSec === 0) return "expirado";
  const m = Math.floor(diffSec / 60);
  const s = diffSec % 60;
  return `${m}m ${String(s).padStart(2, "0")}s`;
}

function formatDateTime(ts) {
  if (!ts) return "—";
  try {
    return new Date(ts).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });
  } catch {
    return String(ts);
  }
}

function quotaBadgeClass(status) {
  if (status === "available") return "badge-green";
  if (status === "throttled") return "badge-amber";
  if (status === "exhausted") return "badge-red";
  return "";
}

function kindBadgeClass(kind) {
  if (kind === "ui") return "badge-purple";
  if (kind === "test") return "badge-amber";
  return "badge-cyan";
}

function closeDrawer() {
  state.selectedTaskId = null;
  els.drawerBackdrop.classList.add("hidden");
  els.taskDrawer.classList.add("hidden");
}

function openTaskDrawer(taskId) {
  const tasks = state.dashboard?.project?.tasks || [];
  const task = tasks.find((t) => t.id === taskId);
  if (!task) return;
  state.selectedTaskId = taskId;

  const handoffs = (state.dashboard?.handoffs || []).filter((h) => h.taskId === task.id);
  const agents = state.dashboard?.agents || [];
  const canReassign = (task.status === "PENDING" || task.status === "BLOCKED") && !task.claimedBy;

  const agentOptions = agents
    .filter((a) => a.quotaStatus === "available" && a.agentId !== task.assignee)
    .map((a) => `<option value="${escapeHtml(a.agentId)}">${escapeHtml(a.displayName)} (${escapeHtml(a.agentId)})</option>`)
    .join("");

  els.taskDrawer.innerHTML = `
    <div class="row-between">
      <div class="row-gap">
        <span class="badge mono">#${task.seq}</span>
        <span class="badge ${kindBadgeClass(task.kind)}">${escapeHtml(task.kind)}</span>
        <span class="badge">${escapeHtml(task.status)}</span>
      </div>
      <button id="drawer-close-btn" class="icon-btn" type="button" aria-label="Fechar detalhes">✕</button>
    </div>

    <h2 style="margin:12px 0 6px;font-size:18px;">${escapeHtml(task.title)}</h2>
    <div class="row-gap muted small" style="margin-bottom:12px;">
      <span>Responsável: <strong class="mono">${escapeHtml(task.assignee || "não atribuído")}</strong></span>
      ${task.claimedBy ? `<span>· Claim: <strong class="mono">${escapeHtml(task.claimedBy)}</strong> (<span class="lease-pill" data-expires="${task.leaseExpiresAt || ""}">${formatRemaining(task.leaseExpiresAt)}</span>)</span>` : ""}
    </div>

    ${task.description ? `<div class="drawer-section"><h3>Descrição</h3><p style="margin:0;white-space:pre-wrap;">${escapeHtml(task.description)}</p></div>` : ""}

    <div class="drawer-section">
      <h3>Reatribuir Tarefa</h3>
      ${
        canReassign
          ? `
            <div class="row-gap">
              <select id="drawer-reassign-select" style="flex:1;">
                <option value="">Automático (melhor agente disponível)</option>
                ${agentOptions}
              </select>
              <button id="drawer-reassign-btn" class="btn btn-primary btn-sm" type="button">Reatribuir</button>
            </div>
          `
          : `<div class="muted small">Reatribuição disponível apenas para tarefas PENDING ou BLOCKED sem lease ativo.</div>`
      }
    </div>

    ${
      task.acceptance?.length
        ? `<div class="drawer-section"><h3>Critérios de Aceitação</h3><ul class="drawer-list">${task.acceptance.map((c) => `<li>${escapeHtml(c)}</li>`).join("")}</ul></div>`
        : ""
    }

    ${
      task.files?.length
        ? `<div class="drawer-section"><h3>Arquivos</h3><div class="row-gap">${task.files.map((f) => `<span class="badge mono">${escapeHtml(f)}</span>`).join("")}</div></div>`
        : ""
    }

    ${
      task.branchName || task.prUrl || task.verify
        ? `<div class="drawer-section"><h3>Execução & GitHub</h3>
            <div class="stack-sm small">
              ${task.verify ? `<div><span class="muted">Verify:</span> <code class="mono">${escapeHtml(task.verify)}</code></div>` : ""}
              ${task.branchName ? `<div><span class="muted">Branch:</span> <code class="mono">${escapeHtml(task.branchName)}</code></div>` : ""}
              ${task.prUrl ? `<div><span class="muted">PR:</span> <a href="${escapeHtml(task.prUrl)}" target="_blank" rel="noopener noreferrer" style="color:var(--accent);">${escapeHtml(task.prUrl)}</a></div>` : ""}
            </div>
          </div>`
        : ""
    }

    ${task.report ? `<div class="drawer-section"><h3>Relatório</h3><p class="small" style="margin:0;white-space:pre-wrap;">${escapeHtml(task.report)}</p></div>` : ""}

    <div class="drawer-section">
      <h3>Histórico de Handoffs (${handoffs.length})</h3>
      ${
        handoffs.length
          ? `<div class="stack-sm">${handoffs
              .map(
                (h) => `
                  <div class="handoff-item">
                    <div class="row-between">
                      <span class="mono"><strong>${escapeHtml(h.fromAgent)}</strong> → <strong>${escapeHtml(h.toAgent)}</strong></span>
                      <span class="muted">${formatDateTime(h.createdAt)}</span>
                    </div>
                    <div>${escapeHtml(h.summary)}</div>
                    ${h.nextSteps ? `<div class="muted">Próximo: ${escapeHtml(h.nextSteps)}</div>` : ""}
                  </div>
                `,
              )
              .join("")}</div>`
          : `<div class="muted small">Nenhum handoff registrado para esta tarefa.</div>`
      }
    </div>
  `;

  els.drawerBackdrop.classList.remove("hidden");
  els.taskDrawer.classList.remove("hidden");

  document.getElementById("drawer-close-btn").addEventListener("click", closeDrawer);
  const reassignBtn = document.getElementById("drawer-reassign-btn");
  if (reassignBtn) {
    reassignBtn.addEventListener("click", async () => {
      const toAgent = document.getElementById("drawer-reassign-select").value;
      reassignBtn.disabled = true;
      reassignBtn.textContent = "Movendo...";
      try {
        const move = await apiFetch(`/api/tasks/${task.id}/rebalance`, {
          method: "POST",
          body: JSON.stringify(toAgent ? { to_agent: toAgent } : {}),
        });
        toast(`Tarefa #${move.seq} movida para ${move.to}.`, "success");
        await refreshDashboard();
        openTaskDrawer(task.id);
      } catch (err) {
        toast(err.message || "Falha ao reatribuir tarefa", "error");
        reassignBtn.disabled = false;
        reassignBtn.textContent = "Reatribuir";
      }
    });
  }
}

function renderBoardView(boardEl) {
  const project = state.dashboard.project;
  if (!project) {
    boardEl.innerHTML = `
      <div class="empty-state">
        <strong>Nenhum projeto cadastrado ainda</strong>
        <span>Crie um projeto via ferramenta MCP <code>create_project</code> para acompanhar tarefas e handoffs aqui.</span>
      </div>
    `;
    return;
  }

  const allTasks = project.tasks || [];
  const agents = state.dashboard.agents || [];
  const agentNames = [...new Set([...agents.map((a) => a.agentId), ...allTasks.map((t) => t.assignee).filter(Boolean)])];
  const filteredTasks = state.agentFilter === "all" ? allTasks : allTasks.filter((t) => t.assignee === state.agentFilter);

  const columns = [
    { key: "PENDING", label: "PENDING", badge: "" },
    { key: "IN_PROGRESS", label: "IN PROGRESS", badge: "badge-cyan" },
    { key: "REVIEW", label: "REVIEW", badge: "badge-purple" },
    { key: "COMPLETE", label: "COMPLETE", badge: "badge-green" },
    { key: "BLOCKED", label: "BLOCKED", badge: "badge-red" },
  ];

  boardEl.innerHTML = `
    <div class="section-header">
      <div>
        <h2>${escapeHtml(project.project.name)}</h2>
        <div class="muted small">${escapeHtml(project.project.summary || "Quadro operacional de fluxo e handoffs")}</div>
      </div>
      <div class="row-gap">
        <label class="row-gap small">
          <span class="muted">Agente:</span>
          <select id="board-agent-filter">
            <option value="all"${state.agentFilter === "all" ? " selected" : ""}>Todos (${allTasks.length})</option>
            ${agentNames.map((a) => `<option value="${escapeHtml(a)}"${state.agentFilter === a ? " selected" : ""}>${escapeHtml(a)}</option>`).join("")}
          </select>
        </label>
      </div>
    </div>

    <div class="kanban-grid">
      ${columns
        .map((col) => {
          const colTasks = filteredTasks.filter((t) => t.status === col.key);
          return `
            <div class="kanban-col">
              <div class="kanban-col-head">
                <span>${col.label}</span>
                <span class="badge ${col.badge}">${colTasks.length}</span>
              </div>
              <div class="kanban-col-body">
                ${
                  colTasks.length
                    ? colTasks
                        .map(
                          (t) => `
                            <button type="button" class="task-card" data-task-id="${t.id}">
                              <div class="task-meta">
                                <span class="badge mono">#${t.seq}</span>
                                <span class="badge ${kindBadgeClass(t.kind)}">${escapeHtml(t.kind)}</span>
                              </div>
                              <div class="task-title">${escapeHtml(t.title)}</div>
                              <div class="task-meta small">
                                <span class="mono muted">${escapeHtml(t.assignee || "—")}</span>
                                ${t.status === "IN_PROGRESS" && t.leaseExpiresAt ? `<span class="lease-pill" data-expires="${t.leaseExpiresAt}">⏱ ${formatRemaining(t.leaseExpiresAt)}</span>` : ""}
                                ${t.prUrl ? `<span class="badge badge-green">PR</span>` : ""}
                              </div>
                            </button>
                          `,
                        )
                        .join("")
                    : `<div class="muted small" style="padding:12px 4px;text-align:center;">Vazio</div>`
                }
              </div>
            </div>
          `;
        })
        .join("")}
    </div>
  `;

  document.getElementById("board-agent-filter").addEventListener("change", (e) => {
    state.agentFilter = e.target.value;
    renderBoardView(boardEl);
  });

  boardEl.querySelectorAll(".task-card").forEach((card) => {
    card.addEventListener("click", () => openTaskDrawer(Number(card.dataset.taskId)));
  });
}

function renderAgentsView(agentsEl) {
  const agents = state.dashboard.agents || [];
  const locks = state.dashboard.locks || [];

  agentsEl.innerHTML = `
    <div class="section-header">
      <div>
        <h2>Agentes, Cotas & Locks</h2>
        <div class="muted small">Gerencie a disponibilidade de cada IA e redistribua tarefas pendentes/bloqueadas.</div>
      </div>
      <button id="rebalance-all-btn" class="btn btn-primary btn-sm" type="button">⇄ Redistribuir tarefas pendentes</button>
    </div>

    <div class="agents-grid">
      ${
        agents.length
          ? agents
              .map(
                (a) => `
                  <article class="agent-card">
                    <div class="row-between">
                      <div>
                        <strong>${escapeHtml(a.displayName)}</strong>
                        <div class="mono muted small">${escapeHtml(a.agentId)} · prio ${a.priorityOrder}</div>
                      </div>
                      <span class="badge ${quotaBadgeClass(a.quotaStatus)}">${escapeHtml(a.quotaStatus)}</span>
                    </div>
                    <div class="row-gap">
                      ${(a.capabilities || []).map((c) => `<span class="badge">${escapeHtml(c)}</span>`).join("")}
                    </div>
                    <div class="row-between small muted">
                      <span>Tarefas abertas: <strong style="color:var(--text);">${a.openTasks ?? 0}</strong></span>
                      <span class="mono">${a.maxContextTokens ? `${Math.round(a.maxContextTokens / 1000)}k ctx` : "—"}</span>
                    </div>
                    <div class="quota-group">
                      ${["available", "throttled", "exhausted"]
                        .map(
                          (q) => `
                            <button type="button" class="quota-btn ${a.quotaStatus === q ? `active-${q}` : ""}" data-agent="${escapeHtml(a.agentId)}" data-quota="${q}">
                              ${q}
                            </button>
                          `,
                        )
                        .join("")}
                    </div>
                  </article>
                `,
              )
              .join("")
          : `<div class="empty-state">Nenhum perfil de agente encontrado.</div>`
      }
    </div>

    <div class="section-header">
      <div>
        <h2>Locks de Arquivos Ativos</h2>
        <div class="muted small">Bloqueios atômicos no Durable Object para evitar conflito entre subagentes paralelos.</div>
      </div>
      <span class="badge">${locks.length} ativos</span>
    </div>

    ${
      locks.length
        ? `
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>Caminho</th>
                  <th>Agente</th>
                  <th>Tarefa ID</th>
                  <th>Expira em</th>
                </tr>
              </thead>
              <tbody>
                ${locks
                  .map(
                    (l) => `
                      <tr>
                        <td class="mono">${escapeHtml(l.path)}</td>
                        <td><span class="badge badge-cyan">${escapeHtml(l.holderAgent)}</span></td>
                        <td class="mono">${l.taskId ?? "—"}</td>
                        <td class="mono lease-pill" data-expires="${l.expiresAt}">${formatRemaining(l.expiresAt)}</td>
                      </tr>
                    `,
                  )
                  .join("")}
              </tbody>
            </table>
          </div>
        `
        : `<div class="empty-state">Nenhum lock de arquivo ativo no momento.</div>`
    }
  `;

  agentsEl.querySelectorAll(".quota-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const agentId = btn.dataset.agent;
      const quotaStatus = btn.dataset.quota;
      btn.disabled = true;
      try {
        await apiFetch(`/api/agents/${encodeURIComponent(agentId)}/quota`, {
          method: "POST",
          body: JSON.stringify({ quota_status: quotaStatus }),
        });
        toast(`Cota de '${agentId}' alterada para '${quotaStatus}'.`, "success");
        await refreshDashboard();
      } catch (err) {
        toast(err.message || "Erro ao atualizar cota", "error");
        btn.disabled = false;
      }
    });
  });

  document.getElementById("rebalance-all-btn").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = "Redistribuindo...";
    try {
      const data = await apiFetch("/api/command", {
        method: "POST",
        body: JSON.stringify({
          text: "rebalance",
          confirm: true,
          ...(state.selectedProjectSlug ? { project_slug: state.selectedProjectSlug } : {}),
        }),
      });
      const movedCount = data.result?.moved?.length ?? 0;
      toast(`Redistribuição concluída: ${movedCount} tarefa(s) movida(s).`, "success");
      await refreshDashboard();
    } catch (err) {
      toast(err.message || "Falha ao redistribuir tarefas", "error");
    } finally {
      btn.disabled = false;
      btn.textContent = "⇄ Redistribuir tarefas pendentes";
    }
  });
}

function categoryBadgeClass(cat) {
  if (cat === "adr") return "badge-cyan";
  if (cat === "pitfall") return "badge-red";
  if (cat === "convention") return "badge-purple";
  return "badge-amber";
}

function closeModal() {
  els.modalBackdrop.classList.add("hidden");
  els.appModal.innerHTML = "";
}

function openCreateMemoryModal() {
  const projects = state.dashboard?.projects || [];
  if (projects.length === 0) {
    toast("Crie um projeto antes de registrar memórias/ADRs.", "error");
    return;
  }
  const defaultSlug = state.selectedProjectSlug || projects[0].slug;

  els.appModal.innerHTML = `
    <div class="row-between" style="margin-bottom:14px;">
      <h2 style="margin:0;font-size:17px;">Nova Memória / ADR</h2>
      <button id="modal-close-btn" class="icon-btn" type="button" aria-label="Fechar modal">✕</button>
    </div>
    <form id="create-memory-form" class="stack-md">
      <label class="field">
        <span>Projeto</span>
        <select name="project_slug" required>
          ${projects.map((p) => `<option value="${escapeHtml(p.slug)}"${p.slug === defaultSlug ? " selected" : ""}>${escapeHtml(p.name)} (${escapeHtml(p.slug)})</option>`).join("")}
        </select>
      </label>
      <label class="field">
        <span>Categoria</span>
        <select name="category" required>
          <option value="adr">adr (Decisão Arquitetural)</option>
          <option value="pitfall">pitfall (Armadilha / Risco)</option>
          <option value="convention">convention (Convenção)</option>
          <option value="handoff">handoff (Nota de Handoff)</option>
        </select>
      </label>
      <label class="field">
        <span>Título</span>
        <input name="title" type="text" required maxlength="300" placeholder="Ex: Usar Vectorize com scope separado" />
      </label>
      <label class="field">
        <span>Conteúdo</span>
        <textarea name="content" rows="5" required placeholder="Contexto, decisão tomada e consequências..."></textarea>
      </label>
      <label class="field">
        <span>Tags (separadas por vírgula)</span>
        <input name="tags" type="text" placeholder="cloudflare, vectorize, auth" />
      </label>
      <div class="row-between" style="margin-top:6px;">
        <button id="modal-cancel-btn" class="btn btn-ghost" type="button">Cancelar</button>
        <button id="modal-save-btn" class="btn btn-primary" type="submit">Salvar e Vetorizar</button>
      </div>
    </form>
  `;
  els.modalBackdrop.classList.remove("hidden");

  document.getElementById("modal-close-btn").addEventListener("click", closeModal);
  document.getElementById("modal-cancel-btn").addEventListener("click", closeModal);

  document.getElementById("create-memory-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const btn = document.getElementById("modal-save-btn");
    btn.disabled = true;
    btn.textContent = "Salvando...";
    const fd = new FormData(form);
    const tags = String(fd.get("tags") || "")
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    try {
      await apiFetch("/api/memories", {
        method: "POST",
        body: JSON.stringify({
          project_slug: fd.get("project_slug"),
          category: fd.get("category"),
          title: fd.get("title"),
          content: fd.get("content"),
          tags,
        }),
      });
      closeModal();
      toast("Memória salva e vetorizada no Vectorize.", "success");
      state.memoriesList = null;
      await refreshDashboard();
    } catch (err) {
      toast(err.message || "Falha ao salvar memória", "error");
      btn.disabled = false;
      btn.textContent = "Salvar e Vetorizar";
    }
  });
}

async function fetchMemoriesFiltered() {
  const params = new URLSearchParams();
  if (state.memoryQuery.trim()) params.set("q", state.memoryQuery.trim());
  if (state.memoryCategory !== "all") params.set("category", state.memoryCategory);
  if (state.selectedProjectSlug) params.set("project", state.selectedProjectSlug);
  params.set("limit", "30");
  try {
    state.memoriesList = await apiFetch(`/api/memories?${params.toString()}`);
    renderMemoriesView(document.getElementById("view-memories"));
  } catch (err) {
    toast(err.message || "Erro ao buscar memórias", "error");
  }
}

function renderMemoriesView(memoriesEl) {
  const items = state.memoriesList ?? state.dashboard.memories ?? [];
  const categories = ["all", "adr", "pitfall", "convention", "handoff"];

  memoriesEl.innerHTML = `
    <div class="section-header">
      <div>
        <h2>Memória Compartilhada & ADRs</h2>
        <div class="muted small">Decisões arquiteturais, convenções e armadilhas vetorizadas para todos os subagentes.</div>
      </div>
      <button id="new-memory-btn" class="btn btn-primary btn-sm" type="button">+ Nova Memória / ADR</button>
    </div>

    <div class="toolbar">
      <form id="memory-search-form" class="search-row">
        <input id="memory-search-input" type="text" value="${escapeHtml(state.memoryQuery)}" placeholder="Busca semântica na memória (ex: autenticação, locks, chunking)..." />
        <button class="btn btn-sm" type="submit">Buscar</button>
      </form>
      <div class="row-gap">
        ${categories
          .map(
            (c) => `
              <button type="button" class="chip mem-cat-chip ${state.memoryCategory === c ? "badge-cyan" : ""}" data-cat="${c}">
                ${c === "all" ? "Todos" : c}
              </button>
            `,
          )
          .join("")}
      </div>
    </div>

    ${
      items.length
        ? `<div class="memory-list">${items
            .map(
              (m) => `
                <details class="memory-card" open>
                  <summary class="row-between">
                    <div class="row-gap">
                      <span class="badge ${categoryBadgeClass(m.category)}">${escapeHtml(m.category)}</span>
                      <strong>${escapeHtml(m.title)}</strong>
                    </div>
                    <div class="row-gap small muted">
                      ${typeof m.score === "number" ? `<span class="badge badge-green">score ${m.score.toFixed(3)}</span>` : ""}
                      <span class="mono">${escapeHtml(m.authorAgent)}</span>
                      <span>${formatDateTime(m.createdAt)}</span>
                    </div>
                  </summary>
                  ${m.tags?.length ? `<div class="row-gap" style="margin-top:6px;">${m.tags.map((t) => `<span class="badge">#${escapeHtml(t)}</span>`).join("")}</div>` : ""}
                  <div class="memory-body">${escapeHtml(m.content)}</div>
                </details>
              `,
            )
            .join("")}</div>`
        : `<div class="empty-state">
            <strong>Nenhuma memória encontrada</strong>
            <span>Registre ADRs ou armadilhas para compartilhar contexto entre subagentes.</span>
            <button id="empty-new-memory-btn" class="btn btn-primary btn-sm" type="button">+ Criar primeira memória</button>
          </div>`
    }
  `;

  document.getElementById("new-memory-btn").addEventListener("click", openCreateMemoryModal);
  const emptyBtn = document.getElementById("empty-new-memory-btn");
  if (emptyBtn) emptyBtn.addEventListener("click", openCreateMemoryModal);

  document.getElementById("memory-search-form").addEventListener("submit", (e) => {
    e.preventDefault();
    state.memoryQuery = document.getElementById("memory-search-input").value;
    fetchMemoriesFiltered();
  });

  memoriesEl.querySelectorAll(".mem-cat-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      state.memoryCategory = chip.dataset.cat;
      fetchMemoriesFiltered();
    });
  });
}

function renderIndexView(indexEl) {
  const idx = state.dashboard.index || { filesIndexed: 0, chunksTotal: 0, lastIndexedAt: null, lastSyncRun: null };
  const repo = state.dashboard.repo || {};
  const run = idx.lastSyncRun;
  const hits = state.searchHits;

  indexEl.innerHTML = `
    <div class="section-header">
      <div>
        <h2>Repositório & Índice Vectorize</h2>
        <div class="muted small">Saúde da sincronização com o GitHub e Playground de busca semântica.</div>
      </div>
      <div class="row-gap">
        <button id="reindex-inc-btn" class="btn btn-sm" type="button">↻ Reindexar incremental</button>
        <button id="reindex-full-btn" class="btn btn-primary btn-sm" type="button">⟲ Reindexar completo</button>
      </div>
    </div>

    <div class="stats-grid">
      <div class="stat-box">
        <div class="muted small">Repositório GitHub</div>
        <div class="mono" style="margin-top:6px;font-weight:600;">${repo.owner && repo.name ? escapeHtml(`${repo.owner}/${repo.name}`) : "Não configurado"}</div>
        <div class="muted small mono">branch: ${escapeHtml(repo.defaultBranch || "main")}</div>
      </div>
      <div class="stat-box">
        <div class="muted small">Arquivos Indexados</div>
        <div class="stat-value">${idx.filesIndexed ?? 0}</div>
        <div class="muted small">Último: ${formatDateTime(idx.lastIndexedAt)}</div>
      </div>
      <div class="stat-box">
        <div class="muted small">Chunks Vectorize</div>
        <div class="stat-value">${idx.chunksTotal ?? 0}</div>
        <div class="muted small mono">@cf/baai/bge-m3 (1024d)</div>
      </div>
      <div class="stat-box">
        <div class="muted small">Último Sync Run</div>
        <div style="margin-top:6px;">
          ${run ? `<span class="badge ${run.status === "done" ? "badge-green" : run.status === "error" ? "badge-red" : "badge-amber"}">${escapeHtml(run.status)}</span> <span class="mono small">${escapeHtml(run.trigger)}</span>` : `<span class="muted small">Nenhum sync</span>`}
        </div>
        ${run ? `<div class="muted small mono" style="margin-top:4px;">${run.filesProcessed}/${run.filesTotal} arq · ${escapeHtml((run.commitSha || "manual").slice(0, 7))}</div>` : ""}
      </div>
    </div>

    ${run?.errorMessage ? `<div class="alert alert-error" style="margin-bottom:16px;">Erro no último sync: ${escapeHtml(run.errorMessage)}</div>` : ""}

    <div class="card stack-md">
      <div class="row-between">
        <div>
          <strong>Playground Semântico</strong>
          <div class="muted small">Valide exatamente quais trechos o Vectorize retorna para as IAs.</div>
        </div>
      </div>
      <form id="playground-form" class="row-gap">
        <input id="playground-query" type="text" style="flex:1;min-width:220px;" value="${escapeHtml(state.searchQuery)}" placeholder="Ex: onde valida a assinatura HMAC do webhook?" required />
        <select id="playground-scope" aria-label="Escopo da busca">
          <option value="repo-code"${state.searchScope === "repo-code" ? " selected" : ""}>repo-code (Código & Docs)</option>
          <option value="agent-memory"${state.searchScope === "agent-memory" ? " selected" : ""}>agent-memory (Memória & ADRs)</option>
        </select>
        <button id="playground-submit" class="btn btn-primary btn-sm" type="submit">Pesquisar</button>
      </form>

      ${
        hits === null
          ? `<div class="muted small">Digite uma consulta acima para testar a recuperação semântica.</div>`
          : hits.length === 0
            ? `<div class="empty-state">Nenhum resultado encontrado para essa consulta neste escopo.</div>`
            : `<div class="hit-list">${hits
                .map((h) =>
                  h.scope === "repo-code"
                    ? `
                      <div class="hit-card">
                        <div class="row-between">
                          <span class="mono"><strong>${escapeHtml(h.path)}</strong>:${h.startLine}-${h.endLine}</span>
                          <span class="badge badge-cyan">score ${Number(h.score).toFixed(3)}</span>
                        </div>
                        <div class="muted small mono">blob: ${escapeHtml((h.blobSha || "").slice(0, 12))}</div>
                        <pre>${escapeHtml(h.snippet)}</pre>
                      </div>
                    `
                    : `
                      <div class="hit-card">
                        <div class="row-between">
                          <div class="row-gap">
                            <span class="badge ${categoryBadgeClass(h.category)}">${escapeHtml(h.category)}</span>
                            <strong>${escapeHtml(h.title)}</strong>
                          </div>
                          <span class="badge badge-cyan">score ${Number(h.score).toFixed(3)}</span>
                        </div>
                        <pre>${escapeHtml(h.snippet)}</pre>
                      </div>
                    `,
                )
                .join("")}</div>`
      }
    </div>
  `;

  const triggerReindex = async (mode, btn) => {
    btn.disabled = true;
    try {
      const res = await apiFetch("/api/index/reindex", {
        method: "POST",
        body: JSON.stringify({ mode }),
      });
      toast(`Reindexação (${mode}) enfileirada: ${res.filesQueued ?? res.queued ?? "ok"} arquivo(s).`, "success");
      await refreshDashboard();
    } catch (err) {
      toast(err.message || "Falha ao disparar reindexação", "error");
    } finally {
      btn.disabled = false;
    }
  };

  document.getElementById("reindex-inc-btn").addEventListener("click", (e) => triggerReindex("incremental", e.currentTarget));
  document.getElementById("reindex-full-btn").addEventListener("click", (e) => triggerReindex("full", e.currentTarget));

  document.getElementById("playground-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = document.getElementById("playground-submit");
    state.searchQuery = document.getElementById("playground-query").value.trim();
    state.searchScope = document.getElementById("playground-scope").value;
    if (!state.searchQuery) return;
    btn.disabled = true;
    btn.textContent = "Buscando...";
    try {
      state.searchHits = await apiFetch("/api/index/search", {
        method: "POST",
        body: JSON.stringify({ query: state.searchQuery, scope: state.searchScope, top_k: 8 }),
      });
      renderIndexView(indexEl);
    } catch (err) {
      toast(err.message || "Erro na busca semântica", "error");
      btn.disabled = false;
      btn.textContent = "Pesquisar";
    }
  });
}

function renderViews() {
  const repo = state.dashboard?.repo;
  els.sidebarRepo.textContent = repo?.owner && repo?.name ? `${repo.owner}/${repo.name}` : "Não configurado";
  renderProjectSelect();

  const boardEl = document.getElementById("view-board");
  const agentsEl = document.getElementById("view-agents");
  const memoriesEl = document.getElementById("view-memories");
  const indexEl = document.getElementById("view-index");

  if (!state.dashboard) return;

  renderBoardView(boardEl);
  renderAgentsView(agentsEl);
  renderMemoriesView(memoriesEl);
  renderIndexView(indexEl);
}

export async function refreshDashboard() {
  setLoading(true);
  setGlobalError(null);
  try {
    const query = state.selectedProjectSlug ? `?project=${encodeURIComponent(state.selectedProjectSlug)}` : "";
    state.dashboard = await apiFetch(`/api/dashboard${query}`);
    renderViews();
  } catch (err) {
    if (err.status === 401 || err.status === 403) {
      showAuthGate(err.message);
      return;
    }
    setGlobalError(err);
  } finally {
    setLoading(false);
  }
}

function renderCommandResult(data, originalText) {
  els.commandOutput.classList.remove("hidden");
  if (data.status === "needs_confirmation") {
    els.commandOutput.innerHTML = `
      <div class="row-between">
        <div>
          <strong>Confirmação necessária</strong>
          <div class="muted small">${escapeHtml(data.message)}</div>
        </div>
        <div class="row-gap">
          <button id="cmd-confirm-btn" class="btn btn-primary btn-sm" type="button">Confirmar execução</button>
          <button id="cmd-dismiss-btn" class="btn btn-ghost btn-xs" type="button">Fechar</button>
        </div>
      </div>
      <pre>${escapeHtml(JSON.stringify(data.preview, null, 2))}</pre>
    `;
    document.getElementById("cmd-confirm-btn").addEventListener("click", () => runCommand(originalText, true));
    document.getElementById("cmd-dismiss-btn").addEventListener("click", () => els.commandOutput.classList.add("hidden"));
    return;
  }

  if (data.status === "unknown") {
    const examples = (data.examples || []).map((ex) => `<button type="button" class="chip cmd-example" data-cmd="${escapeHtml(ex)}">${escapeHtml(ex)}</button>`).join("");
    els.commandOutput.innerHTML = `
      <div class="row-between">
        <strong>${escapeHtml(data.message || "Comando não reconhecido")}</strong>
        <button id="cmd-dismiss-btn" class="btn btn-ghost btn-xs" type="button">Fechar</button>
      </div>
      <div class="command-chips" style="margin-top:8px">${examples}</div>
    `;
    els.commandOutput.querySelectorAll(".cmd-example").forEach((b) => {
      b.addEventListener("click", () => {
        els.commandInput.value = b.dataset.cmd || "";
        runCommand(els.commandInput.value, false);
      });
    });
    document.getElementById("cmd-dismiss-btn").addEventListener("click", () => els.commandOutput.classList.add("hidden"));
    return;
  }

  els.commandOutput.innerHTML = `
    <div class="row-between">
      <div>
        <span class="badge badge-cyan">${escapeHtml(data.intent?.action || "done")}</span>
        <span class="small muted" style="margin-left:6px">via ${escapeHtml(data.source || "rules")}</span>
      </div>
      <button id="cmd-dismiss-btn" class="btn btn-ghost btn-xs" type="button">Fechar</button>
    </div>
    <pre>${escapeHtml(JSON.stringify(data.result, null, 2))}</pre>
  `;
  document.getElementById("cmd-dismiss-btn").addEventListener("click", () => els.commandOutput.classList.add("hidden"));
}

async function runCommand(text, confirm = false) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return;
  els.commandSubmit.disabled = true;
  els.commandSubmit.textContent = "Executando...";
  try {
    const data = await apiFetch("/api/command", {
      method: "POST",
      body: JSON.stringify({
        text: trimmed,
        ...(state.selectedProjectSlug ? { project_slug: state.selectedProjectSlug } : {}),
        ...(confirm ? { confirm: true } : {}),
      }),
    });
    renderCommandResult(data, trimmed);
    if (data.status === "done") {
      toast(`Comando '${data.intent?.action || "ok"}' executado.`, "success");
      await refreshDashboard();
    }
  } catch (err) {
    toast(err.message || "Erro ao executar comando", "error");
  } finally {
    els.commandSubmit.disabled = false;
    els.commandSubmit.textContent = "Executar";
  }
}

const AUTH_ERROR_MESSAGES = {
  forbidden: "Esta conta do GitHub não está autorizada neste console.",
  denied: "Login cancelado no GitHub.",
  state: "A tentativa de login expirou ou é inválida. Tente novamente.",
  github_unavailable: "Não foi possível falar com o GitHub agora. Tente novamente em instantes.",
  not_configured: "Login com GitHub mal configurado no servidor (client secret ou callback). Avise o administrador.",
};

/** Reads ?auth_error=<code> set by the GitHub callback, then removes it from the URL. */
function takeAuthError() {
  const url = new URL(window.location.href);
  const code = url.searchParams.get("auth_error");
  if (code === null) return null;
  url.searchParams.delete("auth_error");
  window.history.replaceState(null, "", url.pathname + url.search + url.hash);
  return Object.hasOwn(AUTH_ERROR_MESSAGES, code) ? AUTH_ERROR_MESSAGES[code] : "Falha no login.";
}

async function bootstrapAuth() {
  const authError = takeAuthError();
  if (authError !== null) {
    showAuthGate(authError);
    return;
  }
  try {
    state.auth = await apiFetch("/api/auth/me");
    showAppShell();
    await refreshDashboard();
  } catch (err) {
    if (err.status === 401 || err.status === 403) {
      showAuthGate(err.status === 403 ? "Este e-mail não está autorizado neste painel." : null);
      return;
    }
    showAuthGate(err.message || "Erro ao verificar sessão.");
  }
}

function wireEvents() {
  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.addEventListener("click", () => setActiveView(btn.dataset.view));
  });

  els.sidebarOpen.addEventListener("click", () => els.sidebar.classList.add("open"));
  els.sidebarClose.addEventListener("click", () => els.sidebar.classList.remove("open"));
  els.refreshBtn.addEventListener("click", () => refreshDashboard());
  els.globalRetryBtn.addEventListener("click", () => refreshDashboard());

  els.projectSelect.addEventListener("change", (e) => {
    state.selectedProjectSlug = e.target.value || null;
    refreshDashboard();
  });

  els.loginForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    els.loginSubmit.disabled = true;
    els.loginSubmit.textContent = "Autenticando...";
    els.loginError.classList.add("hidden");
    try {
      state.auth = await apiFetch("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ email: els.loginEmail.value.trim(), key: els.loginKey.value }),
      });
      els.loginKey.value = "";
      showAppShell();
      await refreshDashboard();
    } catch (err) {
      els.loginError.textContent = err.status === 403 ? "E-mail ou chave inválidos para este console." : err.message;
      els.loginError.classList.remove("hidden");
    } finally {
      els.loginSubmit.disabled = false;
      els.loginSubmit.textContent = "Entrar no console";
    }
  });

  els.logoutBtn.addEventListener("click", async () => {
    try {
      await apiFetch("/api/auth/logout", { method: "POST", body: JSON.stringify({}) });
      state.auth = null;
      state.dashboard = null;
      showAuthGate();
    } catch (err) {
      toast(err.message, "error");
    }
  });

  els.commandForm.addEventListener("submit", (e) => {
    e.preventDefault();
    runCommand(els.commandInput.value, false);
  });

  els.commandChips.querySelectorAll(".chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      els.commandInput.value = chip.dataset.cmd || "";
      runCommand(els.commandInput.value, false);
    });
  });

  els.drawerBackdrop.addEventListener("click", closeDrawer);
  els.modalBackdrop.addEventListener("click", (e) => {
    if (e.target === els.modalBackdrop) closeModal();
  });

  window.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      els.commandInput.focus();
      els.commandInput.select();
    }
    if (e.key === "Escape") {
      closeDrawer();
      els.modalBackdrop.classList.add("hidden");
    }
  });

  setInterval(() => {
    document.querySelectorAll(".lease-pill[data-expires]").forEach((el) => {
      const exp = Number(el.dataset.expires);
      if (exp) el.textContent = el.textContent.startsWith("⏱") ? `⏱ ${formatRemaining(exp)}` : formatRemaining(exp);
    });
  }, 1000);
}

wireEvents();
bootstrapAuth();
