// Survey generation.
//
// Turns the wizard's research question, Study Design, Procedure and Apparatus
// configurations into a structured survey model, then serialises it two ways:
//   • buildSurveyJson(a) — a clean, human-readable JSON of the survey.
//   • buildQsf(a)        — a Qualtrics Survey Format (.qsf) file that imports
//                          directly into Qualtrics (Projects → Create → Import
//                          a QSF file).
//
// Layout (modelled on the lab's CoAX / CoXAM Qualtrics studies):
//   Embedded data     → every field the survey uses is declared first.
//   Assignment        → a balanced randomizer (one branch per between-subjects
//                       group) sets the group's condition, interface URLs and
//                       instance ids as embedded data.
//   Blocks            → follow the Procedure page; when it is empty:
//                       intro → consent → tutorial → screening → training →
//                       testing → post-task → demographics.
//   Trials            → Loop & Merge blocks, one row per trial (counts from the
//                       Study Design). Question JS picks the row's instance and
//                       sets the iframe URL at runtime; test trials hide the AI
//                       prediction and give no feedback.
//   Within-subjects   → Tested with XAI splits testing into with / without
//                       explanation loops; XAI Type / Dataset / XAI Property
//                       give one training + testing segment per level, in a
//                       counterbalanced randomizer.
//   Logging           → messages from the interface (predictionNum:, cf_changes:,
//                       dt_skel:, sim2realAnswer:) and each answer are appended
//                       to the trial_log embedded field as JSON.

import {
  Answers, parseApparatusList, ApparatusEntry, IvEntry, instanceIdsOf, trainingInstanceIdsOf,
  STUDY_UI_ROOT, STUDY_PARAM_DEFAULTS, STUDY_DATASETS, buildStudyUrl, studyNaturalSize, namespaceOf,
  formOf, elementsOf, modelNameFor, instanceRangeFor, localExpMethodOf, sim2realPropertyOf,
  apparatusAppIdFor, hasXaiPropertyIv, participantGroups, ParticipantGroup, withinIvs, ivLevelList,
  trialSplit, hasNoTrainingPhase, parseProcSteps, ProcStep, slugId,
} from "./questions";

/* ----------------------------- Survey model ----------------------------- */

export type SQType = "DB" | "TE" | "MC" | "Timing";

// A display / branch condition: an embedded-data comparison, or a choice of a question.
export type SCond =
  | { field: string; op: "EqualTo" | "NotEqualTo"; value: string }
  | { qid: string; choice: number; op: "Selected" | "NotSelected"; label: string };

export interface SQuestion {
  qid: string;        // Qualtrics question id, e.g. "QID3"
  tag: string;        // data export tag, e.g. "train_noxai"
  type: SQType;
  selector: string;   // Qualtrics selector (TB / SL / ESTB / SAVR / SAHR / PageTimer …)
  subSelector?: string;
  text: string;       // question text (may contain HTML, e.g. the <iframe>)
  choices?: string[]; // for MC; a choice ending "(please specify)" gets a text box
  js?: string;        // question JavaScript
  displayIf?: SCond;
  forceResponse?: boolean;
  pageBreakAfter?: boolean;
  meta?: Record<string, string>; // extra info kept in the JSON export
}

export interface SBlock {
  id: string;         // "BL_2"
  name: string;
  questions: SQuestion[];
  loopRows?: number;  // Loop & Merge: one row per trial
}

export type SFlowEl =
  | { kind: "block"; blockId: string }
  | { kind: "embedded"; fields: [string, string][] }
  | { kind: "randomizer"; subset: number; flow: SFlowEl[] }
  | { kind: "branch"; cond: SCond; flow: SFlowEl[] }
  | { kind: "group"; name: string; flow: SFlowEl[] }
  | { kind: "end" };

export interface Survey {
  name: string;
  blocks: SBlock[];
  flow: SFlowEl[];
  groups: number;     // between-subjects groups participants are spread over
  trials: number;     // trials each participant completes
}

/* ----------------------------- Small helpers ----------------------------- */

function plain(html: string): string {
  return (html || "").replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
}
function esc(s: string): string {
  return (s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function firstLine(s: string): string {
  return (s || "").split("\n").map((l) => l.trim()).find(Boolean) || "";
}
function isCommonGroup(g: string): boolean {
  const t = (g || "").trim().toLowerCase();
  return t === "" || t === "all participants" || t === "all";
}

// Instance ids are filled in per trial at runtime; URLs carry this placeholder.
const ID_TOKEN = "__ID__";

// The interface URL for a given apparatus configuration + instance id.
// training=true renders the trial with feedback visible (see buildStudyUrl).
export function studyUrlForInstance(e: ApparatusEntry, id: string, training = false): string {
  if (e.mode === "own") {
    const u = (e.url || "").trim();
    if (!u) return "";
    if (!id) return u;
    const sep = u.includes("?") ? "&" : "?";
    return `${u}${sep}instanceId=${encodeURIComponent(id)}`;
  }
  const p = { ...STUDY_PARAM_DEFAULTS, ...e.params, instanceId: id, trainingMode: training ? "1" : "0" };
  return buildStudyUrl(STUDY_UI_ROOT, p);
}

/* ----------------------------- Conditions ----------------------------- */

// What one IV level changes about the interface.
interface Override { form?: string; xai?: boolean; appId?: string; property?: string; testXai?: boolean }

const XAI_TYPE_FORMS: Record<string, string> = {
  attribution: "attribution",
  importance: "importance",
  decision_tree: "DT",
  logistic_regression: "LR",
  hybrid: "hybrid", // DT and LR, alternating by trial
};

function datasetAppId(level: string): string {
  const s = slugId(level);
  const d = STUDY_DATASETS.find((x) => x.appId === level || slugId(x.label) === s || s.startsWith(slugId(x.label)));
  return d?.appId || "";
}

function overrideFor(factor: string, level: string): Override | null {
  const s = slugId(level);
  if (factor === "xai_type") {
    if (s === "none") return { xai: false };
    return XAI_TYPE_FORMS[s] ? { form: XAI_TYPE_FORMS[s] } : null;
  }
  if (factor === "dataset") { const appId = datasetAppId(level); return appId ? { appId } : null; }
  if (factor === "xai_property") return { property: level.trim() };
  if (factor === "tested_xai") return { testXai: !s.startsWith("without") };
  return null; // cognitive parameters etc. don't change the survey
}

// Within-subjects IVs that change the interface each participant sees.
const SEGMENT_FACTORS = new Set(["xai_type", "dataset", "xai_property"]);

interface Cell { label: string; overrides: Override[] }

function withinCells(ivs: IvEntry[]): Cell[] {
  let cells: Cell[] = [{ label: "", overrides: [] }];
  for (const iv of ivs) {
    if (!SEGMENT_FACTORS.has(iv.factor)) continue;
    const next: Cell[] = [];
    for (const c of cells) {
      for (const lvl of ivLevelList(iv)) {
        const o = overrideFor(iv.factor, lvl);
        next.push({ label: [c.label, `${iv.label || iv.factor} = ${lvl}`].filter(Boolean).join(" · "), overrides: o ? [...c.overrides, o] : c.overrides });
      }
    }
    cells = next;
  }
  return cells;
}

// The apparatus configured for a group: the entry whose group names exactly
// (or the most of) the group's levels, else the "All participants" entry.
function entryForGroup(entries: ApparatusEntry[], g: ParticipantGroup): ApparatusEntry | undefined {
  if (entries.length <= 1) return entries[0];
  const want = new Set(g.between.map((b) => `${slugId(b.factor)}=${slugId(b.level)}`));
  let best: { e: ApparatusEntry; n: number } | null = null;
  for (const e of entries) {
    if (isCommonGroup(e.group)) continue;
    const segs = e.group.split("·").map((s) => s.trim()).filter(Boolean).map((s) => {
      const i = s.indexOf("=");
      return `${slugId(s.slice(0, Math.max(0, i)))}=${slugId(s.slice(i + 1))}`;
    });
    if (segs.length && segs.every((k) => want.has(k)) && (!best || segs.length > best.n)) best = { e, n: segs.length };
  }
  return best?.e ?? entries.find((e) => isCommonGroup(e.group)) ?? entries[0];
}

// Take the configured ids first, then fill up from the dataset's range,
// never reusing an id this participant already sees (or one reserved for
// another phase).
function pickIds(given: string[], n: number, range: { min: number; max: number }, used: Set<string>, reserved: string[] = []): string[] {
  const out: string[] = [];
  for (const id of given) if (out.length < n && !used.has(id) && !out.includes(id)) out.push(id);
  for (let i = range.min; i <= range.max && out.length < n; i++) {
    const id = String(i);
    if (!used.has(id) && !out.includes(id) && !reserved.includes(id)) out.push(id);
  }
  out.forEach((id) => used.add(id));
  return out;
}

// Everything one (group, segment) needs at runtime, as embedded-data values.
interface CellConfig {
  xaiType: string;
  appId: string;
  model: string;
  expMethod: string;
  trainIds: string[];
  testIds: string[];
  test2Ids: string[]; // without-XAI testing ids when Tested with XAI is within-subjects
  urls: Record<"train_noxai" | "train_xai" | "feedback" | "feedback_noxai" | "test" | "test_noxai" | "tutorial" | "tutorial_basic", string>;
  natural: { w: number; h: number };
}

function cellConfig(
  base: ApparatusEntry,
  overrides: Override[],
  counts: { training: number; testing: number; withXai: number; withoutXai: number; split: boolean },
  used: Set<string>,
): CellConfig {
  const o: Override = Object.assign({}, ...overrides);
  const p: Record<string, string> = { ...STUDY_PARAM_DEFAULTS, ...base.params };
  if (o.appId && base.mode === "ours" && p.appId !== "adult_sim2real") p.appId = o.appId;
  if (o.property) p.expMethod = o.property;
  const hybrid = o.form === "hybrid";
  if (o.form && !hybrid) p.form = o.form;
  if (hybrid) p.form = "DT";
  const forms = hybrid ? ["DT", "LR"] : [formOf(p)];
  const ns = namespaceOf(p);
  const xaiOn = o.xai !== false && elementsOf(p).includes("xai");
  const testXai = o.testXai ?? xaiOn;

  // One URL per page kind; hybrid holds both forms, alternated per trial.
  const url = (opts: { xai: boolean; prediction: boolean; training: boolean; tutorial?: boolean }): string => {
    if (base.mode === "own") {
      const u = (base.url || "").trim();
      return u ? `${u}${u.includes("?") ? "&" : "?"}instanceId=${ID_TOKEN}` : "";
    }
    return forms.map((form) => {
      let els = elementsOf({ ...p, form }).filter((k) => k !== "feedback" && k !== "ground-truth" && k !== "tutorial");
      if (!opts.xai || !xaiOn) els = els.filter((k) => k !== "xai");
      els = els.filter((k) => k !== "prediction");
      if (opts.prediction) els.push("prediction");
      if (opts.tutorial) els.push("tutorial");
      // The LR/DT renderer shows the explanation's own prediction unless told not
      // to — only pages that reveal the AI's answer may show it.
      return buildStudyUrl(STUDY_UI_ROOT, { ...p, form, elements: els.join(",") || "instance", instanceId: ID_TOKEN, trainingMode: opts.training ? "1" : "0", showExplanationPrediction: opts.prediction ? "1" : "0" });
    }).join("||");
  };

  const range = base.mode === "own" ? { min: 0, max: 999 } : instanceRangeFor(p);
  // Ids the researcher configured (not the preview default instance).
  const trainIds = pickIds(trainingInstanceIdsOf(base.params), counts.training, range, used, instanceIdsOf(base.params));
  const allTest = pickIds(instanceIdsOf(base.params), counts.testing, range, used);
  return {
    xaiType: ns === "sim2real" ? sim2realPropertyOf(p) : !xaiOn ? "none" : hybrid ? "hybrid" : formOf(p),
    appId: p.appId || "",
    model: base.mode === "own" ? "" : modelNameFor(p),
    expMethod: ns === "local" ? localExpMethodOf(p) : ns === "sim2real" ? sim2realPropertyOf(p) : "",
    trainIds,
    testIds: counts.split ? allTest.slice(0, counts.withXai) : allTest,
    test2Ids: counts.split ? allTest.slice(counts.withXai) : [],
    urls: {
      train_noxai: url({ xai: false, prediction: false, training: false }),
      train_xai: url({ xai: true, prediction: false, training: false }),
      feedback: url({ xai: true, prediction: true, training: true }),
      feedback_noxai: url({ xai: false, prediction: true, training: true }),
      test: url({ xai: testXai, prediction: false, training: false }),
      test_noxai: url({ xai: false, prediction: false, training: false }),
      tutorial: url({ xai: true, prediction: true, training: false, tutorial: true }),
      tutorial_basic: url({ xai: false, prediction: true, training: false, tutorial: true }),
    },
    natural: studyNaturalSize(base.mode, p),
  };
}

/* ----------------------------- Question JavaScript ----------------------------- */

// Piped-text tokens, kept out of template literals.
const LOOP_ROW = "${lm://Field/1}";
const OPTION1 = "${e://Field/option1}";
const OPTION2 = "${e://Field/option2}";

// Shared runtime, defined once per page: the current trial, the message
// listener for the interface, and the trial_log writer.
const RUNTIME_JS = `  if (!window.__xkLog) {
    window.__xkLog = function(answer, key) {
      var ED = Qualtrics.SurveyEngine, t = window.__xk || {};
      if (key) ED.setEmbeddedData(key, answer);
      var log = [];
      try { log = JSON.parse(ED.getEmbeddedData('trial_log') || '[]'); } catch (e) { log = []; }
      if (window.__xkTrialLog && window.__xkTrialLog.length > log.length) log = window.__xkTrialLog;
      log.push({ segment: t.segment, phase: t.phase, page: t.page, row: t.row, instanceId: t.instanceId, xai: t.xai, variant: t.variant,
        testedXai: t.testedXai, answer: answer, ai: t.ai, ms: Date.now() - (t.t0 || Date.now()), cf: t.cf, dt: t.dt });
      window.__xkTrialLog = log;
      ED.setEmbeddedData('trial_log', JSON.stringify(log));
    };
    window.addEventListener('message', function(ev) {
      var d = typeof ev.data === 'string' ? ev.data : '', t = window.__xk || {};
      if (d.indexOf('predictionNum:') === 0) { t.ai = d.slice(14); Qualtrics.SurveyEngine.setEmbeddedData('ai_prediction', t.ai); }
      else if (d.indexOf('sim2realAnswer:') === 0) t.answer = d.slice(15);
      else if (d.indexOf('cf_changes:') === 0) t.cf = d.slice(11);
      else if (d.indexOf('dt_skel:') === 0) t.dt = d.slice(8);
    });
  }`;

// The iframe question of a trial page: picks the row's instance, sets the URL,
// and records what this page shows. logsItself = the page has no answer
// question (Sim2Real answers inside the interface).
// scheduleField: a comma list of 1/0 per loop row — whether that row is a
// with-XAI trial. It sets fwd_row_xai (page 2's display logic reads it) and,
// with noXaiUrlField, picks the URL without the explanation on 0 rows.
function trialJs(o: { segment: string; phase: string; page: string; idsField: string; urlField: string; xaiField: string; xaiPage: boolean; logsItself?: boolean; feedback?: boolean; scheduleField?: string; noXaiUrlField?: string }): string {
  const feedback = o.feedback
    ? `
  var ai = String(ED.getEmbeddedData('ai_prediction') || '');
  var names = ["${OPTION1}", "${OPTION2}"];
  var said = function(label, v) {
    v = v == null ? '' : String(v);
    if (v === '') return '';
    return '<p>' + label + ' you predicted <u>' + (names[+v] || v) + '</u> (' + (v === ai ? 'correct' : 'wrong') + ').</p>';
  };
  var box = qc.querySelector('.xk-feedback');
  if (box) box.innerHTML = said('Without the explanation,', ED.getEmbeddedData('pred_noxai')) + said('With the explanation,', ED.getEmbeddedData('pred_xai')) + (ai !== '' ? '<p>The AI predicted <u>' + (names[+ai] || ai) + '</u>.</p>' : '');`
    : "";
  const unload = o.logsItself
    ? `

Qualtrics.SurveyEngine.addOnUnload(function() {
  if (window.__xkLog) window.__xkLog(window.__xk && window.__xk.answer);
});`
    : "";
  return `Qualtrics.SurveyEngine.addOnload(function() {
${RUNTIME_JS}
  var ED = Qualtrics.SurveyEngine, qc = this.getQuestionContainer();
  var row = parseInt("${LOOP_ROW}", 10) || 1;
  var ids = String(ED.getEmbeddedData('${o.idsField}') || '').split(',').filter(function(s) { return s !== ''; });
  var id = ids.length ? ids[(row - 1) % ids.length] : String(row - 1);
${o.scheduleField
    ? `  var on = String(ED.getEmbeddedData('${o.scheduleField}') || '').split(',')[row - 1] !== '0' && ED.getEmbeddedData('${o.xaiField}') !== 'none';
  ED.setEmbeddedData('fwd_row_xai', on ? '1' : '0');`
    : `  var on = true;`}
  var urls = String(ED.getEmbeddedData(${o.noXaiUrlField ? `on ? '${o.urlField}' : '${o.noXaiUrlField}'` : `'${o.urlField}'`}) || '').split('||');
  var variant = (row - 1) % urls.length;
  var url = urls[variant].split('${ID_TOKEN}').join(encodeURIComponent(id));
  var f = qc.querySelector('iframe');
  if (f && url) f.src = url;
  var n = qc.querySelectorAll('.xk-row');
  for (var i = 0; i < n.length; i++) n[i].textContent = row;
  var xai = ${o.xaiPage ? "on && ED.getEmbeddedData('" + o.xaiField + "') !== 'none' ? 1 : 0" : "0"};
  window.__xk = { segment: '${o.segment}', phase: '${o.phase}', page: '${o.page}', row: row, instanceId: id, xai: xai, testedXai: ${o.scheduleField ? "on ? 1 : 0" : "undefined"}, variant: urls.length > 1 ? variant : undefined, t0: Date.now() };
  ED.setEmbeddedData('current_instance', id);${feedback}
});${unload}`;
}

// The prediction question: stores the answer (0 = option1, 1 = option2) and logs the trial.
function answerJs(key: string, clear?: string): string {
  return `Qualtrics.SurveyEngine.addOnUnload(function() {
  var c = this.getSelectedChoices();
  var v = c.length ? String(parseInt(c[0], 10) - 1) : '';
  if (window.__xkLog) window.__xkLog(v, '${key}');${clear ? `\n  Qualtrics.SurveyEngine.setEmbeddedData('${clear}', '');` : ""}
});`;
}

/* ----------------------------- Default texts ----------------------------- */

const FORM_TUTORIAL: Record<string, string> = {
  attribution: "<p><strong>Feature attribution.</strong> Bars show how much, and in which direction, each attribute pushed the AI towards its prediction for this case.</p>",
  importance: "<p><strong>Feature importance.</strong> Bars show how important each attribute is to the AI's predictions overall.</p>",
  LR: "<p><strong>Logistic regression weights.</strong> Each attribute has a weight; the weighted sum of the attribute values decides the prediction.</p>",
  DT: "<p><strong>Decision tree.</strong> Follow the rules from the top of the tree, based on the case's attribute values, to reach the prediction.</p>",
  hybrid: "<p><strong>Decision tree or logistic regression.</strong> Each case shows either a decision tree (follow its rules to the prediction) or logistic regression weights (the weighted sum decides the prediction).</p>",
};

const DEMOGRAPHICS: { text: string; choices?: string[] }[] = [
  { text: "Age" },
  { text: "Gender", choices: ["Male", "Female", "Other (please specify)"] },
  { text: "What is the highest degree or level of education you have completed?", choices: ["Less than high school degree", "High school degree or equivalent (e.g., GED)", "Some college but no degree", "Associate degree", "Bachelor degree", "Graduate degree"] },
  { text: "What is your ethnicity?", choices: ["White", "Hispanic or Latino", "Black or African American", "Native American or American Indian", "Asian or Pacific Islander", "Other (please specify)"] },
  { text: "What is your current employment status?", choices: ["Employed", "Not employed", "Student", "Homemaker", "Retired", "Disabled", "Other (please specify)"] },
  { text: "What industry or field are you currently working/studying in (e.g., healthcare, computing, education)?" },
];

// The Procedure step a title stands for.
type StepKind = "intro" | "training" | "main" | "post" | "demographics" | "break" | "debrief" | "custom";
function stepKind(title: string): StepKind {
  const t = (title || "").toLowerCase();
  if (/consent|welcome|intro/.test(t)) return "intro";
  if (/demographic/.test(t)) return "demographics";
  if (/training|practice|tutorial/.test(t)) return "training";
  if (/main task|testing|\btest\b|main/.test(t)) return "main";
  if (/post|questionnaire|survey/.test(t)) return "post";
  if (/break/.test(t)) return "break";
  if (/debrief/.test(t)) return "debrief";
  return "custom";
}
const DEFAULT_STEPS: ProcStep[] = [
  { title: "Welcome & consent" }, { title: "Training / practice" }, { title: "Main task" },
  { title: "Post-task questionnaire" }, { title: "Demographics questionnaire" },
];
function stepExtras(s: ProcStep): string {
  return [
    (s.note || "").trim() ? `<p>${esc(s.note!.trim())}</p>` : "",
    (s.link || "").trim() ? `<p><a href="${esc(s.link!.trim())}" target="_blank" rel="noopener">${esc(s.link!.trim())}</a></p>` : "",
    s.attachment ? `<p><em>(Attached file: ${esc(s.attachment)} — paste or upload its content here.)</em></p>` : "",
  ].join("");
}

/* ----------------------------- Build the survey ----------------------------- */

export function buildSurvey(a: Answers): Survey {
  const name = firstLine(a.rq) ? `XAI Study — ${firstLine(a.rq).slice(0, 60)}` : "XAI Study";

  // ---- Conditions ----
  let entries = parseApparatusList(a).filter((e) => (e.mode === "own" ? /^https?:\/\//i.test((e.url || "").trim()) : true));
  if (!entries.length) {
    const e: ApparatusEntry = { id: "default", label: "", group: "All participants", mode: "ours", params: {}, url: "" };
    entries = [{ ...e, params: { appId: apparatusAppIdFor(a, e) } }];
  }
  const groups = participantGroups(a);
  const within = withinIvs(a);
  const cells = withinCells(within);
  const K = cells.length;
  const sfx = (k: number) => (K > 1 ? `_${k + 1}` : "");
  const split = trialSplit(a);
  // CoXAM-style designs: no training phase; every trial is a forward-simulation
  // trial with feedback (estimate without, then with the explanation, then the AI's answer).
  const forward = hasNoTrainingPhase(a);
  const testedWithin = !forward && within.some((iv) => iv.factor === "tested_xai") && split.testing > 1;
  const counts = {
    training: split.training,
    testing: split.testing,
    withXai: testedWithin ? Math.ceil(split.testing / 2) : split.testing,
    withoutXai: testedWithin ? Math.floor(split.testing / 2) : 0,
    split: testedWithin,
  };
  // configs[g][k] — group g in segment k.
  const configs: CellConfig[][] = groups.map((g) => {
    const base = entryForGroup(entries, g)!;
    const between = g.between.map((b) => {
      const iv = parseIvEntryByLabel(a, b.factor);
      return iv ? overrideFor(iv.factor, b.level) : null;
    }).filter((x): x is Override => !!x);
    const used = new Set<string>();
    return cells.map((c) => cellConfig(base, [...between, ...c.overrides], counts, used));
  });
  // Sim2Real collects the answer inside the interface.
  const sim2real = hasXaiPropertyIv(a) || configs.every((row) => row.every((c) => c.urls.test.includes("/sim2real/")));
  const natural = configs[0][0].natural;

  // ---- id / tag counters ----
  let qc = 0;
  const tags = new Set<string>();
  const nextQ = (tag?: string): { qid: string; tag: string } => {
    qc += 1;
    let t = tag || `Q${qc}`;
    if (tags.has(t)) { let i = 2; while (tags.has(`${t}_${i}`)) i++; t = `${t}_${i}`; }
    tags.add(t);
    return { qid: `QID${qc}`, tag: t };
  };
  let bc = 1; // blocks start at BL_2
  const blocks: SBlock[] = [];
  const mkBlock = (nm: string, questions: SQuestion[], loopRows?: number): SBlock => {
    const b: SBlock = { id: `BL_${(bc += 1)}`, name: nm, questions, ...(loopRows ? { loopRows } : {}) };
    blocks.push(b);
    return b;
  };
  const blockEl = (b: SBlock): SFlowEl => ({ kind: "block", blockId: b.id });
  const q =(type: SQType, selector: string, text: string, extra: Partial<SQuestion> = {}): SQuestion => {
    const { tag, ...rest } = extra;
    return { ...nextQ(tag), type, selector, text, ...rest };
  };
  const text = (html: string, extra: Partial<SQuestion> = {}) => q("DB", "TB", html, extra);
  const mc = (html: string, choices: string[], extra: Partial<SQuestion> = {}) => q("MC", "SAVR", html, { subSelector: "TX", choices, ...extra });
  const timer = (tag: string, extra: Partial<SQuestion> = {}) => q("Timing", "PageTimer", "Timing", { tag, ...extra });
  const iframe = () =>
    `<div style="width:100%;overflow:hidden;"><iframe src="" data-natural-width="${natural.w}" data-natural-height="${natural.h}" style="width:100%;height:700px;border:1px solid #ccc;" allow="fullscreen"></iframe></div>`;

  // ---- Embedded data: declarations, then the balanced assignment ----
  const cellFields = (k: number, c: CellConfig): [string, string][] => {
    const s = sfx(k);
    return [
      [`xaiType${s}`, c.xaiType], [`appId${s}`, c.appId], [`model${s}`, c.model], [`expMethod${s}`, c.expMethod],
      [`train_ids${s}`, c.trainIds.join(",")], [`test_ids${s}`, c.testIds.join(",")],
      ...(counts.split ? [[`test_noxai_ids${s}`, c.test2Ids.join(",")] as [string, string]] : []),
      [`url_tutorial_basic${s}`, c.urls.tutorial_basic], [`url_tutorial${s}`, c.urls.tutorial],
      [`url_train_noxai${s}`, c.urls.train_noxai], [`url_train_xai${s}`, c.urls.train_xai], [`url_feedback${s}`, c.urls.feedback],
      ...(forward ? [[`url_feedback_noxai${s}`, c.urls.feedback_noxai] as [string, string]] : []),
      [`url_test${s}`, c.urls.test], ...(counts.split ? [[`url_test_noxai${s}`, c.urls.test_noxai] as [string, string]] : []),
    ];
  };
  const betweenFields = (g: ParticipantGroup): [string, string][] => [
    ["condition", g.label],
    ...g.between.map((b) => [slugId(b.factor) || "iv", b.level] as [string, string]),
  ];
  const assignments: [string, string][][] = groups.map((g, gi) => [
    ...betweenFields(g),
    ...configs[gi].flatMap((c, k) => cellFields(k, c)),
  ]);
  const declared: [string, string][] = [];
  const seen = new Set<string>();
  for (const [f] of assignments.flat()) if (!seen.has(f)) { seen.add(f); declared.push([f, ""]); }
  declared.push(
    ["option1", "Type 1"], ["option2", "Type 2"],
    ["numTrain", String(counts.training)], ["numTest", String(counts.testing)],
    ["current_instance", ""], ["ai_prediction", ""], ["pred_noxai", ""], ["pred_xai", ""], ["pred_test", ""],
    ...(forward ? [["fwd_row_xai", ""] as [string, string], ...cells.map((_, k) => [`fwd_schedule${sfx(k)}`, ""] as [string, string])] : []),
    ["trial_log", "[]"],
  );
  const flow: SFlowEl[] = [{ kind: "embedded", fields: declared }];
  if (groups.length > 1) {
    flow.push({ kind: "randomizer", subset: 1, flow: assignments.map((fields) => ({ kind: "embedded", fields }) as SFlowEl) });
  } else {
    flow.push({ kind: "embedded", fields: assignments[0] });
  }

  // ---- Blocks ----
  const rq = (a.rq || "").trim();

  function introFlow(s: ProcStep): SFlowEl[] {
    const intro = mkBlock("Introduction", [
      text(
        `<h2>Welcome</h2>` +
          `<p>Thank you for your interest in this research study. In this session you will look at an AI system's predictions and explanations, and answer questions about them.</p>` +
          (rq ? `<p><strong>About this study:</strong> ${esc(rq).replace(/\n+/g, "<br>")}</p>` : "") +
          `<p>Your participation is voluntary and your responses are kept anonymous. You may stop at any time without penalty.</p>` +
          stepExtras(s),
        { tag: "intro" },
      ),
    ]);
    const consentQ = mc(
      `<strong>Consent.</strong> I have read the information above and I agree to take part in this study.`,
      ["I agree to take part", "I do not agree"],
      { tag: "consent", forceResponse: true },
    );
    const consent = mkBlock("Consent", [consentQ]);
    return [
      blockEl(intro), blockEl(consent),
      { kind: "branch", cond: { qid: consentQ.qid, choice: 2, op: "Selected", label: "I do not agree" }, flow: [{ kind: "end" }] },
    ];
  }

  function basicTutorialFlow(): SFlowEl[] {
    const t = mkBlock("Tutorial: Basic Interface", [
      text(
        `<h3>How the study works</h3>` +
          `<p>Each case shows the attribute values of one data instance. Your task is to estimate what the AI system predicts for it, as <strong>${OPTION1}</strong> or <strong>${OPTION2}</strong>.</p>` +
          (forward ? `<p>For each of the ${counts.testing} case${counts.testing === 1 ? "" : "s"} you will estimate the AI's prediction without the explanation, on some cases re-estimate it with the explanation, and then see the AI's answer.</p>` : "") +
          (counts.training ? `<p>You will first practise on ${counts.training} training case${counts.training === 1 ? "" : "s"} with feedback, then answer ${counts.testing} testing case${counts.testing === 1 ? "" : "s"} without feedback.</p>` : "") +
          `<p>Below is an example of the interface.</p>` + iframe(),
        { tag: "tutorial_basic", js: trialJs({ segment: "", phase: "tutorial", page: "basic", idsField: `train_ids${sfx(0)}`, urlField: `url_tutorial_basic${sfx(0)}`, xaiField: `xaiType${sfx(0)}`, xaiPage: false }) },
      ),
    ]);
    return [blockEl(t)];
  }

  // Tutorial for each explanation type segment k can show; a branch per type
  // when groups see different types.
  function xaiTutorialFlow(k: number): SFlowEl[] {
    const s = sfx(k);
    const types = Array.from(new Set(configs.map((row) => row[k].xaiType))).filter((t) => t !== "none");
    const one = (type: string): SBlock => mkBlock(`Tutorial: ${EXPLAIN_LABEL[type] || type}${K > 1 ? ` (${cells[k].label})` : ""}`, [
      text(
        `<h3>The explanation</h3>` + (FORM_TUTORIAL[type] || `<p><strong>${esc(type)}.</strong> Read the explanation shown with each case.</p>`) +
          `<p>Below is an example case with its explanation.</p>` + iframe(),
        { tag: `tutorial_${slugId(type)}${s}`, js: trialJs({ segment: String(k + 1), phase: "tutorial", page: "xai", idsField: `train_ids${s}`, urlField: `url_tutorial${s}`, xaiField: `xaiType${s}`, xaiPage: true }) },
      ),
    ]);
    if (types.length <= 1) return types.map((t) => blockEl(one(t)));
    return types.map((t) => ({ kind: "branch", cond: { field: `xaiType${s}`, op: "EqualTo", value: t }, flow: [blockEl(one(t))] }) as SFlowEl);
  }

  function screeningFlow(): SFlowEl[] {
    const b = mkBlock("Screening", [
      text(
        `<h3>Screening</h3>` +
          `<p><em>Add your comprehension or attention-check questions here. To screen participants out, add a Branch after this block in the Survey Flow that ends the survey when an answer is wrong.</em></p>`,
        { tag: "screening" },
      ),
    ]);
    return [blockEl(b)];
  }

  // One trial page: the interface, the prediction (unless the interface asks
  // it), and a page timer.
  function trialPage(o: {
    title: string; prompt: string; segment: string; phase: string; page: string;
    idsField: string; urlField: string; xaiField: string; xaiPage: boolean;
    tag: string; answerKey: string; clear?: string; displayIf?: SCond; scheduleField?: string;
  }): SQuestion[] {
    const qs: SQuestion[] = [
      text(`<h3>${o.title}</h3>` + iframe(), {
        tag: o.tag, displayIf: o.displayIf,
        js: trialJs({ segment: o.segment, phase: o.phase, page: o.page, idsField: o.idsField, urlField: o.urlField, xaiField: o.xaiField, xaiPage: o.xaiPage, logsItself: sim2real, scheduleField: o.scheduleField }),
      }),
    ];
    if (!sim2real) {
      qs.push(q("MC", "SAHR", o.prompt, { tag: `${o.tag}_predict`, subSelector: "TX", choices: [OPTION1, OPTION2], forceResponse: true, displayIf: o.displayIf, js: answerJs(o.answerKey, o.clear) }));
    }
    qs.push(timer(`${o.tag}_time`, { displayIf: o.displayIf, pageBreakAfter: true }));
    return qs;
  }

  // A trial with feedback: estimate without the explanation, re-estimate with
  // it (skipped for the None condition), then the AI's answer.
  // With scheduleField (CoXAM forward session), rows marked 0 are without-XAI
  // trials: page 2 is skipped and the feedback hides the explanation.
  function feedbackTrialPages(k: number, o: { phase: string; caseLabel: string; n: number; idsField: string; tag: string; scheduleField?: string }): SQuestion[] {
    const s = sfx(k);
    const common = { segment: String(k + 1), phase: o.phase, idsField: o.idsField, xaiField: `xaiType${s}`, scheduleField: o.scheduleField };
    const page2If: SCond = o.scheduleField ? { field: "fwd_row_xai", op: "EqualTo", value: "1" } : { field: `xaiType${s}`, op: "NotEqualTo", value: "none" };
    const title = `${o.caseLabel} <span class="xk-row"></span> of ${o.n}`;
    if (sim2real) return trialPage({ ...common, title, prompt: "", page: "trial", urlField: `url_feedback${s}`, xaiPage: true, tag: `${o.tag}${s}`, answerKey: "pred_xai" });
    return [
      ...trialPage({ ...common, title: `${title}: No Explanation`, prompt: "Estimate the AI system's prediction", page: "noxai", urlField: `url_train_noxai${s}`, xaiPage: false, tag: `${o.tag}_noxai${s}`, answerKey: "pred_noxai", clear: "pred_xai" }),
      ...trialPage({ ...common, title: `${title}: With Explanation`, prompt: "Re-estimate the AI system's prediction using the explanation", page: "xai", urlField: `url_train_xai${s}`, xaiPage: true, tag: `${o.tag}_xai${s}`, answerKey: "pred_xai", displayIf: page2If }),
      text(`<h3>${title}: Review the Correct Answer</h3><div class="xk-feedback"></div>` + iframe(), {
        tag: `${o.tag}_feedback${s}`,
        js: trialJs({ ...common, page: "feedback", urlField: `url_feedback${s}`, noXaiUrlField: o.scheduleField ? `url_feedback_noxai${s}` : undefined, xaiPage: true, feedback: true }),
      }),
      timer(`${o.tag}_feedback${s}_time`),
    ];
  }

  function trainingFlow(k: number): SFlowEl[] {
    if (!counts.training) return [];
    const s = sfx(k), lbl = K > 1 ? ` (${cells[k].label})` : "";
    const intro = mkBlock(`Training Introduction${lbl}`, [
      text(`<h3>Training session</h3><p>You will see ${counts.training} case${counts.training === 1 ? "" : "s"}. After each one you will get feedback on whether your estimate matched the AI. Use it to learn how the AI decides.</p>`, { tag: `train_intro${s}` }),
    ]);
    const qs = feedbackTrialPages(k, { phase: "training", caseLabel: "Training case", n: counts.training, idsField: `train_ids${s}`, tag: "train" });
    const loop = mkBlock(`Training Session${lbl}`, qs, counts.training);
    return [blockEl(intro), blockEl(loop)];
  }

  // CoXAM-style forward session: every trial gives feedback, no separate testing.
  function forwardFlow(k: number): SFlowEl[] {
    if (!counts.testing) return [];
    const s = sfx(k), lbl = K > 1 ? ` (${cells[k].label})` : "";
    const n = counts.testing, sched = `fwd_schedule${s}`;
    // Half the rows (rounded up) are with-XAI trials, shuffled per participant,
    // as in the summative study CoXAM was fitted on.
    const scheduleJs = `Qualtrics.SurveyEngine.addOnload(function() {
  var n = ${n}, a = [];
  for (var i = 0; i < n; i++) a.push(i < Math.ceil(n / 2) ? 1 : 0);
  for (var j = n - 1; j > 0; j--) { var r = Math.floor(Math.random() * (j + 1)), t = a[j]; a[j] = a[r]; a[r] = t; }
  Qualtrics.SurveyEngine.setEmbeddedData('${sched}', a.join(','));
});`;
    const intro = mkBlock(`Forward Session Introduction${lbl}`, [
      text(`<h3>Forward simulation session</h3><p>You will see ${n} case${n === 1 ? "" : "s"}. For each, estimate the AI's prediction first without the explanation; on some cases you will then see the explanation and can re-estimate. You will then see the AI's answer. Use it to learn how the AI decides.</p>`, { tag: `fwd_intro${s}`, js: scheduleJs }),
    ]);
    const qs = feedbackTrialPages(k, { phase: "forward", caseLabel: "Case", n, idsField: `test_ids${s}`, tag: "fwd", scheduleField: sched });
    const loop = mkBlock(`Forward Session${lbl}`, qs, counts.testing);
    return [blockEl(intro), blockEl(loop)];
  }

  function testingFlow(k: number): SFlowEl[] {
    if (forward) return forwardFlow(k);
    if (!counts.testing) return [];
    const s = sfx(k), seg = String(k + 1), lbl = K > 1 ? ` (${cells[k].label})` : "";
    const intro = mkBlock(`Testing Introduction${lbl}`, [
      text(`<h3>Testing session</h3><p>You will see ${counts.testing} case${counts.testing === 1 ? "" : "s"}. No feedback will be given and the AI's prediction is hidden. Estimate what the AI predicts for each.</p>`, { tag: `test_intro${s}` }),
    ]);
    const loopBlock = (nm: string, n: number, idsField: string, urlField: string, xaiPage: boolean, tag: string) =>
      mkBlock(nm, trialPage({
        title: `Testing case <span class="xk-row"></span> of ${n}`, prompt: "Estimate the AI system's prediction",
        segment: seg, phase: "testing", page: xaiPage ? "test_xai" : "test_noxai", idsField, urlField, xaiField: `xaiType${s}`, xaiPage, tag, answerKey: "pred_test",
      }), n);
    if (!counts.split) {
      return [blockEl(intro), blockEl(loopBlock(`Testing Session${lbl}`, counts.testing, `test_ids${s}`, `url_test${s}`, true, `test${s}`))];
    }
    const withB = loopBlock(`Testing Session — With Explanation${lbl}`, counts.withXai, `test_ids${s}`, `url_test${s}`, true, `test_xai${s}`);
    const withoutB = loopBlock(`Testing Session — Without Explanation${lbl}`, counts.withoutXai, `test_noxai_ids${s}`, `url_test_noxai${s}`, false, `test_noxai${s}`);
    return [blockEl(intro), { kind: "randomizer", subset: 2, flow: [blockEl(withB), blockEl(withoutB)] }];
  }

  function postTaskFlow(s: ProcStep): SFlowEl[] {
    const anyXai = configs.some((row) => row.some((c) => c.xaiType !== "none"));
    const qs: SQuestion[] = [
      text(`<h3>Questions on your method</h3><p>There are no right or wrong answers. Please describe honestly how you made your estimates.</p>` + stepExtras(s), { tag: "post_intro" }),
    ];
    if (anyXai) {
      qs.push(q("TE", "ESTB", "How did you use the explanation to estimate the AI's prediction? Mention specific attributes and how their values affected your estimate.", {
        tag: "method_with_xai", forceResponse: true, ...(K === 1 ? { displayIf: { field: "xaiType", op: "NotEqualTo", value: "none" } as SCond } : {}),
      }));
    }
    qs.push(q("TE", "ESTB", "How did you estimate the AI's prediction without the explanation?", { tag: "method_without_xai", forceResponse: true }));
    return [blockEl(mkBlock("Post-task Questions", qs))];
  }

  function demographicsFlow(s: ProcStep): SFlowEl[] {
    const qs: SQuestion[] = [text(`<h3>Demographic Questions</h3>` + stepExtras(s), { tag: "demo_intro" })];
    DEMOGRAPHICS.forEach((d, i) => qs.push(d.choices ? mc(d.text, d.choices, { tag: `demo_${i + 1}` }) : q("TE", "SL", d.text, { tag: `demo_${i + 1}` })));
    return [blockEl(mkBlock("Demographic Questions", qs))];
  }

  function textStepFlow(title: string, body: string, s: ProcStep): SFlowEl[] {
    return [blockEl(mkBlock(s.title || title, [text(`<h3>${esc(s.title || title)}</h3>${body}` + stepExtras(s), { tag: slugId(s.title || title) || undefined })]))];
  }

  // ---- Flow: the Procedure page's order, or the default one ----
  const steps = parseProcSteps(a.proc_steps).filter((s) => (s.title || "").trim());
  const done = { tutorials: false, training: false, testing: false };
  const segmentFlow = (k: number, withTutorials: boolean): SFlowEl[] => [
    ...(withTutorials ? xaiTutorialFlow(k) : []),
    ...trainingFlow(k),
    ...testingFlow(k),
  ];
  function tutorialsFlow(): SFlowEl[] {
    done.tutorials = true;
    return [...basicTutorialFlow(), ...(K === 1 ? xaiTutorialFlow(0) : []), ...screeningFlow()];
  }
  function trialsFlow(upTo: "training" | "testing"): SFlowEl[] {
    const out: SFlowEl[] = [];
    if (!done.tutorials) out.push(...tutorialsFlow());
    if (K > 1) {
      // Each segment (one within-subjects level) as a group, in random order.
      if (!done.training) {
        out.push({ kind: "randomizer", subset: K, flow: cells.map((c, k) => ({ kind: "group", name: c.label, flow: segmentFlow(k, true) }) as SFlowEl) });
        done.training = done.testing = true;
      }
      return out;
    }
    if (!done.training) { out.push(...trainingFlow(0)); done.training = true; }
    if (upTo === "testing" && !done.testing) { out.push(...testingFlow(0)); done.testing = true; }
    return out;
  }
  for (const s of steps.length ? steps : DEFAULT_STEPS) {
    const kind = stepKind(s.title);
    if (kind === "intro") flow.push(...introFlow(s));
    else if (kind === "training") flow.push(...trialsFlow("training"));
    else if (kind === "main") flow.push(...trialsFlow("testing"));
    else if (kind === "post") flow.push(...postTaskFlow(s));
    else if (kind === "demographics") flow.push(...demographicsFlow(s));
    else if (kind === "break") flow.push(...textStepFlow("Break", "<p>Take a short break. Click next when you are ready to continue.</p>", s));
    else if (kind === "debrief") flow.push(...textStepFlow("Debrief", "<p>Thank you for taking part. This study looked at how people understand AI predictions and explanations.</p>", s));
    else flow.push(...textStepFlow(s.title, "", s));
  }
  if (!done.testing) flow.push(...trialsFlow("testing"));

  return { name, blocks, flow, groups: groups.length, trials: K * (counts.training + counts.testing) };
}

const EXPLAIN_LABEL: Record<string, string> = {
  attribution: "Feature Attribution", importance: "Feature Importance", LR: "Logistic Regression", DT: "Decision Tree", hybrid: "Decision Tree and Logistic Regression",
};

// The IV entry a participant group's factor name refers to.
function parseIvEntryByLabel(a: Answers, label: string): IvEntry | undefined {
  try {
    const arr = JSON.parse(a.sd_ivs || "[]") as IvEntry[];
    return Array.isArray(arr) ? arr.find((e) => (e.label || "IV") === label) : undefined;
  } catch { return undefined; }
}

/* ----------------------------- JSON export ----------------------------- */

export function buildSurveyJson(a: Answers): string {
  const s = buildSurvey(a);
  const obj = {
    format: "xaikit-survey/2",
    name: s.name,
    generatedFrom: "research question, study design, procedure and apparatus",
    groups: s.groups,
    trialsPerParticipant: s.trials,
    blocks: s.blocks.map((b) => ({
      id: b.id,
      name: b.name,
      ...(b.loopRows ? { loopRows: b.loopRows } : {}),
      questions: b.questions.map((q) => ({
        id: q.qid,
        exportTag: q.tag,
        type: q.type,
        text: q.text,
        ...(q.choices ? { choices: q.choices } : {}),
        ...(q.displayIf ? { displayIf: q.displayIf } : {}),
        ...(q.meta ? { meta: q.meta } : {}),
      })),
    })),
    flow: s.flow,
  };
  return JSON.stringify(obj, null, 2);
}

/* ----------------------------- QSF export ----------------------------- */

function rid(prefix: string): string {
  const chars = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  let s = "";
  for (let i = 0; i < 15; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return prefix + s;
}
function timestamp(): string {
  // "YYYY-MM-DD HH:MM:SS" in local time (format Qualtrics expects).
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// Qualtrics per-question JS: scale any natural-size iframe down to the question
// column width so the full interface is visible (the embedded pages are wider
// than the survey column and do not scroll internally).
const IFRAME_FIT_JS = `Qualtrics.SurveyEngine.addOnload(function() {
  var qc = this.getQuestionContainer();
  var frames = qc.querySelectorAll('iframe[data-natural-width]');
  for (var i = 0; i < frames.length; i++) {
    (function(f) {
      var nw = parseInt(f.getAttribute('data-natural-width'), 10) || 1280;
      var nh = parseInt(f.getAttribute('data-natural-height'), 10) || 900;
      var wrap = f.parentElement;
      function fit() {
        var w = wrap.clientWidth || qc.clientWidth || nw;
        var s = Math.min(1, w / nw);
        f.style.width = nw + 'px';
        f.style.height = nh + 'px';
        f.style.transform = 'scale(' + s + ')';
        f.style.webkitTransform = 'scale(' + s + ')';
        f.style.transformOrigin = '0 0';
        f.style.webkitTransformOrigin = '0 0';
        wrap.style.height = Math.ceil(nh * s) + 'px';
        wrap.style.overflow = 'hidden';
      }
      fit();
      window.addEventListener('resize', fit);
    })(frames[i]);
  }
});`;

function logicPayload(c: SCond): any {
  if ("field" in c) {
    const opDesc = c.op === "EqualTo" ? "Is Equal to" : "Is Not Equal to";
    return {
      LogicType: "EmbeddedField", LeftOperand: c.field, Operator: c.op, RightOperand: c.value, _HiddenExpression: false, Type: "Expression",
      Description: `<span class="ConjDesc">If</span> <span class="LeftOpDesc">${esc(c.field)}</span> <span class="OpDesc">${opDesc}</span> <span class="RightOpDesc"> ${esc(c.value)} </span>`,
    };
  }
  const loc = `q://${c.qid}/SelectableChoice/${c.choice}`;
  return {
    LogicType: "Question", QuestionID: c.qid, QuestionIsInLoop: "no", ChoiceLocator: loc, Operator: c.op, QuestionIDFromLocator: c.qid, LeftOperand: loc, Type: "Expression",
    Description: `<span class="ConjDesc">If</span> <span class="LeftOpDesc">${esc(c.label)}</span> <span class="OpDesc">Is ${c.op === "Selected" ? "Selected" : "Not Selected"}</span> `,
  };
}
function booleanExpression(c: SCond, inPage?: boolean): any {
  return { "0": { "0": logicPayload(c), Type: "If" }, Type: "BooleanExpression", ...(inPage !== undefined ? { inPage } : {}) };
}

function questionPayload(q: SQuestion): any {
  const base: any = {
    QuestionID: q.qid,
    DataExportTag: q.tag,
    QuestionType: q.type,
    Selector: q.selector,
    Configuration: { QuestionDescriptionOption: "UseText" },
    QuestionDescription: plain(q.text).slice(0, 100) || q.tag,
    QuestionText: q.text,
    QuestionText_Unsafe: q.text,
    DataVisibility: { Private: false, Hidden: false },
    Language: [],
    ...(q.displayIf ? { DisplayLogic: booleanExpression(q.displayIf, false) } : {}),
  };
  const hasFit = /<iframe[^>]*data-natural-width/.test(q.text);
  const js = [hasFit ? IFRAME_FIT_JS : "", q.js || ""].filter(Boolean).join("\n\n");
  if (js) base.QuestionJS = js;
  const force = q.forceResponse ? "ON" : "OFF";
  if (q.type === "DB") {
    return { ...base, Selector: "TB", ChoiceOrder: [], Validation: { Settings: { Type: "None" } }, NextChoiceId: 1, NextAnswerId: 1 };
  }
  if (q.type === "Timing") {
    return {
      ...base,
      Configuration: { QuestionDescriptionOption: "UseText", MinSeconds: "0", MaxSeconds: "0" },
      Choices: { "1": { Display: "First Click" }, "2": { Display: "Last Click" }, "3": { Display: "Page Submit" }, "4": { Display: "Click Count" } },
      DefaultChoices: false, GradingData: [], NextChoiceId: 5, NextAnswerId: 1,
    };
  }
  if (q.type === "TE") {
    return {
      ...base,
      Selector: q.selector || "SL",
      Validation: { Settings: { ForceResponse: force, ForceResponseType: "ON", Type: "None" } },
      SearchSource: { AllowFreeResponse: "false" },
      NextChoiceId: 4,
      NextAnswerId: 1,
    };
  }
  // MC
  const choices: Record<string, any> = {};
  const order: string[] = [];
  (q.choices || []).forEach((c, i) => {
    const k = String(i + 1);
    choices[k] = /\(please specify\)\s*$/i.test(c) ? { Display: c, TextEntry: "true" } : { Display: c };
    order.push(k);
  });
  return {
    ...base,
    SubSelector: q.subSelector || "TX",
    Choices: choices,
    ChoiceOrder: order,
    Validation: { Settings: { ForceResponse: force, ForceResponseType: "ON", Type: "None" } },
    NextChoiceId: (q.choices || []).length + 1,
    NextAnswerId: 1,
  };
}

function surveyOptions(title: string): any {
  return {
    BackButton: "false",
    SaveAndContinue: "true",
    SurveyProtection: "PublicSurvey",
    BallotBoxStuffingPrevention: "false",
    NoIndex: "Yes",
    SecureResponseFiles: "true",
    SurveyExpiration: "None",
    SurveyTermination: "DefaultMessage",
    Header: "",
    Footer: "",
    ProgressBarDisplay: "None",
    PartialData: "+1 week",
    ValidationMessage: "",
    PreviousButton: " ← ",
    NextButton: " → ",
    SurveyTitle: title,
    SkinLibrary: "qualtrics",
    SkinType: "MQ",
    NewScoring: 1,
  };
}

export function buildQsf(a: Answers): string {
  const survey = buildSurvey(a);
  const SID = rid("SV_");
  const UID = rid("UR_");
  const RSID = rid("RS_");
  const now = timestamp();
  const allQuestions = survey.blocks.flatMap((b) => b.questions);

  const elements: any[] = [];

  // Blocks
  const blockPayload: any[] = survey.blocks.map((b) => {
    const els: any[] = b.questions.flatMap((q, i) => {
      const out: any[] = [{ Type: "Question", QuestionID: q.qid }];
      if (q.pageBreakAfter && i < b.questions.length - 1) out.push({ Type: "Page Break" });
      return out;
    });
    const loop = b.loopRows
      ? {
          Options: {
            BlockLocking: "false",
            RandomizeQuestions: "false",
            Looping: "Static",
            LoopingOptions: {
              Static: Object.fromEntries(Array.from({ length: b.loopRows }, (_, i) => [String(i + 1), { "1": String(i + 1) }])),
              Randomization: "None",
            },
            BlockVisibility: "Collapsed",
          },
        }
      : {};
    return { Type: "Standard", SubType: "", Description: b.name, ID: b.id, BlockElements: els, ...loop };
  });
  blockPayload.push({ Type: "Trash", SubType: "", Description: "Trash / Unused Questions", ID: "BL_Trash", BlockElements: [] });
  elements.push({ SurveyID: SID, Element: "BL", PrimaryAttribute: "Survey Blocks", SecondaryAttribute: null, TertiaryAttribute: null, Payload: blockPayload });

  // Flow
  let flowNum = 1; // FL_1 is the root
  const fid = () => `FL_${(flowNum += 1)}`;
  const flowNode = (el: SFlowEl): any => {
    const FlowID = fid();
    switch (el.kind) {
      case "block":
        return { Type: "Block", ID: el.blockId, FlowID, Autofill: [] };
      case "embedded":
        return {
          Type: "EmbeddedData", FlowID,
          EmbeddedData: el.fields.map(([Field, Value]) => ({ Description: Field, Type: "Custom", Field, VariableType: "String", DataVisibility: [], AnalyzeText: false, Value })),
        };
      case "randomizer":
        return { Type: "BlockRandomizer", FlowID, SubSet: el.subset, EvenPresentation: true, Flow: el.flow.map(flowNode) };
      case "branch":
        return { Type: "Branch", FlowID, Description: "New Branch", BranchLogic: booleanExpression(el.cond), Flow: el.flow.map(flowNode) };
      case "group":
        return { Type: "Group", FlowID, Description: el.name, Flow: el.flow.map(flowNode) };
      case "end":
        return { Type: "EndSurvey", FlowID };
    }
  };
  const flowArr = survey.flow.map(flowNode);
  elements.push({
    SurveyID: SID,
    Element: "FL",
    PrimaryAttribute: "Survey Flow",
    SecondaryAttribute: null,
    TertiaryAttribute: null,
    Payload: { Type: "Root", FlowID: "FL_1", Flow: flowArr, Properties: { Count: flowNum } },
  });

  // Survey options
  elements.push({ SurveyID: SID, Element: "SO", PrimaryAttribute: "Survey Options", SecondaryAttribute: null, TertiaryAttribute: null, Payload: surveyOptions(survey.name) });

  // Question count
  elements.push({ SurveyID: SID, Element: "QC", PrimaryAttribute: "Survey Question Count", SecondaryAttribute: String(allQuestions.length), TertiaryAttribute: null, Payload: null });

  // Questions
  for (const q of allQuestions) {
    elements.push({
      SurveyID: SID,
      Element: "SQ",
      PrimaryAttribute: q.qid,
      SecondaryAttribute: plain(q.text).slice(0, 100) || q.tag,
      TertiaryAttribute: null,
      Payload: questionPayload(q),
    });
  }

  const qsf = {
    SurveyEntry: {
      SurveyID: SID,
      SurveyName: survey.name,
      SurveyDescription: null,
      SurveyOwnerID: UID,
      SurveyBrandID: "xaikit",
      DivisionID: null,
      SurveyLanguage: "EN",
      SurveyActiveResponseSet: RSID,
      SurveyStatus: "Inactive",
      SurveyStartDate: "0000-00-00 00:00:00",
      SurveyExpirationDate: "0000-00-00 00:00:00",
      SurveyCreationDate: now,
      CreatorID: UID,
      LastModified: now,
      LastAccessed: "0000-00-00 00:00:00",
      LastActivated: "0000-00-00 00:00:00",
      Deleted: null,
    },
    SurveyElements: elements,
  };
  return JSON.stringify(qsf, null, 2);
}
