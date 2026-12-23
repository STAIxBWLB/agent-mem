// amem console panels (acon api 1). Runs under the shell's strict CSP and renders data as text through host.ui only.
export default (host) => {
  const { ui } = host;
  const { h } = ui;
  const root = h("div", { class: "amem" });
  host.mount.append(root);
  let panel = "review", params = {}, project = null;
  const go = (p, extra = {}) => host.navigate(host.tool, p, { ...(project ? { project } : {}), ...extra });
  const btn = (text, onclick, cls = "btn") => ui.button(text, onclick, { ...(cls.includes("primary") ? { tone: "primary" } : cls.includes("danger") ? { tone: "danger" } : {}) });
  const day = (iso) => (typeof iso === "string" ? iso.slice(0, 16).replace("T", " ") : "");
  const line = (text, max = 120) => { const flat = String(text ?? "").replace(/\s+/g, " ").trim(); return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat; };
  const act = (input) => host.action({ ...input, ...(project ? { project } : {}) });

  // #525: how the picker marks a project whose memory panels cannot open, by the class the provider proved.
  const GAP_LABEL = {
    "local-key": "local-key, outside inventory",
    "capture-only": "capture only, outside inventory",
    "no-memory": "no memory yet, outside inventory",
    "curated-unadmitted": "curated, not admitted",
    "unverified": "state unverified",
  };

  // #525: a project whose memory panels cannot open carries the class the provider proved, in every list shape.
  const gapLabel = (key, gaps) => (gaps?.[key] ? `${key} (${GAP_LABEL[gaps[key]] ?? gaps[key]})` : key);

  const picker = (s) => {
    const list = s.projects ?? [];
    if (s.error && !s.project && list.length === 1) return btn(`Choose project ${gapLabel(list[0], s.gaps)}`, () => go(panel, { project: list[0] }));
    if (list.length < 2) return list.length ? h("p", { class: "amem-sub", text: `Project ${gapLabel(list[0], s.gaps)}` }) : null;
    const select = h("select", { name: "project", class: "amem-input", "aria-label": "Project", onchange: () => { project = select.value; go(panel); } },
      [...(!s.project ? [h("option", { value: "", text: "Choose an active project", disabled: true, selected: true })] : []), ...list.map((key) => { const o = h("option", { value: key, text: gapLabel(key, s.gaps) }); if (key === s.project) o.selected = true; return o; })]);
    return h("label", { class: "amem-bar" }, h("span", { text: "Project" }), select);
  };

  const reviewDetail = (r) => {
    const reason = h("input", { type: "text", name: "reason", class: "amem-input", placeholder: "Reason (optional)", "aria-label": "Reject reason (optional)" });
    const actions = [
      r.acceptable ? btn("Accept", () => act({ action: "accept", id: r.id }), "btn primary") : null,
      h("form", { class: "amem-inline", onsubmit: (e) => { e.preventDefault(); act({ action: "reject", id: r.id, ...(reason.value.trim() ? { reason: reason.value.trim() } : {}) }); } },
        reason, h("button", { type: "submit", class: "btn", text: "Reject" })),
    ].filter(Boolean);
    const sections = [];
    if (r.diff) sections.push({ title: "Now and proposed", open: true, body: h("div", { class: "amem-diff" },
      h("strong", { text: "Now" }), h("pre", { class: "amem-pre", text: r.diff.now ?? "(the current note is not visible)" }),
      h("strong", { text: "Proposed" }), h("pre", { class: "amem-pre", text: r.diff.proposed }),
      h("p", { class: "amem-sub", text: `Reason: ${r.diff.reason}` })) });
    const evidence = [...(r.evidence ?? []).map((ref) => ({ title: ref, sub: "evidence reference" })),
      ...(r.targets ?? []).map((t) => ({ title: t.text ? line(t.title ?? t.text) : `mem:${t.id} (not visible)`, sub: t.at ? `mem:${t.id.slice(0, 8)} · ${t.kind} · ${day(t.at)}` : "" }))];
    sections.push({ title: `Evidence (${evidence.length})`, open: evidence.length > 0, body: h("div", {},
      ui.rows(evidence, (e) => ui.row(e)) ?? ui.empty("No evidence attached", "This kind of candidate carries no references."),
      ...(r.targets ?? []).filter((t) => typeof t.text === "string").map((t) => h("blockquote", {}, h("pre", { class: "amem-pre", text: t.text }))),
      h("p", { class: "amem-sub", text: origin(r.origin) })) });
    sections.push({ title: `Similar memories (${r.overlaps.length})`, open: r.overlaps.length > 0,
      body: ui.rows(r.overlaps, (o) => ui.row({ title: o.title ?? "Untitled note", sub: `mem:${o.id.slice(0, 8)} · overlap ${o.score.toFixed(2)}` })) ?? ui.empty("No similar memories") });
    if (r.edit !== null) {
      const text = h("textarea", { name: "edit", class: "amem-input amem-text", "aria-label": "Edited text" });
      text.value = r.edit;
      sections.push({ title: "Edit, then accept", body: h("form", { class: "amem-form", onsubmit: (e) => { e.preventDefault(); act({ action: "edit_accept", id: r.id, text: text.value }); } },
        text, h("button", { type: "submit", class: "btn", text: "Save edit and accept" })) });
    }
    const originRows = r.origin && typeof r.origin === "object" ? [{ label: "Origin session", value: r.origin.session ?? "unavailable" }, { label: "Proposed by", value: r.origin.peer ?? "unavailable" }] : [{ label: "Origin", value: r.origin === "unknown" ? "unknown" : "unavailable" }];
    return ui.detail({ kind: `${r.kind} candidate`, title: line(r.text, 90), state: { text: "pending", tone: "warn" }, whoseMove: "you", actions, summary: r.text,
      provenance: [{ label: "Proposed", value: day(r.createdAt), at: r.createdAt }, { label: "Project", value: project ?? "" }, ...originRows, ...(r.noteKind ? [{ label: "Note kind", value: r.noteKind }] : [])],
      sections, footer: [r.id] });
  };

  // #323: the proposing session and agent as recorded ids, or why they are missing; never inferred from capture.
  const origin = (o) => o === "unknown" ? "Origin unknown: this candidate was proposed before origin was recorded."
    : o && typeof o === "object" ? `Origin: session ${o.session ?? "unavailable"}, proposed by ${o.peer ?? "unavailable"}${o.at ? ` at ${o.at}` : ""}.`
    : "Origin unavailable: the proposer supplied no session or agent.";
  let editing = null, latestSnapshot;
  const views = {
    review(s) {
      const rows = s.rows ?? [], picked = rows.find((r) => r.id === s.selected);
      const hidden = s.hidden ? ui.notice(`${s.hidden} candidate${s.hidden === 1 ? " is" : "s are"} withheld by the privacy screen; review ${s.hidden === 1 ? "it" : "them"} with amem review walk.`, "warn") : null;
      if (picked) return [btn("Back to the queue", () => go("review")), reviewDetail(picked)];
      return [hidden, ui.rows(rows, (r) => ui.row({ title: line(r.text), sub: `${r.kind} · ${day(r.createdAt)}${r.overlaps.length ? ` · ${r.overlaps.length} similar` : ""}`,
        onOpen: () => go("review", { id: r.id }),
        verbs: [r.acceptable ? btn("Accept", () => act({ action: "accept", id: r.id }), "btn primary") : null, btn("Reject", () => act({ action: "reject", id: r.id }))].filter(Boolean) }))
        ?? ui.empty("No candidates waiting", "Agents propose memories with amem_remember; they wait here for your decision.")];
    },
    find(s) {
      const q = h("input", { type: "search", name: "q", class: "amem-input", value: s.q ?? "", placeholder: "Search memory", "aria-label": "Search memory" });
      q.value = s.q ?? "";
      const form = h("form", { class: "amem-bar", role: "search", onsubmit: (e) => { e.preventDefault(); go("find", q.value.trim() ? { q: q.value.trim() } : {}); } }, q, h("button", { type: "submit", class: "btn", text: "Search" }));
      const hits = s.hits ?? [];
      return [form, s.q ? ui.rows(hits, (x) => {
        const v = x.view, c = x.capture;
        return ui.row({ title: line(v ? v.title ?? v.text : c?.excerpt), sub: [x.source, v?.kind ?? c?.event, day(v?.at ?? c?.at), v?.stale ? "stale" : ""].filter(Boolean).join(" · ") });
      }) ?? ui.empty("Nothing found", "Search uses the same screened index as amem_search.") : ui.empty("Search this project's memory", "Results are screened exactly like amem_search.")];
    },
    timeline(s) {
      return [ui.rows(s.entries ?? [], (x) => {
        const c = x.capture;
        return c ? ui.row({ title: line(c.excerpt), sub: `capture · ${c.event} · ${day(c.at)}` }) : ui.row({ title: line(x.title ?? x.text), sub: `${x.kind} · ${x.tier} · ${x.peer} · ${day(x.at)}` });
      }) ?? ui.empty("Nothing on the timeline yet")];
    },
    work(s) {
      const lists = s.lists ?? [];
      return lists.length ? lists.map((l) => h("section", { class: "card amem-card" }, h("h3", { text: l.list }),
        h("p", { class: "amem-sub", text: Object.entries(l.fields ?? {}).map(([k, v]) => `${k}: ${v}`).join(" · ") }),
        ui.rows(l.items ?? [], (i) => ui.row({ title: i.task, sub: Object.entries(i.fields ?? {}).map(([k, v]) => `${k}: ${v}`).join(" · ") })) ?? ui.empty("No open items")))
        : [ui.empty("No open work lists", "Agents write them with amem_work_state_write.")];
    },
    goals(s) {
      return [ui.rows(s.goals ?? [], (g) => ui.row({ title: g.title, sub: [g.milestones.length ? `${g.milestones.length} milestones` : "", g.links.length ? `${g.links.length} linked tasks` : "", day(g.at)].filter(Boolean).join(" · "),
        chip: { text: g.state, tone: g.state === "done" ? "ok" : g.state === "blocked" ? "err" : "neutral" } })) ?? ui.empty("No goals", "Create one with amem goal add.")];
    },
    settings(s) {
      const row = (item) => {
        const key = item.key;
        let editor = null;
        const toggle = btn(editing === key ? "Cancel" : "Edit", () => {
          editing = editing === key ? null : key;
          render(s);
          if (editing) root.querySelector(".amem-setting-editor input")?.focus();
        });
        toggle.setAttribute("aria-label", `${editing === key ? "Cancel editing" : "Edit"} ${key}`);
        if (editing === key) {
          const name = `setting-${key}`;
          editor = h("div", { class: "amem-setting-editor" }, ui.form([{ name, label: `New value for ${key}`, required: true }],
            { label: "Preview change", primary: true }, async (values) => {
              const result = await host.action({ action: "config_set", key, value: values[name] });
              if (result?.ok && editing === key) {
                editing = null;
                // An unchanged report produces no snapshot event.
                render(latestSnapshot);
              }
            }));
        }
        return h("div", { class: "amem-setting" },
          h("div", {}, h("code", { text: key }), h("p", { class: "amem-sub", text: `${item.min} to ${item.max} ${item.unit} · ${item.scope}` })),
          h("div", {}, h("strong", { text: String(item.value ?? "unset") }), h("p", { class: "amem-sub", text: item.source })),
          toggle, editor);
      };
      return [
        ...(s.settingsWarning ? [ui.notice(s.settingsWarning)] : []),
        ui.notice("These settings apply to this memory home. Repository narrowing does not apply in the console."),
        ...[["A", "Machine settings"], ["B", "Limits you can lower"]].map(([group, label]) =>
          h("section", { class: "card amem-settings" }, h("h3", { text: `${group} · ${label}` }),
            s.settings.filter(item => item.group === group).map(row))),
        h("section", { class: "card amem-settings" }, h("h3", { text: "C · Fixed values (read-only)" }),
          s.fixed.map(item => h("div", { class: "amem-setting" },
            h("div", {}, h("code", { text: item.name }), h("p", { class: "amem-sub", text: item.reason })),
            h("strong", { text: String(item.value) })))),
      ];
    },
    capacity(s) {
      if (s.withheld) return [ui.notice("The capacity report is withheld by the privacy screen.", "warn")];
      const r = s.report;
      const out = [];
      if (r) {
        out.push(h("section", { class: "card amem-card" }, h("h3", { text: "Capture" }),
          h("dl", { class: "ui-provenance" },
            h("dt", { text: "Rows" }), h("dd", { text: `${r.capture.rows} in ${r.capture.shards} shards, ${(r.capture.bytes / 1048576).toFixed(1)} MB` }),
            h("dt", { text: "Growth" }), h("dd", { text: `${Math.round(r.capture.rowsPerDay)} rows/day` }),
            h("dt", { text: "Disk free" }), h("dd", { text: `${(r.disk.freeBytes / 1073741824).toFixed(1)} GB` }),
            h("dt", { text: "Current" }), h("dd", { text: `${r.current.capMb} MB, ${r.current.retentionDays} days, ${r.currentToolRetentionDays} tool days` }),
            h("dt", { text: "Proposed" }), h("dd", { text: `${r.proposal.capMb} MB, ${r.proposal.retentionDays} days, ${r.proposal.toolRetentionDays} tool days` })),
          h("p", { class: "amem-sub", text: r.proposal.reason }),
          s.applyNeeded ? btn("Apply proposal...", () => host.action({ action: "capacity_apply" }), "btn primary") : ui.chip("current settings match the proposal", "ok")));
      } else out.push(ui.empty("No memory home yet"));
      const cutoff = () => new Date().toISOString().replace(/\.\d{3}Z$/, ".000Z");
      out.push(h("section", { class: "card amem-card" }, h("h3", { text: "Maintenance" }),
        h("p", { class: "amem-sub", text: "Each action shows what it will change and runs only after you confirm." }),
        h("div", { class: "amem-bar" },
          btn("Evict expired capture...", () => host.action({ action: "gc" })),
          project ? btn("Demote old notes...", () => act({ action: "decay_apply" })) : null,
          project ? btn("Prune expired notes...", () => act({ action: "prune", cutoff: cutoff() })) : null,
          project ? btn("Forget this project...", () => act({ action: "project_forget" }), "btn danger") : null)));
      return out;
    },
    recap(s) {
      const brief = s.brief;
      if (!brief || typeof brief.context !== "string") return [ui.empty("Recap unavailable", "The current SessionStart brief could not be computed.")];
      const coverage = brief.coverage ?? {};
      const sections = ["work", "curated", "capture", "repo"].filter((key) => Object.hasOwn(coverage, key));
      const rows = sections.map((key) => {
        const value = coverage[key];
        const detail = value && typeof value === "object" ? JSON.stringify(value) : String(value);
        return { title: key, sub: line(detail, 180) };
      });
      const tokens = Number.isSafeInteger(brief.tokens) && brief.tokens >= 0 ? `At most ${brief.tokens} tokens` : "Token upper bound unavailable";
      const generated = typeof s.generatedAt === "string" ? s.generatedAt : "unavailable";
      return [
        ui.notice("Computed now for this snapshot; this is not a copy of a prior session's injected brief.", "neutral"),
        h("section", { class: "card amem-card" },
          h("h3", { text: "Coverage" }),
          ui.rows(rows, (row) => ui.row(row)) ?? ui.empty("No coverage details"),
          h("dl", { class: "ui-provenance" },
            h("dt", { text: "Status" }), h("dd", { text: brief.partial === true ? "Partial" : "Complete" }),
            h("dt", { text: "Token bound" }), h("dd", { text: tokens }),
            h("dt", { text: "Generated" }), h("dd", { text: generated }))),
        s.repoAbsent === true ? h("p", { class: "amem-sub", text: "Repository section absent: the console has no repository binding." }) : null,
        h("section", { class: "card amem-card" }, h("h3", { text: "SessionStart context" }), h("pre", { class: "amem-pre", text: brief.context })),
      ].filter(Boolean);
    },
  };

  function render(s) {
    latestSnapshot = s;
    project = s.project ?? null;
    // A poll re-renders the view: carry typed values and focus over by field name.
    const values = new Map([...root.querySelectorAll("input[name], textarea[name]")].map((el) => [el.name, el.value]));
    const focused = root.contains(document.activeElement) ? document.activeElement.getAttribute("name") : null;
    const needsProject = panel !== "settings" && panel !== "capacity";
    const body = s.error ? [ui.notice(s.error, "err")]
      : needsProject && !s.projects?.length ? [ui.empty("No memory yet", "Projects appear once an agent captures or proposes memory.")]
      : views[panel]?.(s) ?? [ui.empty("Unknown panel")];
    root.replaceChildren(...[panel !== "settings" && picker(s), ...body].filter(Boolean));
    for (const el of root.querySelectorAll("input[name], textarea[name]")) if (values.has(el.name) && el.name !== "q") el.value = values.get(el.name);
    if (focused) root.querySelector(`[name="${focused}"]`)?.focus();
  }
  host.onSnapshot(render);
  return {
    show(id, p = {}) { editing = null; panel = id; params = p; root.replaceChildren(); },
    hide() {},
    destroy() { root.remove(); },
  };
};
