import { esc } from "./html.js";
import { loadDayMonth } from "./monthly-day-counts.js";
import { openCountyProfile } from "./county-profile.js";
import { projection } from "./spatial.js";
import { FacilityMap } from "./facility-map.js";
import { ReferenceMap, loadCityPoints } from "./map-reference.js";
import { findPlaces, townDescription } from "./place-search.js";
import {
  canAddFilter,
  canAddKey,
  catalogMatches,
  entryFor,
  optionName,
  newCard,
  changeSubtype,
} from "./filter-catalog.js";
import { readViewUrl, writeViewUrl } from "./view-url.js";
import { mapBounds } from "./export-map-svg.js";
import { downloadPdfFrame } from "./pdf-render-frame.js";
import { openExportOptions } from "./export-options.js";
import { editPlaces } from "./custom-places.js";
import { landscapeValues } from "./landscape.js";
import { countyHazards } from "./hazards.js";
import { icon } from "./icons.js";
import {
  layers,
  months,
  temperatureKey,
  temperatureStats,
  poles,
  value,
  outcome,
  countyReading,
  cutoffFor,
  viewedId,
  filterId,
  setViewedFilter,
  color,
  defaults,
  parseView,
  cityMetric,
  residentsPerSquareMile,
  usesRetiredMeasure,
  fmt,
  sliderPosition,
  metricName,
} from "./model.js";
const $ = (id) => document.getElementById(id);

document
  .querySelectorAll("[data-icon]")
  .forEach((el) => (el.innerHTML = icon(el.dataset.icon)));
const svg = $("map"),
  mapFit = $("map-fit"),
  ns = svg.namespaceURI,
  dialog = $("dialog");
const svgNode = (tag, attrs, parent) => {
  const el = document.createElementNS(ns, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  parent.append(el);
  return el;
};
const number = (n) => n.toLocaleString("en-US");
const compactNumber = new Intl.NumberFormat("en-US", { notation: "compact" });
let state = defaults(),
  places = [],
  byID = new Map(),
  selected = null,
  tick = 0;
let zoom = 1,
  tx = 0,
  ty = 0,
  drag = null,
  ignoreClick = false;

const printJob = window.frameElement?.homeRangePdfJob;
const passMissing = Boolean(printJob);
let lastViewUrl;
let writeTimer;
let restoringView = false;

function shareUrl() {
  return writeViewUrl(location.href, state, [zoom, tx, ty]).href;
}
function syncAddress() {
  clearTimeout(writeTimer);
  writeTimer = undefined;
  if (restoringView || location.href !== lastViewUrl) return;
  const href = shareUrl();
  if (href !== lastViewUrl) {
    try {
      history.replaceState(history.state, "", href);
      lastViewUrl = href;
    } catch (error) {
      // Some browser contexts restrict address changes. Share still formats a fresh link.
      if (error.name !== "SecurityError") throw error;
    }
  }
}
// Coalesce continuous pointer and wheel updates without filling browser history.
function scheduleAddress() {
  if (!restoringView && writeTimer === undefined)
    writeTimer = setTimeout(syncAddress, 350);
}
function restoreAddress() {
  if (lastViewUrl === location.href) return;
  lastViewUrl = location.href;
  clearTimeout(writeTimer);
  writeTimer = undefined;
  cancelAnimationFrame(tick);
  restoringView = true;
  const warnings = new Set();
  const warn = (message) => warnings.add(message);
  const raw = readViewUrl(new URL(location.href), warn);
  state = parseView(raw, warn);
  [zoom, tx, ty] =
    Array.isArray(raw?.extent) &&
    raw.extent.length === 3 &&
    raw.extent.every(Number.isFinite)
      ? raw.extent
      : [1, 0, 0];
  zoom = Math.max(1, Math.min(120, zoom));
  constrain();
  if (dialog.open) dialog.close();
  selected = null;
  highlight();
  $("hover").hidden = true;
  renderControls();
  viewTransform();
  refresh();
  restoringView = false;
  if (usesRetiredMeasure(raw)) syncAddress();
  if (
    (Array.isArray(raw?.station) && raw.station.some((f) => f?.on)) ||
    ["clear", "partlyCloudy", "cloudy", "dryDays"].includes(raw?.layer) ||
    (Array.isArray(raw?.county) &&
      raw.county.some((f) => f?.key === "dryDays" && f.on))
  )
    notify(
      "Loaded county filters. Retired station and dry-day settings were skipped.",
    );
  if (warnings.size)
    showDialog(
      "Review This Shared View",
      [...warnings].map((w) => "<p>" + esc(w) + "</p>").join(""),
    );
}
const notApplicableLayers = new Set();
let access;
let referenceMap;
const filters = () => state.county;
const metric = () => layers[state.layer];

const refreshOnFrame = () => {
  cancelAnimationFrame(tick);
  tick = requestAnimationFrame(() => refresh(true));
};
const fill = (el, c) => {
  if (el.getAttribute("fill") !== c) el.setAttribute("fill", c);
};

function showDialog(title, html) {
  $("dialog-title").textContent = title;
  $("dialog-body").innerHTML = html;
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
}
function notify(msg) {
  $("toast").textContent = msg;
  clearTimeout(notify.timer);
  notify.timer = setTimeout(() => ($("toast").textContent = ""), 2600);
}
// Choosing the displayed measure is independent of enabling its range.
function selectLayer(card) {
  setViewedFilter(state, card);
  renderControls();
  refresh();
}
const pressed = (id, yes) => $(id).setAttribute("aria-pressed", String(yes));
function rangeEditor(filter, city = false) {
  const f = city ? filter.citySize : filter;
  const m = city ? cityMetric : layers[filter.key],
    [min, max] = m.domain;
  const [start, end] = m.sliderStops ? [0, m.sliderStops.length - 1] : m.domain;
  const bounds = ["min", "max"];
  const inputs = bounds
    .map((bound) => {
      const name = bound === "min" ? "Minimum" : "Maximum";
      return `<label><span>${name} <small>${m.unit}</small></span><input class="num" data-bound="${bound}" type="number" step="${m.step ?? 0.1}" aria-label="${m.name} ${name.toLowerCase()}"></label>`;
    })
    .join("");
  const handles = bounds
    .map(
      (bound) =>
        `<input class="range" type="range" data-bound="${bound}" min="${start}" max="${end}" step="${m.sliderStops ? 1 : (m.step ?? 0.1)}" aria-label="${m.name} ${bound === "min" ? "minimum" : "maximum"} slider"><span class="range-grip" data-grip="${bound}" aria-hidden="true"></span>`,
    )
    .join("");
  const endpoints = m.sliderTicks
    ? '<div class="slider-ticks" aria-hidden="true">' +
      m.sliderTicks
        .map(
          (n) =>
            `<span style="left:${(100 * sliderPosition(m, n)) / end}%">${compactNumber.format(n)}</span>`,
        )
        .join("") +
      "</div>"
    : `<div class="endpoints"><span>${[poles[f.key]?.[0], fmt(min, m.unit)].filter(Boolean).join(" · ")}</span><span>${[poles[f.key]?.[1], fmt(max, m.unit)].filter(Boolean).join(" · ")}</span></div>`;
  return `<div class="editor" data-setting="${city ? "citySize" : "range"}" role="group" aria-label="${m.name} range">
    ${m.threshold ? `<label class="cutoff-label">${(m.baseKey ?? f.key) === "coldDays" ? "Daily low below" : "Daily high at or above"} <input class="cutoff" type="number" min="${m.threshold.min}" max="${m.threshold.max}" step="1" value="${f.cutoff}"> °F</label>` : ""}
    <div class="bound-fields">${inputs}</div>
    <div class="range-track"><div class="range-line">${handles}</div></div>
    ${endpoints}</div>`;
}
function binding(editor) {
  const filter = filterFor(editor);
  return editor.dataset.setting === "citySize"
    ? { f: filter.citySize, m: cityMetric }
    : { f: filter, m: layers[filter.key] };
}
function syncRange(editor) {
  const { f, m } = binding(editor);
  for (const handle of editor.querySelectorAll(".range")) {
    const bound = handle.dataset.bound;
    const lower = bound === "min" ? m.domain[0] : f.min;
    const upper = bound === "max" ? m.domain[1] : f.max;
    const num = editor.querySelector(`.num[data-bound="${bound}"]`);
    num.min = lower;
    num.max = upper;
    num.value = f[bound];
    handle.value = sliderPosition(m, f[bound]);
    handle.setAttribute("aria-valuemin", lower);
    handle.setAttribute("aria-valuemax", upper);
    handle.setAttribute("aria-valuenow", f[bound]);
    handle.setAttribute("aria-valuetext", fmt(f[bound], m.unit));
    const fraction =
      (handle.valueAsNumber - Number(handle.min)) /
      (Number(handle.max) - Number(handle.min));
    editor.style.setProperty("--" + bound, 100 * fraction + "%");
  }
}
function subtypePicker(f, entry) {
  if (!entry.label) return "";
  const used = new Set(filters().map((card) => card.key));
  const metric = layers[f.key];
  if (metric.temperatureStat) {
    const available = (key) => key === f.key || !used.has(key);
    const monthOptions = months
      .map((name, index) => {
        const preferred = temperatureKey(index, metric.temperatureStat);
        const key = available(preferred)
          ? preferred
          : temperatureStats
              .map((stat) => temperatureKey(index, stat))
              .find(available);
        const note = !key
          ? " (already added)"
          : key !== preferred
            ? ` (average ${layers[key].temperatureStat.toLowerCase()})`
            : "";
        return `<option value="${index}" data-measure="${key ?? ""}" ${index === metric.month ? "selected" : !key ? "disabled" : ""}>${name}${note}</option>`;
      })
      .join("");
    const statOptions = temperatureStats
      .map((stat) => {
        const key = temperatureKey(metric.month, stat);
        return `<option value="${stat}" data-measure="${key}" ${stat === metric.temperatureStat ? "selected" : !available(key) ? "disabled" : ""}>Average ${stat}${available(key) ? "" : " (already added)"}</option>`;
      })
      .join("");
    return `<div class="temperature-fields">
      <label class="subtype-field"><span>Month</span><select data-temperature-month data-picker="month" aria-label="Month for ${metric.name}">${monthOptions}</select></label>
      <label class="subtype-field"><span>Measure</span><select data-temperature-stat data-picker="stat" aria-label="Temperature statistic for ${metric.name}">${statOptions}</select></label>
      </div>`;
  }
  if (entry.periodMeasures) {
    const base = metric.baseKey ?? f.key;
    const available = (key) => key === f.key || canAddKey(key, used);
    const periods = (measure) =>
      entry.keys.filter((key) => (layers[key].baseKey ?? key) === measure);
    const measures = entry.periodMeasures
      .map((measure) => {
        const choices = periods(measure).filter(available);
        const key =
          choices.find((key) => layers[key].month === metric.month) ??
          choices[0];
        const label = layers[measure].name.replace(/^Annual /, "");
        return `<option value="${measure}" data-measure="${key ?? ""}" ${measure === base ? "selected" : !key ? "disabled" : ""}>${esc(label)}${key ? "" : " (already added)"}</option>`;
      })
      .join("");
    const choices = periods(base);
    const periodOptions = choices
      .map((key) => {
        const m = layers[key];
        const label = m.month === undefined ? "Full Year" : months[m.month];
        return `<option value="${key}" ${key === f.key ? "selected" : !available(key) ? "disabled" : ""}>${label}${available(key) ? "" : " (already added)"}</option>`;
      })
      .join("");
    return `<div class="temperature-fields">
      <label class="subtype-field"><span>${entry.label}</span><select data-subtype data-picker="subtype" aria-label="${entry.label} for ${esc(metric.name)}">${measures}</select></label>
      <label class="subtype-field"><span>Period</span><select data-period data-picker="period" aria-label="Period for ${esc(metric.name)}" ${choices.length === 1 ? "disabled" : ""}>${periodOptions}</select></label>
      </div>`;
  }
  const options = entry.keys
    .map((key) => {
      const selected = key === f.key;
      const disabled = !selected && !canAddKey(key, used);
      return `<option value="${key}" ${selected ? "selected" : disabled ? "disabled" : ""}>${esc(optionName(key))}${disabled ? " (already added)" : ""}</option>`;
    })
    .join("");
  return `<label class="subtype-field"><span>${entry.label}</span><select data-subtype data-picker="subtype" aria-label="${entry.label} for ${esc(layers[f.key].name)}">${options}</select></label>`;
}
function layerRow(f, index) {
  const key = f.key,
    m = layers[key],
    entry = entryFor(key),
    id = filterId(f),
    viewing = viewedId(state) === id;
  return `<section class="filter-row ${viewing ? "viewing" : ""}" data-key="${key}" data-index="${index}" data-card="${id}" aria-label="${esc(m.name)}">
    <div class="filter-top"><div class="filter-heading">
      <button class="layer-choice" data-view="${id}" aria-label="View ${esc(m.name)}" title="View ${esc(m.name)}"><span class="tile-icon ${m.icon}">${icon(m.icon, 18)}</span><strong>${esc(entry.name)}</strong></button>
      <span class="help-anchor"><span class="filter-help" tabindex="0" role="img" aria-label="About ${esc(entry.name)}" aria-describedby="help-${id}"><span aria-hidden="true">?</span></span><span id="help-${id}" class="filter-help-text" role="tooltip" popover="manual">${esc(entry.help ?? entry.description)}</span></span>
    </div>
    <button class="eye" data-eye="${id}" title="View ${m.name} on Map" aria-label="View ${m.name} on map" aria-pressed="${viewing}">${icon("eye", 18)}</button>
    <button class="switch" type="button" role="switch" data-toggle="${index}" aria-checked="${f.on}" aria-label="Enable ${m.name} filter"><span></span></button>
    <button class="drop-filter" data-drop="${id}" aria-label="Remove ${m.name} filter" title="Remove Filter">${icon("cross", 15)}</button></div>
    <div class="row-body">
    ${subtypePicker(f, entry)}
    ${rangeEditor(f)}
    ${key === "cities" ? '<h3 class="field-heading">City Population Range</h3>' + rangeEditor(f, true) : ""}
    ${key === "custom" ? `<button class="secondary edit-places" data-custom="true">Edit Places (${f.points.length})</button>` : ""}
    </div>
  </section>`;
}
function renderControls() {
  const list = $("filters"),
    scroll = list.scrollTop;
  const focus = list.contains(document.activeElement)
    ? document.activeElement
    : null;
  const focusCard = focus?.closest("[data-card]")?.dataset.card;
  const focusName = focus?.getAttribute("aria-label");
  const focusKey = focus?.closest("[data-view]")?.dataset.view;
  for (const mode of ["all", "any"]) pressed(mode, state.mode === mode);
  list.innerHTML = filters().length
    ? filters().map(layerRow).join("")
    : '<p class="empty-filters">Add a filter to explore the map.</p>';
  for (const editor of list.querySelectorAll(".editor")) syncRange(editor);
  $("add-filter").disabled = !canAddFilter(new Set(filters().map(filterId)));
  list.scrollTop = scroll;
  if (focusName)
    list
      .querySelector(
        `[data-card="${focusCard}"] [aria-label="${CSS.escape(focusName)}"]`,
      )
      ?.focus({ preventScroll: true });
  else if (focusKey)
    list
      .querySelector('[data-view="' + focusKey + '"]')
      ?.focus({ preventScroll: true });
}
function bindFilterHelp(list) {
  const openTip = () => list.querySelector(".filter-help-text:popover-open");
  const dismiss = () => openTip()?.hidePopover();
  function show(event) {
    const marker = event.target.closest(".filter-help");
    if (!marker) return;
    const tip = $(marker.getAttribute("aria-describedby"));
    if (tip.matches(":popover-open")) return;
    dismiss();
    tip.showPopover();
    const rect = marker.getBoundingClientRect();
    const left = rect.left + (rect.width - tip.offsetWidth) / 2;
    tip.style.left =
      Math.max(
        8,
        Math.min(
          left,
          document.documentElement.clientWidth - tip.offsetWidth - 8,
        ),
      ) + "px";
    tip.style.top =
      (rect.bottom + tip.offsetHeight <= window.innerHeight - 8
        ? rect.bottom
        : rect.top - tip.offsetHeight) + "px";
  }
  function leave(event) {
    const anchor = event.target.closest(".help-anchor");
    if (!anchor || anchor.contains(event.relatedTarget)) return;
    if (
      event.pointerType === "touch" ||
      (event.type === "pointerout" &&
        anchor.querySelector(".filter-help:focus-visible"))
    )
      return;
    anchor.querySelector(".filter-help-text:popover-open")?.hidePopover();
  }
  list.addEventListener("pointerover", (event) => {
    if (event.pointerType !== "touch") show(event);
  });
  list.addEventListener("pointerout", leave);
  list.addEventListener("focusin", show);
  list.addEventListener("focusout", leave);
  document.addEventListener("pointerdown", (event) => {
    if (!event.target.closest(".help-anchor")) dismiss();
    else if (event.pointerType === "touch") show(event);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") dismiss();
  });
  list.addEventListener("scroll", dismiss);
  window.addEventListener("resize", dismiss);
}
function bindFilters() {
  const list = $("filters");
  bindFilterHelp(list);
  list.addEventListener("click", (event) => {
    const btn = event.target.closest("button");
    if (!btn) return;
    const { view, eye, toggle, drop } = btn.dataset;
    if (btn.hasAttribute("data-custom")) {
      openPlaces(filterFor(btn));
      return;
    }
    if (view || eye) {
      selectLayer(filterFor(btn));
      return;
    }
    const all = filters();
    if (drop) {
      state.county = all.filter((f) => filterId(f) !== drop);
      if (viewedId(state) === drop) setViewedFilter(state, state.county[0]);
      renderControls();
      refresh();
      $("add-filter").focus({ preventScroll: true });
      return;
    }
    if (toggle !== undefined) {
      all[toggle].on = !all[toggle].on;
      renderControls();
      refresh();
    }
  });
  bindRangePointers(list);
  function change(control) {
    if (control.matches("[data-picker]")) {
      const old = filterFor(control);
      const key = control.selectedOptions[0].dataset.measure ?? control.value;
      if (
        key === old.key ||
        !canAddKey(
          key,
          new Set(
            filters()
              .filter((f) => f !== old)
              .map(filterId),
          ),
        )
      )
        return;
      const replacement = changeSubtype(old, key, filters());
      filters()[filters().indexOf(old)] = replacement;
      if (viewedId(state) === filterId(old))
        setViewedFilter(state, replacement);
      renderControls();
      refresh();
      list
        .querySelector(
          `[data-card="${filterId(replacement)}"] [data-picker="${control.dataset.picker}"]`,
        )
        .focus({ preventScroll: true });
      if (key === "custom" && !replacement.points.length)
        openPlaces(replacement);
      return;
    }
    const editor = control.closest(".editor");
    if (!editor) return;
    const f = filterFor(editor);
    if (control.matches(".range,.num")) {
      const { f, m } = binding(editor);
      const count =
        control.matches(".range") && m.sliderStops
          ? m.sliderStops[control.valueAsNumber]
          : clampNum(
              control.value,
              ...m.domain,
              f[control.dataset.bound],
              m.step,
            );
      updateBound(editor, control.dataset.bound, count);
      return;
    }
    if (!control.matches(".cutoff")) return;
    const threshold = layers[f.key].threshold;
    const cutoff = clampNum(
      control.value,
      threshold.min,
      threshold.max,
      f.cutoff,
      1,
    );
    if (cutoff !== f.cutoff) enableEditedFilter(editor, f);
    f.cutoff = cutoff;
    control.value = f.cutoff;
    refresh();
  }
  list.addEventListener("change", (e) => {
    if (!e.target.matches(".range")) change(e.target);
    syncAddress();
  });
  list.addEventListener("input", (e) => {
    if (e.target.matches(".range")) change(e.target);
  });
}

function filterFor(control) {
  return filters()[control.closest(".filter-row").dataset.index];
}
function enableEditedFilter(editor, f) {
  if (f.on) return;
  f.on = true;
  editor
    .closest(".filter-row")
    .querySelector(".switch")
    .setAttribute("aria-checked", "true");
}
function updateBound(editor, bound, next) {
  const { f } = binding(editor);
  const value = bound === "min" ? Math.min(next, f.max) : Math.max(next, f.min);
  if (value !== f[bound]) enableEditedFilter(editor, filterFor(editor));
  f[bound] = value;
  syncRange(editor);
  refreshOnFrame();
}

// Both native sliders retain keyboard controls. The shared track chooses the
// nearer handle for a pointer, and the drag direction separates touching handles.
function bindRangePointers(list) {
  let gesture;
  list.addEventListener("pointerdown", (event) => {
    const track = event.target.closest(".range-track");
    if (!track || !event.isPrimary || event.button !== 0) return;
    const editor = track.closest(".editor");
    const { f, m } = binding(editor);
    const line = track.querySelector(".range-line").getBoundingClientRect();
    const [start, end] = m.sliderStops
      ? [0, m.sliderStops.length - 1]
      : m.domain;
    const at = (v) =>
      line.left + (line.width * (sliderPosition(m, v) - start)) / (end - start);
    const low = at(f.min),
      high = at(f.max),
      x = event.clientX;
    const grip = event.target.closest(".range-grip")?.dataset.grip;
    const nearest = grip ?? (x < (low + high) / 2 ? "min" : "max");
    const betweenGrips = !grip && low === high && Math.abs(x - low) <= 1;
    const onThumb = Boolean(grip) || betweenGrips;
    gesture = {
      id: event.pointerId,
      track,
      editor,
      m,
      line,
      start,
      end,
      x,
      y: event.clientY,
      bound: betweenGrips ? null : nearest,
      offset: onThumb ? x - (nearest === "min" ? low : high) : 0,
      onThumb,
      moved: false,
    };
    track.setPointerCapture(event.pointerId);
  });
  function move(event, finish) {
    const g = gesture;
    if (!g || event.pointerId !== g.id) return;
    const dx = event.clientX - g.x,
      dy = event.clientY - g.y;
    if (
      !g.moved &&
      event.pointerType === "touch" &&
      Math.abs(dy) > Math.abs(dx) &&
      Math.abs(dy) > 4
    ) {
      gesture = null;
      return;
    }
    if (!g.moved && Math.abs(dx) < 2 && !finish) return;
    g.bound ??= dx < 0 ? "min" : "max";
    g.track
      .querySelector(`[data-bound="${g.bound}"]`)
      .focus({ preventScroll: true });
    if (g.moved || !g.onThumb || Math.abs(dx) >= 2) {
      const fraction = Math.max(
        0,
        Math.min(1, (event.clientX - g.offset - g.line.left) / g.line.width),
      );
      const position = g.start + fraction * (g.end - g.start);
      const precision = 1 / (g.m.step ?? 0.1);
      const count = g.m.sliderStops
        ? g.m.sliderStops[Math.round(position)]
        : Math.round(position * precision) / precision;
      updateBound(g.editor, g.bound, count);
      g.moved = true;
    }
    if (finish) {
      gesture = null;
      syncAddress();
    }
  }
  list.addEventListener("pointermove", (event) => move(event, false));
  list.addEventListener("pointerup", (event) => move(event, true));
  list.addEventListener("lostpointercapture", (event) => {
    if (gesture?.id === event.pointerId) gesture = null;
  });
}

function clampNum(raw, min, max, fallback, step = 0.1) {
  if (raw.trim() === "" || !Number.isFinite(+raw)) return fallback;
  const scale = 1 / step;
  return Math.max(min, Math.min(max, Math.round(Number(raw) * scale) / scale));
}
function openPlaces(f) {
  editPlaces(f, {
    dialog,
    showDialog,
    esc,
    onSave: () => {
      f.on = true;
      renderControls();
      refresh();
    },
  });
}
const cloudyDaysCredit =
  '<a href="https://psl.noaa.gov/data/gridded/data.narr.html">NOAA PSL · North American Regional Reanalysis</a>';
const temperatureCredit =
  '<a href="https://arc.ncics.org/nclimgrid-overview/">NOAA nClimGrid</a> · <a href="https://www.ncei.noaa.gov/monitoring-content/data/us/climdiv/monthly/current/county-readme.txt">nClimDiv</a>';
const hazardCredit =
  '<a href="https://www.fema.gov/sites/default/files/documents/fema_national-risk-index_technical-documentation.pdf">FEMA National Risk Index</a>';
const elevationCredit =
  '<a href="https://pubs.usgs.gov/of/2011/1073/">USGS &amp; NGA · GMTED2010 terrain</a>';
const populationCredit =
  '<a href="https://www.census.gov/data/datasets/time-series/demo/popest/2020s-counties-total.html">U.S. Census Bureau · Vintage 2025</a> · <a href="https://www.census.gov/geographies/reference-files/time-series/geo/gazetteer-files.2017.html">2017 Census land areas</a>';
const countySources = {};
function registerCountySource(key, source) {
  const link = `<a href="${esc(source.source)}">${esc(source.credit)}</a>`;
  countySources[key] = {
    period: source.period,
    defaultPeriod: source.defaultPeriod,
    periodByState: source.periodByState,
    credit: source.licenseUrl
      ? `${link} · <a href="${esc(source.licenseUrl)}">${esc(source.license)}</a>`
      : link,
  };
}
function periodFor(key, county) {
  const source = countySources[key] ?? countySources[layers[key]?.baseKey];
  if (!source) return layers[key].period;
  return county
    ? (source.periodByState?.[county.id.slice(0, 2)] ??
        source.defaultPeriod ??
        source.period)
    : source.period;
}
const crimeCredits = {
  violentCrimeRate:
    '<a href="https://www.countyhealthrankings.org/sites/default/files/media/document/Trends%20documentation%202022.pdf">County Health Rankings · FBI (2014 and 2016)</a>',
  homicideRate:
    '<a href="https://www.countyhealthrankings.org/health-data/community-conditions/social-and-economic-factors/safety-and-social-support/homicides">County Health Rankings · NCHS (2017–2023)</a>',
};
// Keep groups intact and preserve their reading order across layout changes.
function catalogColumns(groups) {
  if (groups.length < 2) return [groups];
  // A heading takes roughly half the space of a two-line option.
  const weights = groups.map((group) => group.entries.length + 0.5);
  const half = weights.reduce((sum, weight) => sum + weight, 0) / 2;
  let split = 1;
  let left = weights[0];
  while (
    split < groups.length - 1 &&
    Math.abs(left + weights[split] - half) < Math.abs(left - half)
  ) {
    left += weights[split];
    split++;
  }
  return [groups.slice(0, split), groups.slice(split)];
}

function addFilter() {
  const used = new Set(filters().map(filterId));
  showDialog(
    "Add a Filter",
    '<input class="searchinput" id="catalog-search" type="search" aria-label="Search filters" placeholder="Search filters" autocomplete="off"><div id="catalog-options"></div>',
  );
  const search = $("catalog-search"),
    options = $("catalog-options");
  function showMatches() {
    const groups = catalogMatches(used, search.value);
    if (!groups.length) {
      options.innerHTML =
        '<p id="catalog-empty" role="status">No available filters match your search.</p>';
      return;
    }
    options.innerHTML = catalogColumns(groups)
      .map((column) => {
        const sections = column
          .map((group) => {
            const buttons = group.entries
              .map(({ entry, key, detail }) => {
                const symbol = layers[entry.keys[0]].icon;
                return `<button class="catalog-option" data-pick="${entry.id}" data-measure="${key}"><span class="tile-icon ${symbol}">${icon(symbol, 18)}</span><span><strong>${esc(entry.name)}</strong><small>${esc(detail)}</small></span>${icon("plus", 16)}</button>`;
              })
              .join("");
            return `<section data-group="${esc(group.name)}"><h3 class="catalog-heading">${esc(group.name)}</h3>${buttons}</section>`;
          })
          .join("");
        return `<div class="catalog-column">${sections}</div>`;
      })
      .join("");
  }
  showMatches();
  if (matchMedia("(pointer: fine)").matches) search.focus();
  search.oninput = showMatches;
  search.onkeydown = (event) => {
    if (event.key === "Enter") options.querySelector("[data-pick]")?.click();
  };
  options.onclick = (event) => {
    const button = event.target.closest("[data-pick]");
    if (!button) return;
    const key = button.dataset.measure;
    const filter = newCard(key, filters());
    filters().push(filter);
    if (!state.layer || layers[key].facility || layers[key].hazard)
      setViewedFilter(state, filter);
    dialog.close();
    renderControls();
    refresh();
    const row = $("filters").querySelector(`[data-card="${filterId(filter)}"]`);
    (
      row.querySelector("[data-picker]") || row.querySelector("[data-view]")
    ).focus();
    if (key === "custom") openPlaces(filter);
  };
}
function paintCredits() {
  const keys = [
    ...(state.layer ? [state.layer] : []),
    ...filters()
      .filter((f) => f.on)
      .map((f) => f.key),
  ];
  const credits = new Set();
  const localKeys = [
    ...new Set(
      keys
        .filter((k) => layers[k].facility)
        .flatMap((k) => layers[k].members ?? [k]),
    ),
  ];
  if (localKeys.length)
    credits.add(
      '<button class="credit-button" id="facility-sources">Location Sources &amp; Downloads</button>',
    );
  for (const key of keys) {
    if (layers[key].facility) continue;
    if (layers[key].hazard) credits.add(hazardCredit);
    else if (key === "cloudyDays" || layers[key].baseKey === "cloudyDays")
      credits.add(cloudyDaysCredit);
    else if (countySources[layers[key].baseKey])
      credits.add(countySources[layers[key].baseKey].credit);
    else if (countySources[key]) {
      credits.add(countySources[key].credit);
      if (key === "coldAbsoluteHumidity" || key === "hotAbsoluteHumidity")
        credits.add(temperatureCredit);
    } else if (key === "populationDensity") credits.add(populationCredit);
    else if (key === "elevation") credits.add(elevationCredit);
    else if (crimeCredits[key]) credits.add(crimeCredits[key]);
    else credits.add(temperatureCredit);
  }
  $("credits").innerHTML = [...credits].join(" · ");
  if (localKeys.length)
    $("facility-sources").onclick = () => {
      const entries = localKeys.map((key) => {
        const meta = access.metadata[key];
        if (key === "custom")
          return "<h3>Custom Places</h3><p>Selected coordinates, Census places, and results from Photon and OpenStreetMap. Shared links include each saved location.</p>";
        if (!meta)
          return `<h3>${esc(layers[key].name)}</h3><p>Loading the location directory…</p>`;
        const download = layers[key].nature
          ? `<a download href="./data/nature/${key}.json.gz">Download mapped geometry</a>`
          : `<a download href="./data/facilities/${key}.json">Download ${number(meta.count)} locations</a>`;
        return `<h3>${esc(layers[key].name)}</h3><p>${esc(meta.definition)}</p><p class="micro">${esc(meta.period)} · <a href="${esc(meta.url)}">${esc(meta.source)}</a>${key === "mountains" ? ' · <a href="https://creativecommons.org/licenses/by/4.0/">CC BY 4.0</a>' : ""} · ${download}</p>`;
      });
      showDialog("Location Sources & Downloads", entries.join(""));
    };
}
function paintLegend() {
  const m = metric();
  $("legend-scale").hidden = !m;
  if (!m) {
    $("legend-name").textContent = "County Boundaries";
    $("legend-sub").textContent = "United States · 2017";
    $("legend-icon").innerHTML = icon("location");
    $("legend-unit").textContent = "";
    $("credits").innerHTML =
      '<a href="https://www2.census.gov/geo/tiger/GENZ2017/shp/cb_2017_us_county_500k.zip">U.S. Census Bureau · 2017 county boundaries</a>';
    if (printJob && filters().some((f) => f.on)) paintCredits();
    return;
  }
  $("legend-name").textContent = metricName(
    state.layer,
    cutoffFor(state, state.layer),
  );
  $("legend-icon").innerHTML = icon(m.icon);
  const statistic =
    {
      populationDensity: "Residents per land area",
      cloudyDays: "24-hour cloud cover ≥80%",
      coldDays: "Average days per year · daily low",
      rainfall: "Mean annual rainfall",
      snowfall: "Mean seasonal snowfall",
    }[state.layer] ??
    (m.baseKey ? "Calendar-month average" : null) ??
    (m.landCover ? "Share of county land" : poles[state.layer]?.join(" → "));
  $("legend-sub").textContent =
    (m.hazard
      ? "National risk percentile"
      : crimeCredits[state.layer]
        ? "Annual rate"
        : (statistic ?? "County average")) +
    " · " +
    periodFor(state.layer);
  if (m.facility) {
    const count = access?.shown === viewedId(state) ? access.count : undefined;
    const countLabel =
      count === undefined || m.nature
        ? ""
        : number(count) + (count === 1 ? " location" : " locations");
    $("legend-sub").textContent = [
      m.period,
      countLabel,
      count === 0 && state.layer === "custom"
        ? "Add a place"
        : count === 0 && state.layer === "cities"
          ? "Widen the population range"
          : "",
    ]
      .filter(Boolean)
      .join(" · ");
  }
  $("legend-unit").textContent = m.unit;
  paintCredits();
  const bounds =
    state.layer === "populationDensity" || state.layer === "elevation"
      ? m.bins.map((n) => compactNumber.format(n))
      : m.bins;
  $("colors").innerHTML = m.colors
    .map((c, i) => {
      const label =
        i === 0
          ? "&lt;" + bounds[0]
          : i === bounds.length
            ? "≥" + bounds[i - 1]
            : bounds[i - 1] + "–&lt;" + bounds[i];
      return '<div><b style="background:' + c + '"></b>' + label + "</div>";
    })
    .join("");
  const active = filters().some((f) => f.on);
  $("legend-keys").innerHTML =
    (m.nature
      ? `<span><b class="nature-line"></b>${esc(m.nature)}</span>`
      : "") +
    (notApplicableLayers.has(state.layer)
      ? '<span><b class="swatch inapplicable"></b>Not applicable</span>'
      : "") +
    (active ? '<span><b class="swatch"></b>Outside filters</span>' : "") +
    '<span><b class="swatch na"></b>No layer data</span>' +
    (active && !passMissing
      ? '<span><b class="swatch uncertain"></b>Uncertain match</span>'
      : "");
}
const loadedDayMonths = new Set();
let dayLoad;
function syncDayMonths() {
  const needed = [
    ...new Set(
      filters()
        .filter((f) => f.on || filterId(f) === viewedId(state))
        .map((f) => layers[f.key])
        .filter((m) => m.threshold && Number.isInteger(m.month))
        .map((m) => m.month),
    ),
  ].sort((a, b) => a - b);
  const key = needed.join(",");
  if (dayLoad?.key === key) return;
  const missing = needed.filter((m) => !loadedDayMonths.has(m));
  const job = {
    key,
    missing: new Set(missing),
    status: missing.length ? "loading" : "ready",
  };
  dayLoad = job;
  const notice = $("day-status");
  notice.hidden = !missing.length;
  if (!missing.length) return;
  notice.textContent = "Loading monthly day counts…";
  job.done = Promise.allSettled(
    missing.map(async (month) => {
      await loadDayMonth(month, places);
      loadedDayMonths.add(month);
      job.missing.delete(month);
    }),
  ).then(() => {
    job.status = job.missing.size ? "error" : "ready";
    if (dayLoad !== job) return;
    if (job.status === "ready") notice.hidden = true;
    else {
      const retry = document.createElement("button");
      retry.className = "quiet";
      retry.textContent = "Retry";
      retry.onclick = () => {
        dayLoad = null;
        refresh();
      };
      notice.replaceChildren("Monthly day counts could not load. ", retry);
    }
    refresh();
  });
}
function refresh(continuous = false) {
  syncDayMonths();
  if (continuous) scheduleAddress();
  else syncAddress();
  const m = metric(),
    active = filters().filter((f) => f.on);
  const local = filters().filter((f) => layers[f.key].facility);
  const hasAccess = local.some((f) => f.on || filterId(f) === viewedId(state));
  const county = active.filter((f) => !layers[f.key].facility),
    votes = new Int8Array(places.length);
  const mapCutoff = cutoffFor(state, state.layer);
  for (const [i, p] of places.entries()) {
    const v = value(p, state.layer, mapCutoff),
      countyPass = outcome(p, county, state.mode, passMissing),
      pass = hasAccess || countyPass;
    votes[i] = county.length
      ? countyPass === null
        ? -1
        : Number(countyPass)
      : 2;
    const c =
      m?.facility || (!m && !printJob)
        ? "#cfdbcc"
        : pass === false
          ? "#d8ded4"
          : pass === null
            ? "url(#uncertain)"
            : !m
              ? "#7ca38a"
              : p.hazardRatings[state.layer] === "Not Applicable"
                ? "var(--inapplicable)"
                : v === null
                  ? "url(#missing)"
                  : color(m, v);
    fill(p.el, c);
  }
  access?.update(local, viewedId(state), state.mode, votes, passMissing);
  referenceMap?.update(
    printJob
      ? local.filter((f) => f.on && printJob.symbols.includes(f.key))
      : local.filter((f) => filterId(f) === viewedId(state)),
  );

  paintLegend();
}

function highlight() {
  const h = $("highlight");
  h.replaceChildren();
  const p = byID.get(selected);
  if (!p) return;
  svgNode(
    "path",
    {
      d: p.el.getAttribute("d"),
      class: "selected-outline",
    },
    h,
  );
}
function search() {
  showDialog(
    "Find a Place",
    '<label class="field" for="query">City, town, county, state, county FIPS, or coordinates</label><input class="searchinput" id="query" type="search" autocomplete="off" placeholder="Madison, WI"><div id="suggest"></div><p class="micro" id="town-load" role="status"></p>',
  );
  const input = $("query"),
    suggestions = $("suggest"),
    status = $("town-load");
  let townRows = referenceMap?.cityPoints ?? [],
    loading = false,
    queued = null;
  function goTo(lon, lat, name) {
    const xy = projection([lon, lat]);
    if (!xy) {
      notify("This location is outside the U.S. map.");
      return;
    }
    selected = null;
    highlight();
    dialog.close();
    centerMap(xy[0], xy[1], Math.max(48, zoom));
    notify("Map centered on " + name);
  }
  function coordinates() {
    return input.value.match(
      /^\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*,\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*$/,
    );
  }
  function run() {
    const q = input.value.trim();
    if (!q) {
      suggestions.innerHTML =
        '<p class="micro">Add a state to distinguish places with the same name.</p>';
      return;
    }
    const coords = coordinates();
    if (coords) {
      const lat = Number(coords[1]),
        lon = Number(coords[2]);
      if (
        Math.abs(lat) > 90 ||
        Math.abs(lon) > 180 ||
        !projection([lon, lat])
      ) {
        suggestions.innerHTML =
          '<p class="micro">Enter latitude, longitude within the U.S. map.</p>';
        return;
      }
      suggestions.innerHTML =
        '<button class="optionrow" id="inspect-coordinate">' +
        (access?.active ? "Check Nearby Places Here" : "Center Map Here") +
        "</button>";
      $("inspect-coordinate").onclick = () =>
        access?.active
          ? inspectPlace(null, { lat, lon })
          : goTo(lon, lat, lat + ", " + lon);
      return;
    }
    const { total, results } = findPlaces(q, places, townRows);
    const count = loading
      ? "County matches while cities and towns load"
      : number(total) + " " + (total === 1 ? "result" : "results");
    suggestions.innerHTML =
      '<p class="micro">' +
      count +
      (total > results.length ? " · Showing first " + results.length : "") +
      "</p>" +
      results
        .map((item, i) => {
          if (item.kind === "town") {
            const { label, detail } = townDescription(item);
            return (
              '<button class="optionrow" data-town="' +
              i +
              '"><span>' +
              esc(label) +
              "</span><small>" +
              esc(detail) +
              "</small></button>"
            );
          }
          const p = item.row;
          return (
            '<button class="optionrow" data-place="' +
            p.uid +
            '"><span>' +
            esc(p.name) +
            " <small>" +
            esc(p.state) +
            "</small></span><small>" +
            (metric() && !metric().facility
              ? countyReading(p, state.layer, cutoffFor(state, state.layer))
              : "County") +
            "</small></button>"
          );
        })
        .join("");
    for (const button of suggestions.querySelectorAll("[data-town]")) {
      const item = results[Number(button.dataset.town)];
      const [, lon, lat] = item.row;
      button.onclick = () => goTo(lon, lat, townDescription(item).label);
    }
  }
  async function loadTowns() {
    loading = true;
    status.textContent = "Loading the city and town directory…";
    run();
    try {
      townRows = await loadCityPoints();
      status.textContent = "";
    } catch {
      status.innerHTML =
        'City and town search is unavailable. <button class="quiet" type="button">Retry</button>';
      status.querySelector("button").onclick = loadTowns;
    }
    if (!input.isConnected || !dialog.open) return;
    loading = false;
    run();
    if (queued === input.value && townRows.length)
      suggestions.querySelector("button")?.click();
    queued = null;
  }
  if (!townRows.length) void loadTowns();
  else run();
  input.oninput = () => {
    queued = null;
    run();
  };
  input.onkeydown = (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      if (loading && !coordinates() && !/^\s*\d+\s*$/.test(input.value))
        queued = input.value;
      else suggestions.querySelector("button")?.click();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      suggestions.querySelector("button")?.focus();
    }
  };
  suggestions.onkeydown = (e) => {
    if (!["ArrowDown", "ArrowUp"].includes(e.key)) return;
    e.preventDefault();
    const buttons = [...suggestions.querySelectorAll("button")],
      index = buttons.indexOf(document.activeElement);
    if (e.key === "ArrowUp" && index <= 0) input.focus();
    else
      buttons[
        Math.min(buttons.length - 1, index + (e.key === "ArrowDown" ? 1 : -1))
      ]?.focus();
  };
  input.focus();
}
function inspectPlace(county, point) {
  const select = (county) => {
    selected = county?.uid ?? null;
    highlight();
  };
  openCountyProfile({
    county,
    point,
    state,
    periodFor,
    showDialog,
    select,
    dayLoad,
    inspect: (point) => access.inspect(point.lon, point.lat),
    countyAt: (index) => places[index],
    locateCounty: (county) => {
      dialog.close();
      locate(county);
    },
    zoomToPoint: (point) => {
      dialog.close();
      const [x, y] = projection([point.lon, point.lat]);
      centerMap(x, y, Math.min(120, Math.max(10, zoom * 3)));
    },
  });
}
// Convert screen-sized map symbols to projection units after zoom or resize.
let symbolScale, symbolZoom;
function styleMapScale() {
  referenceMap?.redraw();
  const scale = $("viewport").getScreenCTM()?.a;
  if (!scale || (scale === symbolScale && zoom === symbolZoom)) return;
  symbolScale = scale;
  symbolZoom = zoom;
  const baseScale = scale / zoom;
  svg.style.setProperty(
    "--state-size",
    Math.min(12, Math.max(6.5, baseScale * 9 + Math.log2(zoom) * 1.5)) / scale +
      "px",
  );
  svg.style.setProperty(
    "--ocean-size",
    Math.min(17, Math.max(7, baseScale * 15)) / scale + "px",
  );
  svg.classList.toggle("local-view", zoom >= 12);
  for (const id of ["uncertain", "missing"])
    $(id).setAttribute("patternTransform", "scale(" + 1 / scale + ")");
  access?.stylePatterns(scale);
}
function viewTransform(continuous = false) {
  if (continuous) scheduleAddress();
  else syncAddress();
  $("viewport").setAttribute(
    "transform",
    "translate(" + tx + " " + ty + ") scale(" + zoom + ")",
  );
  styleMapScale();
  access?.redraw();
  svg.classList.toggle("zoomed", zoom > 1);
  $("zoomin").disabled = zoom >= 120;
  $("zoomout").disabled = zoom <= 1;
}
function constrain() {
  tx = Math.max(975 * (1 - zoom) - 38, Math.min(35, tx));
  ty = Math.max(615 * (1 - zoom) - 18, Math.min(20, ty));
  if (zoom === 1) {
    tx = ty = 0;
  }
}
function changeZoom(factor, cx = 480, cy = 302, continuous = false) {
  const z = Math.max(1, Math.min(120, zoom * factor));
  tx = cx - ((cx - tx) * z) / zoom;
  ty = cy - ((cy - ty) * z) / zoom;
  zoom = z;
  constrain();
  viewTransform(continuous);
}
function locate(p) {
  const b = p.el.getBBox();
  const x = b.x + b.width / 2,
    y = b.y + b.height / 2;
  centerMap(x, y, 5);
}
function centerMap(x, y, level) {
  zoom = level;
  tx = 480 - x * zoom;
  ty = 302 - y * zoom;
  constrain();
  viewTransform();
  $("mapfield").scrollIntoView({ block: "center", behavior: "smooth" });
}
function coords(event) {
  return new DOMPoint(event.clientX, event.clientY).matrixTransform(
    mapFit.getScreenCTM().inverse(),
  );
}
function bind() {
  $("add-filter").onclick = addFilter;
  $("fold").onclick = () => {
    const folded = document
      .querySelector(".workspace")
      .classList.toggle("folded");
    $("fold").setAttribute(
      "aria-label",
      folded ? "Expand filters" : "Collapse filters",
    );
    $("fold").setAttribute("aria-expanded", String(!folded));
  };
  for (const mode of ["all", "any"])
    $(mode).onclick = () => {
      state.mode = mode;
      renderControls();
      refresh();
    };

  $("search").onclick = search;

  $("close").onclick = () => dialog.close();
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog) {
      const b = dialog.getBoundingClientRect();
      if (
        e.clientX < b.left ||
        e.clientX > b.right ||
        e.clientY < b.top ||
        e.clientY > b.bottom
      )
        dialog.close();
    }
  });

  $("export-pdf").disabled = false;
  $("export-pdf").onclick = () =>
    openExportOptions({
      state,
      showDialog,
      onExport: async (options, signal) => {
        const national = options.extent === "national";
        const { x, y, width, height } = national
          ? mapFit.viewBox.baseVal
          : mapBounds();
        const printState = structuredClone(state);
        setViewedFilter(
          printState,
          printState.county.find((f) => filterId(f) === options.layer),
        );
        await downloadPdfFrame(
          {
            state: printState,
            bounds: { x, y, width, height },
            symbols: options.symbols,
            zoom: national ? 1 : zoom,
            selected,
          },
          signal,
        );
        notify("Map PDF downloaded");
      },
    });
  $("share").onclick = async () => {
    syncAddress();
    const href = shareUrl();
    try {
      await navigator.clipboard.writeText(href);
      notify("Link copied with your layer and filters");
    } catch {
      showDialog(
        "Share This View",
        '<label for="copy-link" class="field">Copy this link with your layer and filters</label><input id="copy-link" class="searchinput" readonly>',
      );
      $("copy-link").value = href;
      $("copy-link").select();
    }
  };
  document.addEventListener("click", (e) => {
    const el = e.target.closest("[data-place]");
    if (!el) return;
    inspectPlace(byID.get(el.dataset.place));
  });
  document.addEventListener("keydown", (e) => {
    if (
      e.key === "/" &&
      !dialog.open &&
      !["INPUT", "SELECT", "TEXTAREA"].includes(e.target.tagName)
    ) {
      e.preventDefault();
      search();
    }
  });
  $("zoomin").onclick = () => changeZoom(1.65);
  $("zoomout").onclick = () => changeZoom(1 / 1.65);
  $("fit").onclick = () => {
    zoom = 1;
    tx = ty = 0;
    viewTransform();
  };
  // A wheel zoom can overlap a drag. Resume layout only once both have ended.
  let wheelTimer;
  const updateReferenceMotion = () =>
    referenceMap.setMoving(Boolean(wheelTimer || (drag && ignoreClick)));
  svg.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || !e.isPrimary) return;
    ignoreClick = false;
    const pt = coords(e);
    drag = { id: e.pointerId, x: pt.x, y: pt.y, tx, ty };
  });
  svg.addEventListener("pointermove", (e) => {
    if (drag && e.pointerId === drag.id && zoom > 1) {
      const p = coords(e);
      if (Math.hypot(p.x - drag.x, p.y - drag.y) > 3 || ignoreClick) {
        if (!ignoreClick) {
          svg.setPointerCapture(e.pointerId);
          ignoreClick = true;
          updateReferenceMotion();
        }
        svg.classList.add("dragging");
        tx = drag.tx + p.x - drag.x;
        ty = drag.ty + p.y - drag.y;
        constrain();
        viewTransform(true);
        $("hover").hidden = true;
        return;
      }
    }
    if (e.pointerType === "touch") return;
    const p = byID.get(e.target.dataset.uid);
    const pin = referenceMap?.point(e)?.name;
    if (!p && !pin) {
      $("hover").hidden = true;
      return;
    }
    const tip = $("hover"),
      b = $("mapfield").getBoundingClientRect();
    tip.textContent =
      pin ||
      [
        p.name + ", " + p.state,
        access?.active
          ? "Select for local access"
          : metric()
            ? countyReading(p, state.layer, cutoffFor(state, state.layer))
            : "",
      ]
        .filter(Boolean)
        .join(" · ");
    tip.hidden = false;
    tip.style.left =
      Math.max(
        3,
        Math.min(b.width - tip.offsetWidth - 4, e.clientX - b.left + 12),
      ) + "px";
    tip.style.top =
      Math.max(4, e.clientY - b.top - tip.offsetHeight - 8) + "px";
  });
  const release = (e) => {
    if (!drag || (e.pointerId !== undefined && e.pointerId !== drag.id)) return;
    if (ignoreClick) syncAddress();
    drag = null;
    svg.classList.remove("dragging");
    updateReferenceMotion();
  };
  svg.addEventListener("pointerup", release);
  svg.addEventListener("pointercancel", release);
  svg.addEventListener("lostpointercapture", (e) => {
    if (e.target === svg && !svg.hasPointerCapture(e.pointerId)) release(e);
  });
  window.addEventListener("blur", release);
  svg.addEventListener("pointerleave", () => {
    $("hover").hidden = true;
  });
  svg.addEventListener("click", (e) => {
    if (ignoreClick) {
      ignoreClick = false;
      return;
    }
    const p = byID.get(e.target.dataset.uid);
    if (access?.active) {
      const point = referenceMap?.point(e) ?? access.point(e);
      if (p || point.name) {
        $("hover").hidden = true;
        inspectPlace(p, point);
        return;
      }
    }
    if (p) {
      $("hover").hidden = true;
      inspectPlace(p);
    }
  });
  svg.addEventListener(
    "wheel",
    (e) => {
      if (!e.deltaY) return;
      e.preventDefault();
      const p = coords(e);
      clearTimeout(wheelTimer);
      wheelTimer = setTimeout(() => {
        wheelTimer = undefined;
        updateReferenceMotion();
      }, 180);
      updateReferenceMotion();
      const pixels =
        e.deltaY *
        (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? svg.clientHeight : 1);
      const speed = e.ctrlKey || e.metaKey ? 0.009 : 0.002;
      changeZoom(
        Math.exp(Math.max(-1, Math.min(1, -pixels * speed))),
        p.x,
        p.y,
        true,
      );
    },
    { passive: false },
  );
}

async function init() {
  const [
    g,
    climate,
    cloudyDays,
    rainfall,
    snowfall,
    absoluteHumidity,
    population,
    elevation,
    hazards,
    crime,
    landCover,
  ] = await Promise.all(
    [
      "geography",
      "climate",
      "cloudyDays",
      "rainfall",
      "snowfall",
      "absolute-humidity",
      "population",
      "elevation",
      "hazards",
      "crime",
      "land-cover",
    ].map(async (name) => {
      const path =
        `./data/${name}.json` +
        (name === "climate"
          ? "?v=3"
          : ["cloudyDays", "rainfall"].includes(name)
            ? "?v=2"
            : "");
      const r = await fetch(path);
      if (!r.ok) throw new Error(name + " HTTP " + r.status);
      return r.json();
    }),
  );
  for (const key of landCover.keys) registerCountySource(key, landCover);
  registerCountySource("coldAbsoluteHumidity", absoluteHumidity);
  registerCountySource("hotAbsoluteHumidity", absoluteHumidity);
  registerCountySource("rainfall", rainfall);
  registerCountySource("snowfall", snowfall);
  const states = new Map(g.states.map((s) => [s.id, s]));
  const base = $("basemap");
  svgNode(
    "path",
    {
      d: g.grid,
      fill: "none",
      stroke: "#acc3b3",
      "stroke-width": 0.8,
      "stroke-opacity": 0.57,
    },
    base,
  );
  for (const [name, x, y, rotation] of [
    ["Pacific Ocean", 62, 422, -12],
    ["Atlantic Ocean", 901, 423, -34],
    ["Gulf of Mexico", 646, 567, 0],
  ]) {
    const text = svgNode(
      "text",
      {
        x,
        y,
        class: "ocean",
        transform: "rotate(" + rotation + " " + x + " " + y + ")",
      },
      base,
    );
    text.textContent = name;
  }
  const areas = document.createDocumentFragment();
  for (const c of g.counties) {
    const s = states.get(c.id.slice(0, 2)),
      uid = "c" + c.id,
      el = svgNode("path", { d: c.d, "data-uid": uid }, areas);
    const risk = countyHazards(hazards, c.id);
    for (const [key, rating] of Object.entries(risk.ratings)) {
      if (rating === "Not Applicable") notApplicableLayers.add(key);
    }
    places.push({
      hazardRatings: risk.ratings,
      id: c.id,
      uid,
      name: c.name,
      populationNote: population.aggregations[c.id],
      residents: population.counties[c.id],
      state: s.abbr,
      stateName: s.name,
      el,
      values: {
        ...risk.values,
        ...landscapeValues(landCover, c.id),
        ...climate.counties[c.id],
        ...absoluteHumidity.counties[c.id],
        cloudyDays: cloudyDays.counties[c.id],
        rainfall: rainfall.counties[c.id],
        monthlyRainfall: rainfall.monthlyCounties[c.id],
        monthlyCloudyDays: cloudyDays.monthlyCounties[c.id],
        snowfall: snowfall.counties[c.id],
        populationDensity: residentsPerSquareMile(
          population.counties[c.id],
          population.landAreaM2?.[c.id],
        ),
        violentCrimeRate: crime.counties[c.id],
        homicideRate: crime.homicide[c.id],
        elevation: elevation.counties[c.id],
      },
    });
  }
  $("areas").append(areas);
  $("land-shape").setAttribute("d", g.land);
  const borders = $("borders");
  svgNode("use", { href: "#county-borders", class: "border-casing" }, borders);
  const meshStyle = {
    fill: "none",
    "vector-effect": "non-scaling-stroke",
    "stroke-linejoin": "round",
    "stroke-linecap": "round",
  };
  svgNode(
    "path",
    { id: "county-borders", d: g.countyBorders, ...meshStyle },
    borders,
  );
  svgNode("use", { href: "#state-borders", class: "border-casing" }, borders);
  svgNode("path", { id: "state-borders", d: g.outline, ...meshStyle }, borders);

  const crowded = ["CT", "RI", "DE", "DC", "MD", "MA", "NJ", "NH", "VT"];
  for (const s of g.states) {
    if (crowded.includes(s.abbr)) continue;
    const text = svgNode(
      "text",
      { x: s.xy[0], y: s.xy[1], class: "state-name" },
      $("statelabels"),
    );
    text.textContent = s.abbr;
  }
  byID = new Map(places.map((p) => [p.uid, p]));

  access = new FacilityMap(places, paintLegend);
  referenceMap = new ReferenceMap();
  if (printJob) {
    restoringView = true;
    state = structuredClone(printJob.state);
    selected = printJob.selected;
    zoom = printJob.zoom;
    document.body.classList.add("pdf-render-document");
    const { x, y, width, height } = printJob.bounds;
    mapFit.setAttribute("viewBox", [x, y, width, height].join(" "));
    mapFit.setAttribute("height", "100%");
    svg.classList.toggle("zoomed", zoom > 1);
    styleMapScale();
    highlight();
    refresh();
    await dayLoad.done;
    if (dayLoad.status === "error")
      throw new Error(
        "Monthly day counts could not load. Please retry the export.",
      );
    $("loading").hidden = true;
    const { createMapPdf } = await import(
      new URL(import.meta.mapPdf ?? "./map-pdf.js", import.meta.url).href
    );
    printJob.resolve(
      await createMapPdf({
        getState: () => state,
        getSelected: () => byID.get(selected),
        access,
        referenceMap,
        bounds: printJob.bounds,
        solid: !state.layer,
      }),
    );
    return;
  }

  // Keep the reset view between the controls while zoomed geography can fill the canvas.
  const guide = $("map-guide");
  function fitMapFrame() {
    const rect = guide.getBoundingClientRect();
    mapFit.setAttribute("y", rect.top - svg.getBoundingClientRect().top);
    mapFit.setAttribute("height", rect.height);
    styleMapScale();
    access?.redraw();
  }
  fitMapFrame();
  const resizeMap = new ResizeObserver(fitMapFrame);
  resizeMap.observe(guide);
  resizeMap.observe(document.querySelector(".map-toolbar"));

  bind();
  bindFilters();
  window.addEventListener("popstate", restoreAddress);
  window.addEventListener("hashchange", restoreAddress);
  window.addEventListener("pagehide", () => {
    if (writeTimer !== undefined) syncAddress();
  });
  restoreAddress();
  $("loading").hidden = true;
}
init().catch((err) => {
  if (printJob) {
    printJob.reject(err);
    return;
  }
  console.error(err);
  $("loading").replaceChildren(
    "Home Range could not load the map data. ",
    Object.assign(document.createElement("button"), {
      textContent: "Try Again",
      className: "secondary",
      onclick: () => location.reload(),
    }),
  );
});
