// ============================================================================
//  Travail intelligent d'un morceau — Feature 06, partie sans interface
//
//  Le mode Morceau (`song-mode.js`) lit un morceau ; ce module lui ajoute de
//  quoi le **travailler** : découper des passages, les retenir d'une séance à
//  l'autre, dire ce qu'est une exécution propre, et à quel tempo repartir
//  ensuite (plan/06-travail-intelligent-morceau.md).
//
//  Rien ici ne connaît le DOM, le Canvas ni Tone.js : ce module se teste dans
//  Node, comme `exercises/generate-exercise.js` ou `session-engine.js`. Le
//  stockage et l'horloge sont injectables pour la même raison.
//
//  Ce qu'il ne refait pas :
//    - le jugement d'une exécution vient de `exercises/validate-run.js`, écrit
//      pour la validation MIDI des exercices techniques. Un passage de morceau
//      et une série d'exercice se jugent exactement pareil — les bonnes notes
//      au bon moment —, et le § 9 de plan/06 définit « propre » avec les mêmes
//      mots que le § 9 de plan/03. Le dupliquer aurait donné deux définitions à
//      maintenir ;
//    - les seuils avance/retard restent ceux de `rhythm/timing.js`
//      (cf. CLAUDE.md : « ne pas réécrire un second jugement avance/retard »).
// ============================================================================

import { stepsToRework, validateRepetition } from "./exercises/validate-run.js";
import { CLEAR_FRACTION } from "./rhythm/timing.js";
import { isDue, nextReview, sanitizeReview } from "./song-memory.js";

// « Les notes à revoir » du bilan d'un passage (plan/06 § 13, étape E) : ce sont
// les pas les plus souvent ratés, exactement la même question que « les
// transitions à retravailler » d'un exercice (plan/03 § 9). Ici, un pas est le
// rang de la note dans le passage.
export { stepsToRework as notesToRework };

export const STORAGE_KEY = "synthesia.practice.v1";
export const STORE_VERSION = 1;

// Identifiant du « passage » qui désigne le morceau entier. Ce n'est pas un
// passage comme les autres — on ne le crée ni ne le supprime —, mais il se
// travaille et se juge de la même façon, ce qui évite un second chemin de code
// pour l'exécution complète exigée par le § 9 (« morceau appris »).
export const WHOLE_SONG_ID = "whole";

export const MIN_SECTION_SECONDS = 1;      // en deçà, un passage n'a plus de sens

// Tempo de travail, en pourcentage du tempo réel du morceau (plan/06 § 8).
// Les bornes sont celles du curseur de vitesse déjà en place (0,25× à 2×), et
// le pas vaut celui de ce curseur : les deux réglages restent la même chose.
export const TEMPO_MIN_PERCENT = 25;
export const TEMPO_MAX_PERCENT = 200;
export const TEMPO_STEP_PERCENT = 5;

// Deux notes appartiennent au même accord si leurs départs tiennent dans cette
// fenêtre. Un fichier MIDI joué à la main ne pose jamais trois notes à la
// milliseconde près, et 30 ms restent inaudibles comme décalage.
export const CHORD_TOLERANCE_SECONDS = 0.03;

// « Une aide doit rester disponible après plusieurs échecs sur la même note »
// (plan/06 § 7). Deux fausses notes sur le même accord suffisent à dire que la
// suivante ne viendra pas toute seule.
export const HELP_AFTER_FAILS = 2;

// « Passage maîtrisé : plusieurs exécutions propres au tempo cible, sur au
// moins deux séances distinctes » (plan/06 § 9). Le jour sert de séance : deux
// réussites le même après-midi ne disent pas qu'un passage est acquis.
// Une note jouée juste avant que le rouleau n'arrive dessus vaut pour l'accord
// suivant : anticiper un peu est le geste normal, pas une faute. En temps réel
// de la main, quel que soit le tempo de travail.
export const EARLY_NOTE_MS = 300;

// Durée d'un temps retenue pour juger un test, en secondes. La fenêtre de
// `timing.js` est une fraction de temps : sur un morceau rapide elle tomberait
// à quelques dizaines de millisecondes, alors qu'on suit ici un rouleau des
// yeux, sans métronome. Au-delà d'une seconde, elle ne voudrait plus rien dire.
const MIN_JUDGED_BEAT_SECONDS = 0.6;
const MAX_JUDGED_BEAT_SECONDS = 1;

// Un passage est propre sans aucune faute. Le morceau entier compte souvent
// plus de mille notes : exiger zéro faute le rendrait inaccessible, on tolère
// donc cette part de notes manquées, et autant de notes en trop.
// Même indulgence pour un essai de mémoire : une hésitation du doigt ne veut
// pas dire que le passage est oublié.
export const LENIENT_TOLERANCE = 0.05;

export const MASTERY_MIN_CLEAN_RUNS = 2;
export const MASTERY_MIN_DAYS = 2;

// ----------------------------------------------------------------------------
//  Identifiant d'un morceau
//
//  `songs.json` ne porte pas d'identifiant (et ne doit pas être modifié) : on
//  en dérive un depuis le titre, lisible tel quel dans le stockage.
// ----------------------------------------------------------------------------
export function songIdFromTitle(title) {
  const slug = String(title ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "") // accents séparés par NFD
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return slug || "morceau";
}

// Clé de journée locale : c'est la séance de l'utilisateur, pas celle d'UTC.
export function dayKey(timestamp) {
  const date = new Date(timestamp);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

// ----------------------------------------------------------------------------
//  Bornes d'un passage
// ----------------------------------------------------------------------------
export function clampBounds(start, end, duration) {
  const max = Math.max(0, duration);
  let from = Math.min(Math.max(0, start), max);
  let to = Math.min(Math.max(0, end), max);
  if (to < from) [from, to] = [to, from];

  // Un passage trop court est repoussé vers la droite, sauf s'il touche déjà la
  // fin du morceau : on le décale alors vers la gauche.
  if (to - from < MIN_SECTION_SECONDS) {
    to = Math.min(max, from + MIN_SECTION_SECONDS);
    if (to - from < MIN_SECTION_SECONDS) from = Math.max(0, to - MIN_SECTION_SECONDS);
  }
  return { startSeconds: from, endSeconds: to };
}

// ----------------------------------------------------------------------------
//  Notes attendues d'un passage
//
//  Une note compte pour le passage si elle y **commence** : une note tenue qui
//  déborde de la fin appartient encore au passage qu'on travaille, et une note
//  qui sonne encore au début n'a pas à être rejouée.
// ----------------------------------------------------------------------------
export function isWorkedHand(note, hand) {
  return hand === "both" || note.hand === hand;
}

export function expectedNotes(notes, { startSeconds, endSeconds }, hand) {
  const expected = [];
  for (const note of notes) {
    if (note.time < startSeconds || note.time >= endSeconds) continue;
    if (!isWorkedHand(note, hand)) continue;
    // `step` = rang de la note dans le passage. `stepsToRework` s'en sert pour
    // dire *où* ça coince, comme le pas d'un motif d'exercice.
    expected.push({ ...note, step: expected.length });
  }
  return expected;
}

// ----------------------------------------------------------------------------
//  Accords : ce que le mode Attente attend d'un coup
//
//  « Un accord attend toutes ses notes, dans n'importe quel ordre, sans
//  contrainte de simultanéité stricte » (plan/06 § 7).
// ----------------------------------------------------------------------------
export function groupChords(notes, tolerance = CHORD_TOLERANCE_SECONDS) {
  const groups = [];
  for (const note of notes) {
    const last = groups[groups.length - 1];
    if (last && note.time - last.time <= tolerance) {
      last.midis.push(note.midi);
      last.notes.push(note);
      continue;
    }
    groups.push({ time: note.time, midis: [note.midi], notes: [note] });
  }
  return groups;
}

// Premier accord à attendre après `time`. `epsilon` évite de re-attendre celui
// qu'on vient tout juste de valider.
export function nextGroupIndex(groups, time, epsilon = 1e-3) {
  let low = 0;
  let high = groups.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (groups[middle].time <= time + epsilon) low = middle + 1;
    else high = middle;
  }
  return low < groups.length ? low : -1;
}

// ----------------------------------------------------------------------------
//  Jugement d'une exécution
//
//  `expected` : les notes du passage pour la main travaillée.
//  `played`   : ce qui a été joué (clavier physique ou piano à l'écran), déjà
//               ramené sur l'horloge du morceau, non dilatée par le tempo de
//               travail. La fenêtre de tolérance étant une fraction de temps,
//               travailler à 60 % laisse mécaniquement plus de millisecondes
//               réelles — la même exigence musicale à toutes les vitesses.
// ----------------------------------------------------------------------------
export function judgedBeatSeconds(bpm) {
  const beat = bpm > 0 ? 60 / bpm : MIN_JUDGED_BEAT_SECONDS;
  return Math.min(MAX_JUDGED_BEAT_SECONDS, Math.max(MIN_JUDGED_BEAT_SECONDS, beat));
}

// Retard maximal d'une note encore acceptée, en secondes du morceau.
export function judgedWindowSeconds(bpm) {
  return CLEAR_FRACTION * judgedBeatSeconds(bpm);
}

// Les deux mains écrivent parfois la même touche au même instant. Un piano ne
// peut l'enfoncer qu'une fois : la seconde serait toujours comptée manquée.
export function playableNotes(expected, tolerance = CHORD_TOLERANCE_SECONDS) {
  const lastTimeByMidi = new Map();
  return expected.filter((note) => {
    const last = lastTimeByMidi.get(note.midi);
    if (last !== undefined && note.time - last <= tolerance) return false;
    lastTimeByMidi.set(note.midi, note.time);
    return true;
  });
}

export function evaluateRun(expected, played, bpm, { lenient = false } = {}) {
  const notes = playableNotes(expected);
  const report = validateRepetition(notes, played, judgedBeatSeconds(bpm));

  // Emporté par son élan, on joue souvent le début du passage suivant : ce qui
  // vient après la dernière note attendue n'est pas une faute de ce passage.
  const lastTime = notes.length ? notes[notes.length - 1].time : 0;
  const extras = report.extras.filter((note) => note.time <= lastTime);

  const allowed = lenient ? Math.floor(notes.length * LENIENT_TOLERANCE) : 0;
  const outcome =
    notes.length > 0 && report.missed <= allowed && extras.length <= allowed
      ? "clean"
      : "flawed";
  return { ...report, extras, outcome };
}

// Mesures où il y a eu des fautes, les pires d'abord. Numérotées à partir de 1,
// comme sur le rouleau. `measures` : débuts de mesure, triés, en secondes.
export function measuresToRework(report, measures) {
  const faults = new Map();
  const count = (time) => {
    let number = 0;
    while (number < measures.length && measures[number] <= time + 1e-3) number++;
    const measure = Math.max(1, number);
    faults.set(measure, (faults.get(measure) ?? 0) + 1);
  };
  for (const verdict of report.verdicts) if (!verdict.correct) count(verdict.note.time);
  for (const note of report.extras) count(note.time);
  return [...faults]
    .map(([measure, errors]) => ({ measure, errors }))
    .sort((a, b) => b.errors - a.errors || a.measure - b.measure);
}

// ----------------------------------------------------------------------------
//  Montée du tempo (plan/06 § 8)
//
//  Le tempo ne monte **jamais** tout seul : cette fonction ne rend qu'une
//  proposition, que l'écran affiche et que l'utilisateur accepte ou ignore.
//  Même règle qu'au § 10 de plan/03 — pas d'accélération après une série
//  imprécise.
// ----------------------------------------------------------------------------
export function suggestTempo({
  tempoPercent,
  outcome,
  targetPercent = 100,
  flawedStreak = 0,
}) {
  if (outcome === "clean") {
    if (tempoPercent >= targetPercent) return null; // déjà au tempo visé
    const next = Math.min(
      targetPercent,
      TEMPO_MAX_PERCENT,
      tempoPercent + TEMPO_STEP_PERCENT
    );
    return next > tempoPercent ? { percent: next, direction: "up" } : null;
  }

  // Une seule exécution imprécise ne fait pas redescendre : on reste au même
  // tempo. C'est la répétition de l'échec qui indique qu'il était trop haut.
  if (outcome === "flawed" && flawedStreak >= 2) {
    const next = Math.max(TEMPO_MIN_PERCENT, tempoPercent - TEMPO_STEP_PERCENT);
    return next < tempoPercent ? { percent: next, direction: "down" } : null;
  }
  return null;
}

export function clampTempoPercent(percent) {
  const rounded = Math.round(percent / TEMPO_STEP_PERCENT) * TEMPO_STEP_PERCENT;
  return Math.min(TEMPO_MAX_PERCENT, Math.max(TEMPO_MIN_PERCENT, rounded));
}

// ----------------------------------------------------------------------------
//  Maîtrise (plan/06 § 9)
// ----------------------------------------------------------------------------
export function cleanRunCount(entry) {
  return Object.values(entry?.cleanRunsByDate ?? {}).reduce(
    (sum, count) => sum + count,
    0
  );
}

export function isMastered(entry) {
  if (!entry) return false;
  const days = Object.keys(entry.cleanRunsByDate ?? {}).length;
  return (
    days >= MASTERY_MIN_DAYS && cleanRunCount(entry) >= MASTERY_MIN_CLEAN_RUNS
  );
}

// « Morceau appris : tous les passages du morceau maîtrisés, plus au moins une
// exécution propre du morceau entier au tempo cible. » Sans aucun passage
// défini, il n'y a pas de travail à valider : le morceau entier ne suffit pas.
export function isSongLearned({ sections, whole }) {
  if (!sections?.length) return false;
  if (!sections.every(isMastered)) return false;
  return cleanRunCount(whole) >= 1;
}

// ----------------------------------------------------------------------------
//  Journal des passages (localStorage)
//
//  Les passages doivent survivre à un rechargement (plan/06 § 5). Comme pour le
//  journal de progression, un stockage refusé ou illisible ne casse rien : le
//  travail continue, seule la mémoire d'une séance à l'autre est perdue.
// ----------------------------------------------------------------------------
function defaultStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function emptyEntry(id, title, startSeconds, endSeconds, targetTempoPercent) {
  return {
    id,
    title,
    startSeconds,
    endSeconds,
    targetTempoPercent,
    bestCleanTempoPercent: null,
    cleanRunsByDate: {},
    review: null, // révisions espacées, dès la première réussite de mémoire
  };
}

// Un export ne doit réécrire que des passages que l'application sait relire.
// Tout le reste (fichier du journal, JSON quelconque) est refusé.
const SECTION_ID = /^s[1-9]\d{0,5}$/;
const SONG_ID = /^[a-z0-9-]{1,60}$/;
const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_SECTION_SECONDS = 24 * 60 * 60;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function finiteTempo(value, fallback) {
  if (value == null || value === "") return fallback;
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return clampTempoPercent(number);
}

function cleanRunsOf(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const runs = {};
  for (const [day, count] of Object.entries(raw)) {
    if (!DAY_KEY.test(day)) continue;
    const number = Number(count);
    if (!Number.isInteger(number) || number < 1 || number > 99) continue;
    runs[day] = number;
  }
  return runs;
}

function sanitizeSection(raw, songId) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (typeof raw.id !== "string" || !SECTION_ID.test(raw.id)) return null;
  const startSeconds = Number(raw.startSeconds);
  const endSeconds = Number(raw.endSeconds);
  if (
    !Number.isFinite(startSeconds) ||
    !Number.isFinite(endSeconds) ||
    startSeconds < 0 ||
    endSeconds > MAX_SECTION_SECONDS ||
    endSeconds - startSeconds < MIN_SECTION_SECONDS
  ) {
    return null;
  }
  const title =
    typeof raw.title === "string" && raw.title.trim()
      ? raw.title.trim().slice(0, 80)
      : "Passage";
  const entry = emptyEntry(
    raw.id,
    title,
    startSeconds,
    endSeconds,
    finiteTempo(raw.targetTempoPercent, 100)
  );
  entry.songId = songId;
  entry.bestCleanTempoPercent = finiteTempo(raw.bestCleanTempoPercent, null);
  entry.cleanRunsByDate = cleanRunsOf(raw.cleanRunsByDate);
  entry.review = sanitizeReview(raw.review);
  return entry;
}

function sanitizeWhole(raw, songId) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const endSeconds = Number(raw.endSeconds);
  if (!Number.isFinite(endSeconds) || endSeconds < 0 || endSeconds > MAX_SECTION_SECONDS) {
    return null;
  }
  const entry = emptyEntry(
    WHOLE_SONG_ID,
    "Morceau entier",
    0,
    endSeconds,
    finiteTempo(raw.targetTempoPercent, 100)
  );
  entry.songId = songId;
  entry.bestCleanTempoPercent = finiteTempo(raw.bestCleanTempoPercent, null);
  entry.cleanRunsByDate = cleanRunsOf(raw.cleanRunsByDate);
  entry.review = sanitizeReview(raw.review);
  return entry;
}

export function createSectionStore({
  storage = defaultStorage(),
  now = Date.now,
} = {}) {
  let songs = read();
  let writable = storage !== null;

  function read() {
    if (!storage) return {};
    try {
      const raw = storage.getItem(STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      if (parsed?.v !== STORE_VERSION || typeof parsed.songs !== "object") {
        return {};
      }
      return parsed.songs ?? {};
    } catch {
      return {}; // illisible : on repart à vide plutôt que de bloquer le mode
    }
  }

  function save() {
    if (!writable) return false;
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify({ v: STORE_VERSION, songs }));
      return true;
    } catch {
      writable = false;
      return false;
    }
  }

  function bucket(songId) {
    if (!songs[songId]) songs[songId] = { sections: [], whole: null };
    if (!Array.isArray(songs[songId].sections)) songs[songId].sections = [];
    return songs[songId];
  }

  function nextId(songId) {
    const used = bucket(songId).sections.map((section) =>
      parseInt(String(section.id).slice(1), 10)
    );
    const max = used.reduce((best, n) => (Number.isFinite(n) ? Math.max(best, n) : best), 0);
    return `s${max + 1}`;
  }

  return {
    // Les passages d'un morceau, dans l'ordre du morceau.
    list(songId) {
      return [...bucket(songId).sections].sort(
        (a, b) => a.startSeconds - b.startSeconds
      );
    },

    get(songId, sectionId) {
      if (sectionId === WHOLE_SONG_ID) return bucket(songId).whole;
      return bucket(songId).sections.find((s) => s.id === sectionId) ?? null;
    },

    create(songId, { startSeconds, endSeconds, title, targetTempoPercent = 100 }) {
      const store = bucket(songId);
      const id = nextId(songId);
      const section = emptyEntry(
        id,
        title || `Passage ${store.sections.length + 1}`,
        startSeconds,
        endSeconds,
        targetTempoPercent
      );
      section.songId = songId;
      store.sections.push(section);
      save();
      return section;
    },

    // `persist: false` modifie sans écrire : le glissement d'une borne appelle
    // cette fonction à chaque image, et réécrire le stockage à ce rythme
    // coûterait bien plus que le déplacement lui-même sur la tablette.
    update(songId, sectionId, patch, { persist = true } = {}) {
      const section = this.get(songId, sectionId);
      if (!section) return null;
      Object.assign(section, patch);
      if (persist) save();
      return section;
    },

    // Force l'écriture après une série de modifications non persistées.
    flush() {
      return save();
    },

    remove(songId, sectionId) {
      const store = bucket(songId);
      const index = store.sections.findIndex((s) => s.id === sectionId);
      if (index === -1) return false;
      store.sections.splice(index, 1);
      save();
      return true;
    },

    // Enregistre une exécution jugée. Seules les exécutions propres **au tempo
    // cible** comptent pour la maîtrise (§ 9) ; le meilleur tempo propre, lui,
    // retient n'importe quelle réussite — c'est le repère de progression.
    recordRun(songId, sectionId, { outcome, tempoPercent, at = now(), whole = null }) {
      const store = bucket(songId);
      let entry = this.get(songId, sectionId);
      if (!entry && sectionId === WHOLE_SONG_ID) {
        entry = emptyEntry(
          WHOLE_SONG_ID,
          "Morceau entier",
          0,
          whole?.endSeconds ?? 0,
          whole?.targetTempoPercent ?? 100
        );
        entry.songId = songId;
        store.whole = entry;
      }
      if (!entry) return null;
      if (sectionId === WHOLE_SONG_ID && whole?.endSeconds) {
        entry.endSeconds = whole.endSeconds;
      }
      if (outcome !== "clean") return entry;

      if (
        entry.bestCleanTempoPercent === null ||
        tempoPercent > entry.bestCleanTempoPercent
      ) {
        entry.bestCleanTempoPercent = tempoPercent;
      }
      if (tempoPercent >= entry.targetTempoPercent) {
        const key = dayKey(at);
        entry.cleanRunsByDate[key] = (entry.cleanRunsByDate[key] ?? 0) + 1;
      }
      save();
      return entry;
    },

    // Résultat d'un essai de mémoire : rend la révision à venir, ou `null` tant
    // que le passage n'a jamais été su par cœur.
    recordReview(songId, sectionId, clean) {
      const entry = this.get(songId, sectionId);
      if (!entry) return null;
      entry.review = nextReview(entry.review ?? null, clean, dayKey(now()));
      save();
      return entry.review;
    },

    // Tous morceaux confondus : ce qui est à revoir, le plus en retard d'abord,
    // et combien de révisions ont déjà été faites aujourd'hui.
    reviews() {
      const today = dayKey(now());
      const due = [];
      let doneToday = 0;
      for (const [songId, song] of Object.entries(songs)) {
        for (const entry of [...(song?.sections ?? []), song?.whole]) {
          if (!entry?.review) continue;
          if (entry.review.last === today) doneToday++;
          if (!isDue(entry.review, today)) continue;
          due.push({
            songId,
            sectionId: entry.id,
            title: entry.title,
            due: entry.review.due,
          });
        }
      }
      due.sort((a, b) => (a.due < b.due ? -1 : a.due > b.due ? 1 : 0));
      return { due, doneToday };
    },

    learned(songId) {
      const store = bucket(songId);
      return isSongLearned({ sections: store.sections, whole: store.whole });
    },

    // Faux dès qu'une écriture a définitivement échoué : le travail continue,
    // seule la persistance est perdue.
    get persistent() {
      return writable;
    },

    passageCount() {
      let count = 0;
      for (const song of Object.values(songs)) {
        if (Array.isArray(song?.sections)) count += song.sections.length;
      }
      return count;
    },

    // Copie téléchargeable. Même forme que le stockage, plus la date : un
    // vidage de cache ne laisse sinon aucune trace des passages.
    exportPayload() {
      return {
        v: STORE_VERSION,
        exportedAt: now(),
        songs: JSON.parse(JSON.stringify(songs)),
      };
    },

    // Ajoute les passages du fichier qui ne sont pas déjà là. Ceux du
    // navigateur restent : réimporter un vieux fichier ne doit pas effacer un
    // passage créé depuis. Importer deux fois le même fichier ne double rien.
    importPayload(payload) {
      if (
        !payload ||
        typeof payload !== "object" ||
        payload.v !== STORE_VERSION ||
        !payload.songs ||
        typeof payload.songs !== "object" ||
        Array.isArray(payload.songs)
      ) {
        return { ok: false, reason: "unreadable", added: 0, incoming: 0 };
      }

      let added = 0;
      let incoming = 0;
      for (const [songId, raw] of Object.entries(payload.songs)) {
        if (FORBIDDEN_KEYS.has(songId) || !SONG_ID.test(songId)) continue;
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;

        const accepted = [];
        const listed = Array.isArray(raw.sections) ? raw.sections : [];
        for (const item of listed) {
          const section = sanitizeSection(item, songId);
          if (!section) continue;
          incoming += 1;
          accepted.push(section);
        }
        const whole = sanitizeWhole(raw.whole, songId);
        if (accepted.length === 0 && !whole) continue;

        const store = bucket(songId);
        const existing = new Set(store.sections.map((section) => section.id));
        for (const section of accepted) {
          if (existing.has(section.id)) continue;
          existing.add(section.id);
          store.sections.push(section);
          added += 1;
        }
        if (whole && !store.whole) store.whole = whole;
      }

      if (!save()) return { ok: false, reason: "unwritable", added, incoming };
      return { ok: true, added, incoming };
    },

    clear(songId) {
      if (songId) delete songs[songId];
      else songs = {};
      save();
    },
  };
}

// Une seule instance pour toute la page. Le mode Morceau et l'écran
// Progression écrivent le même journal : une deuxième copie en mémoire
// réécrirait l'import au prochain enregistrement.
export const sectionStore = createSectionStore();
