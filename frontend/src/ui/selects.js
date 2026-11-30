/* New interface: toolbar dropdowns (map style, chart range, log filters) as a styled menu instead of the browser's
 * own list. The real <select> stays in the page, hidden, and keeps the value: picking an option sets it and fires its
 * "change" event, so the app's handlers work unchanged.
 *
 * Behaviour follows the WAI-ARIA "select-only combobox" pattern and NN/g's dropdown guidance:
 * - the menu's name stays visible at the top of the open list, the chosen option has a check mark;
 * - unavailable options stay visible, greyed, with the reason (not hidden, so people know they exist);
 * - keyboard: Enter / Space / Alt+Down open; Up / Down / Home / End move; typing a letter jumps; Enter picks;
 *   Esc closes and returns focus; Tab closes; a click outside closes;
 * - touch screens keep the phone's own picker (bigger, familiar), so only mouse/keyboard devices get the menu.
 */
(() => {
  const COARSE = window.matchMedia("(pointer: coarse)");
  let open = null;   // { box, button, list, select, active }

  const chevron = '<svg class="ui-select-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
  const check = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  let uid = 0;

  function optionParts(option) {
    // "Google map (needs a key)" -> label "Google map", note "needs a key"
    const m = option.textContent.trim().match(/^(.*?)\s*\(([^)]*)\)$/);
    return m && option.disabled ? [m[1], m[2]] : [option.textContent.trim(), ""];
  }

  function enhance(root = document) {
    if (!document.body.classList.contains("ui-modern") || COARSE.matches) return;
    root.querySelectorAll("select[data-modern], .toolbar-select select, .filter-select select, select.select-compact").forEach((select) => {
      if (select.dataset.enhanced) return;
      select.dataset.enhanced = "1";
      const holder = select.closest(".toolbar-select, .filter-select") || select;
      const icon = holder !== select ? holder.querySelector("svg:not(.ui-select-chevron)") : null;
      const id = `ui-select-${++uid}`;
      const box = document.createElement("div");
      box.className = "ui-select";
      box.innerHTML = `<button type="button" class="ui-select-button" role="combobox" aria-haspopup="listbox" aria-expanded="false" aria-controls="${id}" aria-label="${esc(select.getAttribute("aria-label") || "Choose")}">${icon ? icon.outerHTML : ""}<span class="ui-select-value"></span>${chevron}</button>`;
      if (holder.title) box.title = holder.title;
      holder.after(box);
      holder.classList.add("ui-select-native");   // hidden by CSS, still in the form and the page's handlers
      const button = box.querySelector("button");
      const sync = () => { button.querySelector(".ui-select-value").textContent = optionParts(select.selectedOptions[0] || select.options[0])[0]; };
      sync();
      select.addEventListener("change", sync);
      button.addEventListener("click", () => (open && open.select === select ? close(true) : show(box, button, select, id)));
      button.addEventListener("keydown", (event) => {
        if (["ArrowDown", "ArrowUp", "Enter", " "].includes(event.key) && !open) { event.preventDefault(); show(box, button, select, id); }
      });
    });
  }

  function show(box, button, select, id) {
    close(false);
    const list = document.createElement("div");
    list.className = "ui-select-list";
    list.id = id;
    list.setAttribute("role", "listbox");
    list.setAttribute("aria-label", select.getAttribute("aria-label") || "");
    list.innerHTML = `<div class="ui-select-heading" aria-hidden="true">${esc(select.getAttribute("aria-label") || "")}</div>` +
      [...select.options].map((option, i) => {
        const [label, note] = optionParts(option);
        const chosen = i === select.selectedIndex;
        return `<div class="ui-select-option${chosen ? " is-selected" : ""}" role="option" id="${id}-o${i}" data-index="${i}" aria-selected="${chosen}" ${option.disabled ? 'aria-disabled="true"' : ""}>` +
          `<span class="ui-select-check">${chosen ? check : ""}</span><span class="ui-select-text"><span>${esc(label)}</span>${note ? `<small>${esc(note)}</small>` : ""}</span></div>`;
      }).join("");
    box.append(list);
    // open upwards when there is no room below
    const room = window.innerHeight - button.getBoundingClientRect().bottom;
    box.classList.toggle("opens-up", room < Math.min(list.scrollHeight, 320) + 16);
    button.setAttribute("aria-expanded", "true");
    open = { box, button, list, select, active: select.selectedIndex };
    mark(open.active);
    list.addEventListener("mousedown", (event) => event.preventDefault());   // keep focus on the button
    list.addEventListener("click", (event) => {
      const row = event.target.closest(".ui-select-option");
      if (row && row.getAttribute("aria-disabled") !== "true") pick(Number(row.dataset.index));
    });
    list.addEventListener("mousemove", (event) => {
      const row = event.target.closest(".ui-select-option");
      if (row && row.getAttribute("aria-disabled") !== "true") mark(Number(row.dataset.index));
    });
    void list.offsetHeight;   // lay out the closed state first, so the opening transition plays
    box.classList.add("is-open");
  }

  function mark(index) {
    if (!open) return;
    open.active = index;
    open.list.querySelectorAll(".ui-select-option").forEach((row) => row.classList.toggle("is-active", Number(row.dataset.index) === index));
    const row = open.list.querySelector(`[data-index="${index}"]`);
    if (row) { open.button.setAttribute("aria-activedescendant", row.id); row.scrollIntoView({ block: "nearest" }); }
  }

  function move(step) {
    const options = [...open.select.options];
    let i = open.active;
    for (let n = 0; n < options.length; n++) {
      i = Math.min(options.length - 1, Math.max(0, i + step));
      if (!options[i].disabled) return mark(i);
      if (i === 0 || i === options.length - 1) break;
    }
  }

  function pick(index) {
    const { select } = open;
    close(true);
    if (select.selectedIndex === index) return;
    select.selectedIndex = index;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    // the change may redraw the page: give focus back to the (new) dropdown so keyboard users stay in place
    if (select.id) setTimeout(() => {
      if (document.activeElement && document.activeElement !== document.body) return;
      const fresh = document.getElementById(select.id);
      const holder = fresh && (fresh.closest(".toolbar-select, .filter-select") || fresh);
      holder?.nextElementSibling?.querySelector?.(".ui-select-button")?.focus();
    }, 0);
  }

  function close(focus) {
    if (!open) return;
    const { box, button, list } = open;
    open = null;
    button.setAttribute("aria-expanded", "false");
    button.removeAttribute("aria-activedescendant");
    box.classList.remove("is-open", "opens-up");
    list.remove();
    if (focus) button.focus();
  }

  let typed = "", typedAt = 0;
  document.addEventListener("keydown", (event) => {
    if (!open) return;
    const options = [...open.select.options];
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(true); }
    else if (event.key === "ArrowDown") { event.preventDefault(); move(1); }
    else if (event.key === "ArrowUp") { event.preventDefault(); move(-1); }
    else if (event.key === "Home") { event.preventDefault(); open.active = -1; move(1); }
    else if (event.key === "End") { event.preventDefault(); open.active = options.length; move(-1); }
    else if (event.key === "Enter" || event.key === " ") { event.preventDefault(); if (!options[open.active]?.disabled) pick(open.active); }
    else if (event.key === "Tab") close(false);
    else if (event.key.length === 1 && /\S/.test(event.key)) {
      typed = Date.now() - typedAt > 700 ? event.key.toLowerCase() : typed + event.key.toLowerCase();
      typedAt = Date.now();
      const hit = options.findIndex((o) => !o.disabled && o.textContent.trim().toLowerCase().startsWith(typed));
      if (hit >= 0) mark(hit);
    }
  }, true);
  document.addEventListener("mousedown", (event) => { if (open && !open.box.contains(event.target)) close(false); });
  // chart tooltips show on keyboard focus; Esc hides one (WCAG 1.4.13: dismissible)
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && document.activeElement?.classList?.contains("mchart-col")) document.activeElement.blur();
  });
  window.addEventListener("resize", () => close(false));

  window.AcciSenseSelects = { enhance, close: () => close(false) };
})();
