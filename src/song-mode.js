// ============================================================================
//  Mode Morceau — Feature 01 « Apprentissage d'un morceau »
//  Chargement / parsing MIDI, grille de repères (mesures + Do/Mi),
//  lecture audio (Tone.js) et curseur de lecture play/pause synchronisé.
//
//  Ce qui est partagé avec les autres fonctionnalités vit ailleurs :
//  `music.js` (noms de notes, positions sur portée), `audio.js`
//  (échantillonneur piano) et `perf.js` (profil de l'appareil). Reste
//  ici tout ce qui n'appartient qu'au mode : le rendu du roll et du clavier,
//  et la planification du morceau sur le Transport.
//
//  Modèle d'affichage :
//    - Axe X  = hauteur des notes (clavier piano de gauche à droite)
//    - Axe Y  = temps. Le bas du canvas = début du morceau ; on défile
//               vers le HAUT pour avancer dans le morceau.
//
//  Source de vérité : `state.currentTime` (en secondes). Le défilement en
//  est dérivé, si bien que la lecture automatique et le défilement manuel
//  (scrubbing) partagent exactement la même logique.
//
//  Cycle de vie (contrat de la navigation, cf. plan/F1-navigation.md) :
//  `start(container)` crée le canvas dans `container`, affiche les contrôles
//  propres au mode et branche ses écouteurs ; `stop()` coupe le son, annule
//  les boucles requestAnimationFrame et les minuteries, puis retire tous ces
//  écouteurs. Rien de ce mode ne doit survivre à `stop()`.
// ============================================================================

import { Midi } from "https://cdn.jsdelivr.net/npm/@tonejs/midi@2.0.28/+esm";
import * as Tone from "https://cdn.jsdelivr.net/npm/tone@14.8.49/+esm";
import { isForcedLandscape, VIEWPORT_CHANGE_EVENT } from "./viewport.js";
import { PERFORMANCE_PROFILE } from "./perf.js";
import { createAudio, midiToNote } from "./audio.js";
import { midiInput } from "./midi-input.js";
import { syncBluetoothButton, toggleBluetooth } from "./midi-controls.js";
import { sharedProgressStore } from "./progress/store.js";
import {
  clampBounds,
  clampTempoPercent,
  cleanRunCount,
  EARLY_NOTE_MS,
  evaluateRun,
  expectedNotes,
  groupChords,
  HELP_AFTER_FAILS,
  isMastered,
  isWorkedHand,
  judgedWindowSeconds,
  LENIENT_TOLERANCE,
  measuresToRework,
  MIN_SECTION_SECONDS,
  nextGroupIndex,
  playableNotes,
  sectionStore,
  dayKey,
  songIdFromTitle,
  suggestTempo,
  TEMPO_STEP_PERCENT,
  WHOLE_SONG_ID,
} from "./song-practice.js";
import {
  daysBetween,
  evaluateFreeRun,
  hiddenNotes,
  isFromMemory,
  VEIL_BLACK,
  VEIL_FIRST,
  VEIL_NONE,
} from "./song-memory.js";
import { todayReviews } from "./song-reviews.js";
import { switchTo } from "./navigation.js";
import {
  entriesOfKind,
  indexOfFile,
  kindOf,
  loadSongCatalog,
  songAt,
} from "./song-library.js";
import {
  isWhite,
  MIDI_HIGH,
  MIDI_LOW,
  pitchClass,
} from "./music.js";

// ----------------------------------------------------------------------------
//  Constantes de configuration
// ----------------------------------------------------------------------------
const PIXELS_PER_SECOND = 140;  // échelle temporelle verticale
const SPLIT_NOTE = 60;          // Do central : seuil graves/aigus pour le fallback
const KEY_PRESS_MS = 220;       // durée de l'assombrissement après un clic sur une touche
const WRONG_FLASH_MS = 260;     // signalement d'une note fausse en mode Attente
// Le travail d'un passage est une pratique à part entière, distincte de
// l'écoute d'un morceau : le journal de progression (F3) les sépare, et le
// Programme d'entraînement (04) pourra programmer l'un sans l'autre.
const PRACTICE_FEATURE_ID = "song-practice";
const BOUND_GRAB_PX = 14;       // zone de saisie d'une borne de passage (au doigt)
// Portée de l'aimant qui cale une borne glissée sur un début ou une fin de
// note. C'est une distance à l'écran, pas une durée : l'aimant garde la même
// force au doigt quel que soit le morceau, et reste plus court que la zone de
// saisie pour qu'attraper une borne ne la déplace jamais tout seul.
const SNAP_GRAB_PX = 11;
// Création d'un passage au doigt. Le tap tremble : en deçà, ce n'est pas
// un défilement. L'aimant autour d'une note rattrape un doigt un peu à côté.
const DRAFT_TAP_SLOP_PX = 18;
const NOTE_TAP_SLACK_PX = 16;
// Le trait de début reste au-dessus du clavier, distinct de la ligne de lecture.
const DRAFT_LEAD_PX = 36;
// Essai de mémoire : fin d'elle-même un peu après la dernière note, ou après un
// long silence — on est bloqué, ou on a renoncé.
// Au tempo de ses mains, on ne tombe jamais pile sur 100 % : ceci suffit.
const FREE_TEMPO_PERCENT = 90;
const FREE_END_MS = 1500;
const FREE_SILENCE_MS = 8000;
// Deux mains ne tombent jamais tout à fait ensemble : ce qui est écrit à moins
// de 80 ms compte comme un seul accord quand seul l'ordre des notes est jugé.
const FREE_CHORD_SECONDS = 0.08;
const ACCOMPANY_ALPHA = 0.28;   // opacité de la main non travaillée

const COLORS = {
  background: "#0d1117",
  gridMeasure: "#3a4150",
  gridDoMi: "#262c36",
  blackKey: "#0a0d12",
  rightHand: "#4ea1ff",
  rightHandEdge: "#9ccbff",
  rightHandDark: "#1a4a8a",  // touche noire (dièse/bémol), main droite : bleu foncé
  leftHand: "#2ecc71",
  leftHandEdge: "#86e9b0",
  leftHandDark: "#177a40",   // touche noire (dièse/bémol), main gauche : vert foncé
  active: "#ffffff",
  cursor: "#ffae57",
  pedal: "#d2a8ff",
  bound: "#ffd166",          // bornes du passage travaillé
  boundSnapped: "#ffffff",   // borne calée sur un début ou une fin de note
  outside: "rgba(3, 5, 8, .62)", // hors du passage : assombri, jamais masqué
  expected: "#ffffff",       // note attendue en mode Attente
  wrongKey: "#f87171",       // note fausse : signalée, sans rien changer d'autre
  hintKey: "#7ee2a8",        // aide après plusieurs échecs sur le même accord
  label: "#6e7681",
};

// ----------------------------------------------------------------------------
//  Fiche de la fonctionnalité (registre de la navigation)
// ----------------------------------------------------------------------------
export const songFeature = {
  id: "song",
  title: "Morceau",
  description:
    "Charger un morceau et suivre les notes qui défilent jusqu'au piano.",
  status: "available",
  start,
  stop,
};

// ----------------------------------------------------------------------------
//  État de la session en cours
//
//  Tout l'état du mode vit dans un objet recréé par `start()` : une session
//  arrêtée ne peut donc plus rien modifier de la suivante. Les rappels
//  asynchrones (chargement d'un morceau, initialisation audio) capturent leur
//  session et abandonnent si elle porte `stopped`.
// ----------------------------------------------------------------------------
let container = null;    // scène fournie par la navigation
let canvas = null;
let ctx = null;
let state = null;
let listeners = null;    // AbortController : retire tous les écouteurs d'un coup

function createSession() {
  return {
    stopped: false,
    song: null,        // morceau parsé (voir buildSong)

    // Nature de la bibliothèque affichée dans le <select> : le répertoire
    // (« song ») ou le matériel de travail (« exercice »). Décidée au démarrage
    // par le fichier éventuellement demandé, jamais changée ensuite.
    libraryKind: "song",
    requestedFile: null,
    requestedReview: null, // passage à réviser dès l'ouverture

    currentTime: 0,    // position de lecture, en secondes (source de vérité)
    isPlaying: false,
    speed: 1,           // multiplicateur de vitesse de lecture (1 = normal)
    dpr: 1,
    pressedKeys: new Set(), // touches enfoncées au clic (assombrissement temporaire)
    keyPressTimers: new Set(), // minuteries de relâchement visuel des touches
    activeKeys: new Uint8Array(128),
    pendingDraw: null,
    pendingResize: null,
    pendingUiSync: false,
    lastTransportUiUpdate: -Infinity,
    lastVisualFrame: -Infinity,
    animationFrame: null,

    // Audio partagé (audio.js), initialisé paresseusement au premier play.
    // La chaîne appartient à la session : `stop()` la libère entièrement.
    audio: createAudio(),
    playPending: false,
    part: null,

    // Désabonnement du clavier physique (F2). L'entrée, elle, est partagée et
    // survit au changement de mode.
    stopMidi: null,

    // Sous-mode Travail (feature 06). Tant que `enabled` est faux, le mode se
    // comporte exactement comme le lecteur d'avant.
    practice: createPracticeState(),
    progress: sharedProgressStore(),
    practiceLog: null,   // séance F3 ouverte pendant le travail
  };
}

// L'état du travail est recréé à chaque morceau : les compteurs d'une séance
// n'ont aucun sens reportés sur un autre morceau. Les réglages, eux, sont
// réappliqués par `loadInitialSong` depuis les préférences enregistrées.
function createPracticeState() {
  return {
    enabled: false,
    hand: "both",        // main travaillée
    songId: null,
    sectionId: null,     // null = morceau entier
    sections: [],
    snappedBound: null,  // "start" | "end" : borne aimantée pendant un glissement
    // Création en cours : rien n'est enregistré tant que la fin n'est pas
    // touchée. `phase` "start" (premier passage du morceau) ou "end".
    draft: null,         // { phase, startSeconds, anchorTitle } | null
    notice: null,        // message court, jusqu'au prochain geste ou tour

    repetitions: 0,      // tours effectués depuis l'entrée dans le passage
    groups: [],          // accords attendus : le rouleau s'arrête dessus
    nextGroup: -1,
    waiting: null,       // { index, remaining: Set, fails }
    hintKeys: new Set(), // touches montrées après plusieurs échecs
    wrongKeys: new Set(),
    recentNotes: new Map(), // midi → instant réel d'une note jouée hors attente
    lastTransportTime: 0,

    // Test : le passage joué d'un trait, sans que le rouleau attende.
    test: null,          // { started, free, played, expected, endTime } | null
    report: null,        // panneau de bilan affiché (élément DOM) | null
    cleanRuns: 0,        // tests réussis de la séance, pour le journal
    veil: VEIL_NONE,     // notes effacées par étapes (song-memory.js)
    hidden: new Uint8Array(0), // un drapeau par note du morceau
    hints: 0,            // indices demandés pendant le tour en cours
    lastHints: null,     // ceux du tour précédent
    reviewing: false,    // essai lancé par les révisions du jour
    flawedStreak: 0,     // tests ratés d'affilée : au 2e, on propose de ralentir
  };
}

// Vrai tant que la session en cours peut dessiner. Les rappels différés
// (requestAnimationFrame, setTimeout, promesses) passent par ici pour ne
// jamais toucher un canvas déjà retiré du document.
function isRunning() {
  return state !== null && !state.stopped && ctx !== null;
}

// ----------------------------------------------------------------------------
//  Persistance des réglages (localStorage)
//
//  On mémorise les derniers réglages — vitesse, morceau et position
//  de lecture — pour les restaurer au prochain chargement. L'écriture est
//  périodique (une fois par minute, cf. startAutoSave) plutôt qu'à chaque
//  changement.
// ----------------------------------------------------------------------------
const STORAGE_KEY = "synthesia.settings";
const AUTOSAVE_INTERVAL_MS = 60_000; // une sauvegarde par minute

function saveSettings() {
  // Tous les morceaux viennent du catalogue ; on retient l'indice ET le titre
  // pour rester robuste à un réordonnancement de songs.json. La valeur vide
  // correspond à l'option d'invite du <select> : rien à retenir.
  //
  // Le dernier morceau est mémorisé **par nature** : ouvrir un exercice ne doit
  // pas faire perdre la place où on en était dans son morceau, et inversement.
  const idx = parseInt(document.getElementById("songSelect").value, 10);
  const fromLibrary = !isNaN(idx) ? songAt(idx) : null;
  const library = { ...(loadSettings()?.library ?? {}) };
  if (fromLibrary) {
    library[state.libraryKind] = {
      index: idx,
      title: fromLibrary.title,
      currentTime: state.currentTime,
    };
  }

  const practice = state.practice;
  const data = {
    speed: state.speed,
    library,
    // Réglages du sous-mode Travail. Le passage actif est retenu avec eux :
    // reprendre le travail là où on l'a laissé fait partie du § 18 de plan/06.
    practice: {
      enabled: practice.enabled,
      hand: practice.hand,
      sectionId: practice.sectionId,
    },
  };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  } catch {
    /* quota dépassé ou storage indisponible (navigation privée) : on ignore */
  }
}

function loadSettings() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const saved = JSON.parse(raw);
    // Réglages écrits avant la séparation morceaux / exercices : le morceau
    // retenu était unique et vivait à la racine. Il devient celui des morceaux.
    if (!saved.library && Number.isInteger(saved.songIndex)) {
      saved.library = {
        song: {
          index: saved.songIndex,
          title: saved.songTitle,
          currentTime: saved.currentTime ?? 0,
        },
      };
    }
    return saved;
  } catch {
    return null;
  }
}

let autoSaveTimer = null;
function startAutoSave() {
  if (autoSaveTimer !== null) return;
  autoSaveTimer = setInterval(saveSettings, AUTOSAVE_INTERVAL_MS);
}

function stopAutoSave() {
  if (autoSaveTimer === null) return;
  clearInterval(autoSaveTimer);
  autoSaveTimer = null;
}

// ----------------------------------------------------------------------------
//  Disposition du clavier : position horizontale de chaque note MIDI
// ----------------------------------------------------------------------------
const WHITE_INDEX_BY_MIDI = new Int16Array(128);
const TOTAL_WHITE_KEYS = (() => {
  let index = 0;
  let total = 0;
  for (let midi = 0; midi < 128; midi++) {
    if (midi < MIDI_LOW) {
      WHITE_INDEX_BY_MIDI[midi] = 0;
      continue;
    }
    WHITE_INDEX_BY_MIDI[midi] = index;
    if (isWhite(midi)) index++;
    if (midi === MIDI_HIGH) total = index;
  }
  return total;
})();
const ACTIVE_NONE = 0;
const ACTIVE_LEFT = 1;
const ACTIVE_RIGHT = 2;
const layout = {
  width: 0,
  height: 0,
  keyboardHeight: 0,
  keyboardTop: 0,
  whiteKeyWidth: 0,
  noteGeometries: new Array(128),
  whiteGradients: null,
  blackGradients: null,
};

function whiteIndex(midi) {
  return WHITE_INDEX_BY_MIDI[midi];
}

function whiteKeyWidth() {
  return layout.whiteKeyWidth;
}

function noteGeometry(midi) {
  return layout.noteGeometries[midi];
}

function makeGradient(top, bottom, topColor, bottomColor) {
  const gradient = ctx.createLinearGradient(0, top, 0, bottom);
  gradient.addColorStop(0, topColor);
  gradient.addColorStop(1, bottomColor);
  return gradient;
}

function rebuildLayout(w, h) {
  layout.width = w;
  layout.height = h;
  layout.keyboardHeight = calculateKeyboardHeight(w, h);
  layout.keyboardTop = h - layout.keyboardHeight;
  layout.whiteKeyWidth = w / TOTAL_WHITE_KEYS;

  for (let midi = 0; midi < 128; midi++) {
    const keyWidth = layout.whiteKeyWidth;
    if (isWhite(midi)) {
      const x = whiteIndex(midi) * keyWidth;
      layout.noteGeometries[midi] = {
        x,
        width: keyWidth,
        centerX: x + keyWidth / 2,
        white: true,
      };
      continue;
    }

    const centerX = whiteIndex(midi - 1) * keyWidth + keyWidth;
    const blackWidth = keyWidth * 0.62;
    layout.noteGeometries[midi] = {
      x: centerX - blackWidth / 2,
      width: blackWidth,
      centerX,
      white: false,
    };
  }

  const whiteTop = layout.keyboardTop + 3;
  const whiteHeight = layout.keyboardHeight - 3;
  const blackHeight = whiteHeight * 0.62;
  // Profil bas : aplats, comme le mode Exercices. Un dégradé se calcule
  // pixel par pixel ; sur 52 touches blanches c'est le gros du raster.
  if (PERFORMANCE_PROFILE.constrained) {
    layout.whiteGradients = FLAT_WHITE_KEYS;
    layout.blackGradients = FLAT_BLACK_KEYS;
  } else {
    layout.whiteGradients = [
      makeGradient(whiteTop, whiteTop + whiteHeight, "#ffffff", "#d7d0c2"),
      makeGradient(whiteTop, whiteTop + whiteHeight, COLORS.leftHandEdge, COLORS.leftHand),
      makeGradient(whiteTop, whiteTop + whiteHeight, COLORS.rightHandEdge, COLORS.rightHand),
    ];
    layout.blackGradients = [
      makeGradient(whiteTop, whiteTop + blackHeight, "#2b313b", "#080a0e"),
      makeGradient(whiteTop, whiteTop + blackHeight, COLORS.leftHand, COLORS.leftHandDark),
      makeGradient(whiteTop, whiteTop + blackHeight, COLORS.rightHand, COLORS.rightHandDark),
    ];
  }
}

// Indexés comme `activeKeys` : 0 éteinte, 1 main gauche, 2 main droite.
const FLAT_WHITE_KEYS = ["#f2ede1", COLORS.leftHand, COLORS.rightHand];
const FLAT_BLACK_KEYS = ["#14181f", COLORS.leftHandDark, COLORS.rightHandDark];

function whiteLeftEdge(midi) {
  return whiteIndex(midi) * layout.whiteKeyWidth;
}

// ----------------------------------------------------------------------------
//  Clavier en bas de l'écran : hauteur et bord supérieur.
//  Les notes « tombent » et atterrissent sur les touches ; le bord supérieur
//  du clavier sert de ligne de lecture (playhead).
// ----------------------------------------------------------------------------
function calculateKeyboardHeight(w, h) {
  // Mobile en paysage : on réduit le clavier pour laisser plus de place aux notes.
  if (w > h && h <= 500) {
    return Math.round(Math.min(96, Math.max(60, h * 0.14)));
  }

  // Mobile en portrait : clavier plus court pour libérer de la hauteur à la
  // chute des notes (l'en-tête occupe déjà une bonne part de l'écran).
  if (w <= 899) {
    return Math.round(Math.min(112, Math.max(76, h * 0.15)));
  }

  return Math.round(Math.min(150, Math.max(96, h * 0.18)));
}

function keyboardTop() {
  return layout.keyboardTop;
}

// ----------------------------------------------------------------------------
//  Temps <-> coordonnée écran (Y)
//
//  La ligne de lecture (playhead) est fixe à `playheadY` (= haut du clavier).
//  La note dont le temps vaut `currentTime` s'y trouve toujours. On en déduit :
//      screenY(time) = playheadY - (time - currentTime) * PIXELS_PER_SECOND
//  Le temps croît vers le haut (delta positif => plus haut).
// ----------------------------------------------------------------------------
function playheadY() {
  return keyboardTop();
}

function timeToScreenY(time) {
  return playheadY() - (time - state.currentTime) * PIXELS_PER_SECOND;
}

// Inverse : à quel temps correspond une position écran (pour le clic-seek)
function screenYToTime(y) {
  return state.currentTime + (playheadY() - y) / PIXELS_PER_SECOND;
}

// ----------------------------------------------------------------------------
//  Construction d'un « song » normalisé à partir d'un objet Midi (Tone.js)
// ----------------------------------------------------------------------------
function buildSong(midi) {
  const ppq = midi.header.ppq;

  // --- Séparation des mains -------------------------------------------------
  const tracksWithNotes = midi.tracks.filter((t) => t.notes.length > 0);

  const handForTrack = new Map();
  if (tracksWithNotes.length >= 2) {
    const avg = (t) => t.notes.reduce((s, n) => s + n.midi, 0) / t.notes.length;
    const sorted = [...tracksWithNotes].sort((a, b) => avg(a) - avg(b));
    sorted.forEach((t, i) => handForTrack.set(t, i === 0 ? "left" : "right"));
  }

  const notes = [];
  for (const track of tracksWithNotes) {
    const trackHand = handForTrack.get(track);
    for (const n of track.notes) {
      const endTime = n.time + n.duration;
      const hand =
        trackHand !== undefined
          ? trackHand
          : n.midi < SPLIT_NOTE
          ? "left"
          : "right";
      notes.push({
        midi: n.midi,
        time: n.time,
        duration: n.duration,
        endTime,
        velocity: n.velocity ?? 0.8,
        hand,
      });
    }
  }
  notes.sort((a, b) => a.time - b.time);
  const maxNoteDuration = notes.reduce(
    (max, note) => Math.max(max, note.duration),
    0
  );

  const duration = Math.max(
    midi.duration,
    notes.reduce((max, note) => Math.max(max, note.endTime), 0)
  );

  const pedalIntervals = extractPedalIntervals(midi, duration);
  const maxPedalDuration = pedalIntervals.reduce(
    (max, interval) => Math.max(max, interval.end - interval.start),
    0
  );
  const measures = computeMeasures(midi, ppq, duration);

  const tempo = midi.header.tempos[0];
  const sig = midi.header.timeSignatures[0];
  const meta = {
    name: midi.name || "Sans titre",
    bpm: tempo ? Math.round(tempo.bpm) : 120,
    timeSignature: sig ? sig.timeSignature : [4, 4],
  };

  return {
    notes,
    pedalIntervals,
    measures,
    duration,
    maxNoteDuration,
    maxPedalDuration,
    snapTimes: buildSnapTimes(notes),
    meta,
  };
}

// Instants sur lesquels une borne de passage peut se caler : chaque début et
// chaque fin de note. Calculés une fois par morceau — un glissement de borne
// interroge cette liste à chaque image, il n'est pas question de la reconstruire
// à chaque fois. Les doublons sont retirés : un accord de cinq notes donne cinq
// fois le même instant, et une note enchaînée à la suivante fait coïncider une
// fin avec un début.
function buildSnapTimes(notes) {
  const times = [];
  for (const note of notes) times.push(note.time, note.endTime);
  times.sort((a, b) => a - b);

  const unique = [];
  for (const time of times) {
    if (!unique.length || time - unique[unique.length - 1] > 1e-3) {
      unique.push(time);
    }
  }
  return unique;
}

// Transforme les changements de contrôle MIDI CC64 en périodes pendant
// lesquelles la pédale de sustain est maintenue. Aucun intervalle n'est créé si
// le fichier ne fournit pas lui-même ces événements.
function extractPedalIntervals(midi, duration) {
  const events = [];

  midi.tracks.forEach((track, trackIndex) => {
    const byNumber = track.controlChanges?.[64];
    const byName = track.controlChanges?.sustain;
    const sustainEvents = byNumber?.length ? byNumber : byName || [];

    for (const event of sustainEvents) {
      if (!Number.isFinite(event.time) || !Number.isFinite(event.value)) continue;
      events.push({
        time: Math.max(0, Math.min(duration, event.time)),
        value: event.value,
        trackIndex,
      });
    }
  });

  if (events.length === 0) return [];

  events.sort(
    (a, b) => a.time - b.time || a.trackIndex - b.trackIndex
  );

  const downTracks = new Set();
  const intervals = [];
  let intervalStart = null;
  let index = 0;

  // Les événements ayant exactement le même temps sont regroupés afin qu'un
  // relâchement et un nouvel appui simultanés ne créent pas de coupure visuelle.
  while (index < events.length) {
    const time = events[index].time;
    const wasDown = downTracks.size > 0;

    while (index < events.length && events[index].time === time) {
      const event = events[index];
      if (event.value >= 0.5) {
        downTracks.add(event.trackIndex);
      } else {
        downTracks.delete(event.trackIndex);
      }
      index++;
    }

    const isDown = downTracks.size > 0;
    if (!wasDown && isDown) {
      intervalStart = time;
    } else if (wasDown && !isDown && intervalStart !== null) {
      if (time > intervalStart) {
        intervals.push({ start: intervalStart, end: time });
      }
      intervalStart = null;
    }
  }

  if (downTracks.size > 0 && intervalStart !== null && duration > intervalStart) {
    intervals.push({ start: intervalStart, end: duration });
  }

  return intervals;
}

// ----------------------------------------------------------------------------
//  Débuts de mesure à partir du tempo et de la signature rythmique.
// ----------------------------------------------------------------------------
function computeMeasures(midi, ppq, duration) {
  const measures = [];
  const sigs =
    midi.header.timeSignatures.length > 0
      ? midi.header.timeSignatures
      : [{ ticks: 0, timeSignature: [4, 4] }];

  const endTicks = midi.header.secondsToTicks
    ? midi.header.secondsToTicks(duration)
    : ppq * 4 * 200;

  for (let i = 0; i < sigs.length; i++) {
    const sig = sigs[i];
    const [num, den] = sig.timeSignature;
    const ticksPerMeasure = (ppq * num * 4) / den;
    const startTicks = sig.ticks;
    const nextTicks = i + 1 < sigs.length ? sigs[i + 1].ticks : endTicks;

    for (let t = startTicks; t < nextTicks; t += ticksPerMeasure) {
      measures.push(midi.header.ticksToSeconds(t));
    }
  }
  if (measures.length === 0) measures.push(0);
  return measures;
}

function lowerBound(items, target, valueOf) {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (valueOf(items[middle]) < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

function upperBound(items, target, valueOf) {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (valueOf(items[middle]) <= target) low = middle + 1;
    else high = middle;
  }
  return low;
}

const noteStart = (note) => note.time;
const measureTime = (time) => time;
const snapTime = (time) => time;
const pedalStart = (interval) => interval.start;

// Où poser une borne glissée à `time` : sur le début ou la fin de note la plus
// proche si le doigt en est assez près, sinon là où il est. Poser une borne au
// pixel près est impossible au doigt, et une borne posée « à peu près » coupe
// une note en deux — le passage commence alors sur une note déjà commencée,
// que le mode Attente n'attendra jamais.
function snapBoundTime(time) {
  const times = state.song?.snapTimes;
  if (!times?.length) return { time, snapped: false };

  // Les deux instants qui encadrent le doigt suffisent : la liste est triée.
  const after = lowerBound(times, time, snapTime);
  let best = null;
  for (const index of [after - 1, after]) {
    const candidate = times[index];
    if (candidate === undefined) continue;
    if (best === null || Math.abs(candidate - time) < Math.abs(best - time)) {
      best = candidate;
    }
  }

  if (best === null || Math.abs(best - time) > SNAP_GRAB_PX / PIXELS_PER_SECOND) {
    return { time, snapped: false };
  }
  return { time: best, snapped: true };
}

// ----------------------------------------------------------------------------
//  Rendu
// ----------------------------------------------------------------------------
function draw() {
  const w = layout.width;
  const h = layout.height;

  ctx.fillStyle = COLORS.background;
  ctx.fillRect(0, 0, w, h);

  drawKeyboardColumns(w, h);
  drawDoMiLines(w, h);

  if (state.song) {
    // Le « rouleau » de notes est limité à la zone au-dessus du clavier : une
    // note qui franchit la ligne de lecture est « consommée » par les touches.
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, w, keyboardTop());
    ctx.clip();
    const earliestVisibleEnd =
      screenYToTime(h + 50) - state.song.maxNoteDuration;
    const latestVisibleStart = screenYToTime(-50);
    const firstVisibleNote = lowerBound(
      state.song.notes,
      earliestVisibleEnd,
      noteStart
    );
    const afterLastVisibleNote = upperBound(
      state.song.notes,
      latestVisibleStart,
      noteStart
    );
    // Écran noir : ni notes, ni mesures, ni bornes. Rien à suivre.
    const veil = activeVeil();
    if (veil !== VEIL_BLACK) drawMeasureLines(w, h);
    drawNotes(firstVisibleNote, afterLastVisibleNote);
    if (!isFromMemory(veil)) drawPedalCues(w);
    if (veil !== VEIL_BLACK) drawPracticeSection(w, h);
    ctx.restore();
  }

  drawKeyboard(w, h);
  drawPlayhead(w, h);
}

function drawKeyboardColumns(w, h) {
  for (let m = MIDI_LOW; m <= MIDI_HIGH; m++) {
    if (isWhite(m)) continue;
    const g = noteGeometry(m);
    ctx.fillStyle = COLORS.blackKey;
    ctx.fillRect(g.x, 0, g.width, h);
  }
}

// Repères verticaux : à GAUCHE de chaque Do, à DROITE de chaque Mi
function drawDoMiLines(w, h) {
  ctx.strokeStyle = COLORS.gridDoMi;
  ctx.lineWidth = 1;
  ctx.beginPath();

  for (let m = MIDI_LOW; m <= MIDI_HIGH; m++) {
    const pc = pitchClass(m);
    if (pc === 0) {
      const x = crisp(whiteLeftEdge(m));
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
    } else if (pc === 4) {
      const x = crisp(whiteLeftEdge(m) + whiteKeyWidth());
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
    }
  }
  ctx.stroke();

  ctx.fillStyle = COLORS.label;
  ctx.font = "10px system-ui, sans-serif";
  const labelY = keyboardTop() - 4;
  for (let m = MIDI_LOW; m <= MIDI_HIGH; m++) {
    if (pitchClass(m) === 0) {
      const octave = Math.floor(m / 12) - 1;
      ctx.fillText(`C${octave}`, whiteLeftEdge(m) + 2, labelY);
    }
  }
}

// Repères horizontaux : débuts de mesure
function drawMeasureLines(w, h) {
  ctx.strokeStyle = COLORS.gridMeasure;
  ctx.lineWidth = 1;
  ctx.fillStyle = COLORS.label;
  ctx.font = "10px system-ui, sans-serif";

  const first = lowerBound(
    state.song.measures,
    screenYToTime(h + 20),
    measureTime
  );
  const afterLast = upperBound(
    state.song.measures,
    screenYToTime(-20),
    measureTime
  );

  ctx.beginPath();
  for (let i = first; i < afterLast; i++) {
    const y = crisp(timeToScreenY(state.song.measures[i]));
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
  }
  ctx.stroke();

  for (let i = first; i < afterLast; i++) {
    const y = timeToScreenY(state.song.measures[i]);
    ctx.fillText(`${i + 1}`, 4, y - 3);
  }
}

// Notes : rectangles arrondis colorés par main, surbrillance si en cours.
// En sous-mode Travail, l'autre main reste visible : elle est jouée en
// accompagnement. La note attendue est cerclée de blanc.
function drawNotes(first, afterLast) {
  const h = layout.height;
  const now = state.currentTime;
  const practice = state.practice;
  const separateHands = practice.enabled && practice.hand !== "both";
  const waiting = practice.enabled && practice.waiting;
  const veiled = activeVeil() !== VEIL_NONE;

  for (let index = first; index < afterLast; index++) {
    if (veiled && practice.hidden[index]) continue;
    const n = state.song.notes[index];
    const yBottom = timeToScreenY(n.time);
    const yTop = timeToScreenY(n.endTime);
    if (yBottom < -50 || yTop > h + 50) continue;

    const worked = !separateHands || n.hand === practice.hand;
    const g = noteGeometry(n.midi);
    const isRight = n.hand === "right";
    const isActive = now >= n.time && now <= n.endTime;
    const isBlackKey = !g.white; // dièse/bémol -> teinte plus foncée
    const isExpected =
      waiting &&
      practice.waiting.remaining.has(n.midi) &&
      Math.abs(n.time - now) < 0.05;

    if (!worked) ctx.globalAlpha = ACCOMPANY_ALPHA;
    ctx.fillStyle = isRight
      ? isBlackKey
        ? COLORS.rightHandDark
        : COLORS.rightHand
      : isBlackKey
      ? COLORS.leftHandDark
      : COLORS.leftHand;
    const pad = 1;
    traceNoteRect(
      g.x + pad,
      yTop,
      Math.max(2, g.width - pad * 2),
      Math.max(3, yBottom - yTop),
      4
    );
    ctx.fill();

    if (isExpected) {
      ctx.strokeStyle = COLORS.expected;
      ctx.lineWidth = 2.5;
      ctx.stroke();
    } else if (isActive) {
      ctx.strokeStyle = COLORS.active;
      ctx.lineWidth = 1.25;
      ctx.stroke();
    }
    if (!worked) ctx.globalAlpha = 1;
  }
}

// Bornes du passage travaillé : ce qui est hors du passage est assombri (et
// non masqué — on doit voir ce qui précède et ce qui suit), les deux bornes
// portent une poignée saisissable au doigt.
function drawPracticeSection(w, h) {
  const practice = state.practice;
  if (!practice.enabled) return;
  // Pendant la création, seul le début déjà choisi est dessiné : le passage
  // précédent ne doit pas se confondre avec celui qu'on est en train de poser.
  if (practice.draft) {
    drawDraftStart(w, h, practice.draft);
    return;
  }

  const section = activeSection();
  if (!section) return;

  const yEnd = timeToScreenY(section.endSeconds);
  const yStart = timeToScreenY(section.startSeconds);

  ctx.fillStyle = COLORS.outside;
  if (yEnd > 0) ctx.fillRect(0, 0, w, Math.min(h, yEnd));
  if (yStart < h) ctx.fillRect(0, Math.max(0, yStart), w, h - Math.max(0, yStart));

  const snapped = state.practice.snappedBound;
  drawBoundLine(w, yStart, snapped === "start");
  drawBoundLine(w, yEnd, snapped === "end");

  drawBoundHandle(4, yStart, "début");
  drawBoundHandle(4, yEnd, section.title);
}

// Assombrit ce qui précède le début choisi. La fin n'existe pas encore :
// tout ce qui est au-dessus du trait reste lisible, c'est là qu'on touche.
function drawDraftStart(w, h, draft) {
  if (draft.startSeconds === null) return;
  const yStart = timeToScreenY(draft.startSeconds);
  ctx.fillStyle = COLORS.outside;
  if (yStart < h) {
    ctx.fillRect(0, Math.max(0, yStart), w, h - Math.max(0, yStart));
  }
  drawBoundLine(w, yStart, false);
  // Tout près du clavier, le libellé resterait coupé par le rouleau : on le
  // remonte pour qu'il tienne au-dessus de la ligne de lecture.
  const handleY = Math.min(yStart, keyboardTop() - 12);
  drawBoundHandle(4, handleY, "début");
}

// Une borne calée sur un début ou une fin de note change de couleur et
// s'épaissit : sans ce signal, rien ne distingue à l'œil une borne aimantée
// d'une borne posée à deux pixels de la note.
function drawBoundLine(w, y, snapped) {
  ctx.strokeStyle = snapped ? COLORS.boundSnapped : COLORS.bound;
  ctx.lineWidth = snapped ? 3 : 2;
  line(0, crisp(y), w, crisp(y));
}

function drawBoundHandle(x, y, label) {
  ctx.font = "11px system-ui, sans-serif";
  const width = Math.min(layout.width - 8, ctx.measureText(label).width + 14);
  ctx.fillStyle = COLORS.bound;
  roundRect(x, y - 8, width, 16, 4);
  ctx.fill();
  ctx.fillStyle = "#1b1b1b";
  ctx.fillText(label, x + 7, y + 4);
}

// Repères de pédale : une ligne violette matérialise la durée de l'appui.
// L'icône de pédale descend jusqu'à la ligne de lecture, puis reste allumée
// pendant l'appui ; le chevron indique le moment du relâchement.
function drawPedalCues(w) {
  const intervals = state.song?.pedalIntervals;
  if (!intervals?.length) return;

  const bottom = keyboardTop();
  const x = Math.max(14, w - 18);
  let pedalIsDown = false;
  const first = lowerBound(
    intervals,
    screenYToTime(bottom + 7) - state.song.maxPedalDuration,
    pedalStart
  );
  const afterLast = upperBound(
    intervals,
    screenYToTime(-7),
    pedalStart
  );

  ctx.save();
  ctx.strokeStyle = COLORS.pedal;
  ctx.lineWidth = 4;
  ctx.lineCap = "round";

  for (let index = first; index < afterLast; index++) {
    const interval = intervals[index];
    const pressY = timeToScreenY(interval.start);
    const releaseY = timeToScreenY(interval.end);

    if (pressY >= 0 && releaseY <= bottom) {
      const visibleTop = Math.max(0, releaseY);
      const visibleBottom = Math.min(bottom, pressY);
      if (visibleBottom >= visibleTop) {
        line(x, visibleTop, x, visibleBottom);
      }
    }

    if (pressY >= 7 && pressY <= bottom - 7) {
      drawPedalPressCue(x, pressY);
    }
    if (releaseY >= 7 && releaseY <= bottom - 7) {
      drawPedalReleaseCue(x, releaseY);
    }

    if (
      state.currentTime >= interval.start &&
      state.currentTime < interval.end
    ) {
      pedalIsDown = true;
    }
  }

  if (pedalIsDown) {
    drawPedalPressCue(x, bottom - 13, true);
  }

  ctx.restore();
}

function drawPedalPressCue(x, y, active = false) {
  ctx.save();
  ctx.translate(x, y);
  ctx.fillStyle = COLORS.pedal;
  if (active && !PERFORMANCE_PROFILE.constrained) {
    ctx.shadowColor = COLORS.pedal;
    ctx.shadowBlur = 10;
  }
  ctx.beginPath();
  ctx.moveTo(-8, 4);
  ctx.lineTo(-5, -4);
  ctx.quadraticCurveTo(0, -6, 6, -4);
  ctx.lineTo(9, 4);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function drawPedalReleaseCue(x, y) {
  ctx.save();
  ctx.translate(x, y);
  ctx.strokeStyle = COLORS.pedal;
  ctx.lineWidth = 2;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.beginPath();
  ctx.moveTo(-6, 3);
  ctx.lineTo(0, -3);
  ctx.lineTo(6, 3);
  ctx.stroke();
  ctx.restore();
}

// ----------------------------------------------------------------------------
//  Clavier de piano en bas de l'écran
//
//  - Chaque touche est alignée horizontalement avec sa colonne de notes.
//  - Une touche s'illumine (vert / bleu) tant qu'une note de la main
//    correspondante est « en cours » à la position de lecture.
//  - Un clic joue le son et assombrit brièvement la touche (state.pressedKeys).
// ----------------------------------------------------------------------------

// Code numérique par note MIDI : touches actuellement traversées par une note.
function computeActiveKeys() {
  const active = state.activeKeys;
  active.fill(ACTIVE_NONE);
  if (!state.song) return active;

  const now = state.currentTime;
  const first = lowerBound(
    state.song.notes,
    now - state.song.maxNoteDuration,
    noteStart
  );
  const afterLast = upperBound(state.song.notes, now, noteStart);
  const practice = state.practice;
  const veiled = activeVeil() !== VEIL_NONE;
  for (let index = first; index < afterLast; index++) {
    // Une touche qui s'allume donnerait la note qu'on vient d'effacer.
    if (veiled && practice.hidden[index]) continue;
    const note = state.song.notes[index];
    if (now > note.endTime) continue;
    // En mode Attente, la touche cherchée ne s'allume pas d'elle-même : ce
    // serait donner la réponse, et l'aide du § 7 n'aurait plus lieu d'être.
    // Elle s'allume dès qu'elle est jouée, ce qui vaut retour immédiat.
    if (practice.waiting?.remaining.has(note.midi)) continue;
    active[note.midi] = note.hand === "right" ? ACTIVE_RIGHT : ACTIVE_LEFT;
  }
  return active;
}

function drawKeyboard(w, h) {
  const top = keyboardTop();
  const kbH = h - top;
  const active = computeActiveKeys();
  const wkW = whiteKeyWidth();

  // Feutrine + ombre sous la ligne de lecture
  ctx.fillStyle = "#05070a";
  ctx.fillRect(0, top, w, kbH);
  ctx.fillStyle = "#b23a2e"; // bandeau « feutrine » rouge, signature Synthesia
  ctx.fillRect(0, top, w, 3);

  // Touches blanches (en premier : les noires se dessinent par-dessus)
  for (let m = MIDI_LOW; m <= MIDI_HIGH; m++) {
    if (isWhite(m)) {
      drawWhiteKey(whiteIndex(m) * wkW, top + 3, wkW, kbH - 3, m, active);
    }
  }

  // Repères d'octave (Do) sur les touches blanches correspondantes
  ctx.fillStyle = "#9b927f";
  ctx.font = "9px system-ui, sans-serif";
  ctx.textAlign = "center";
  for (let m = MIDI_LOW; m <= MIDI_HIGH; m++) {
    if (pitchClass(m) === 0) {
      const oct = Math.floor(m / 12) - 1;
      ctx.fillText(`C${oct}`, whiteIndex(m) * wkW + wkW / 2, h - 5);
    }
  }
  ctx.textAlign = "left";

  // Touches noires par-dessus
  const bkH = (kbH - 3) * 0.62;
  for (let m = MIDI_LOW; m <= MIDI_HIGH; m++) {
    if (!isWhite(m)) {
      const g = noteGeometry(m);
      drawBlackKey(g.x, top + 3, g.width, bkH, m, active);
    }
  }

  drawPracticeKeyCues();
}

// Aide et fausses notes du mode Attente. L'aide n'apparaît qu'après plusieurs
// échecs sur le même accord (plan/06 § 7) ; la note fausse est signalée
// brièvement, sans faire reculer le morceau ni passer la note.
function drawPracticeKeyCues() {
  const practice = state.practice;
  if (!practice.enabled) return;
  for (const midi of practice.hintKeys) paintKey(midi, COLORS.hintKey, 0.75);
  for (const midi of practice.wrongKeys) paintKey(midi, COLORS.wrongKey, 0.8);
}

function paintKey(midi, color, alpha) {
  if (midi < MIDI_LOW || midi > MIDI_HIGH) return;
  const top = keyboardTop();
  const kbH = layout.height - top;
  const g = noteGeometry(midi);
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.fillStyle = color;
  if (g.white) fillBottomRounded(g.x + 0.5, top + 3, g.width - 1, kbH - 3, 4);
  else fillBottomRounded(g.x, top + 3, g.width, (kbH - 3) * 0.62, 3);
  ctx.restore();
}

function drawWhiteKey(x, top, w, kbH, midi, active) {
  ctx.fillStyle = layout.whiteGradients[active[midi]];
  fillBottomRounded(x + 0.5, top, w - 1, kbH, 4);

  if (state.pressedKeys.has(midi)) {
    ctx.fillStyle = "rgba(0, 0, 0, 0.32)";
    fillBottomRounded(x + 0.5, top, w - 1, kbH, 4);
  }
}

function drawBlackKey(x, top, w, bkH, midi, active) {
  ctx.fillStyle = layout.blackGradients[active[midi]];
  fillBottomRounded(x, top, w, bkH, 3);

  if (state.pressedKeys.has(midi)) {
    ctx.fillStyle = "rgba(0, 0, 0, 0.45)";
    fillBottomRounded(x, top, w, bkH, 3);
  }
}

// Rectangle aux coins inférieurs arrondis (le haut reste droit, accolé au roll)
function roundRectBottom(x, y, w, hgt, r) {
  const rr = Math.min(r, w / 2, hgt / 2);
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x + w, y);
  ctx.lineTo(x + w, y + hgt - rr);
  ctx.arcTo(x + w, y + hgt, x + w - rr, y + hgt, rr);
  ctx.lineTo(x + rr, y + hgt);
  ctx.arcTo(x, y + hgt, x, y + hgt - rr, rr);
  ctx.closePath();
}

// Touche MIDI sous le point (x, y) du clavier, ou null hors zone clavier.
// On teste d'abord les touches noires (au-dessus), puis les blanches.
function keyAtPosition(x, y) {
  const top = keyboardTop();
  if (y < top) return null;

  const bkH = (layout.height - top - 3) * 0.62;
  if (y <= top + 3 + bkH) {
    for (let m = MIDI_LOW; m <= MIDI_HIGH; m++) {
      if (isWhite(m)) continue;
      const g = noteGeometry(m);
      if (x >= g.x && x <= g.x + g.width) return m;
    }
  }

  let idx = Math.floor(x / whiteKeyWidth());
  let i = 0;
  for (let m = MIDI_LOW; m <= MIDI_HIGH; m++) {
    if (!isWhite(m)) continue;
    if (i === idx) return m;
    i++;
  }
  return null;
}

// Joue la note cliquée et l'assombrit le temps d'une pression.
async function pressKey(midi) {
  const session = state;
  notePlayed(midi);
  session.pressedKeys.add(midi);
  scheduleDraw();
  const timer = setTimeout(() => {
    session.keyPressTimers.delete(timer);
    if (session.stopped) return;
    session.pressedKeys.delete(midi);
    scheduleDraw();
  }, KEY_PRESS_MS);
  session.keyPressTimers.add(timer);

  try {
    // Quitter le mode pendant le chargement des échantillons ne doit pas faire
    // sonner la note après coup : `playNote` abandonne si la chaîne est libérée.
    await session.audio.playNote(midi);
  } catch (error) {
    console.error("Impossible de jouer la note.", error);
  }
}

// Ligne de lecture (curseur) fixe + petits repères triangulaires
function drawPlayhead(w, h) {
  const y = playheadY();

  ctx.save();
  ctx.strokeStyle = COLORS.cursor;
  ctx.lineWidth = 2;
  if (!PERFORMANCE_PROFILE.constrained) {
    ctx.shadowColor = COLORS.cursor;
    ctx.shadowBlur = 8;
  }
  line(0, crisp(y), w, crisp(y));
  ctx.restore();

  // Triangles aux extrémités
  ctx.fillStyle = COLORS.cursor;
  triangle(0, y, 9, 1);
  triangle(w, y, 9, -1);
}

// --- Utilitaires de dessin --------------------------------------------------
function line(x1, y1, x2, y2) {
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
}

function triangle(x, y, size, dir) {
  ctx.beginPath();
  ctx.moveTo(x, y - size);
  ctx.lineTo(x + size * dir, y);
  ctx.lineTo(x, y + size);
  ctx.closePath();
  ctx.fill();
}

function crisp(v) {
  return Math.round(v) + 0.5;
}

function roundRect(x, y, w, hgt, r) {
  const rr = Math.min(r, w / 2, hgt / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + hgt, rr);
  ctx.arcTo(x + w, y + hgt, x, y + hgt, rr);
  ctx.arcTo(x, y + hgt, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

// Notes du rouleau. Profil bas : rectangle, le chemin reste en place pour
// le contour blanc de la note en cours.
function traceNoteRect(x, y, w, hgt, r) {
  if (PERFORMANCE_PROFILE.constrained) {
    ctx.beginPath();
    ctx.rect(x, y, w, hgt);
    return;
  }
  roundRect(x, y, w, hgt, r);
}

function fillBottomRounded(x, y, w, hgt, r) {
  if (PERFORMANCE_PROFILE.constrained) {
    ctx.fillRect(x, y, w, hgt);
    return;
  }
  roundRectBottom(x, y, w, hgt, r);
  ctx.fill();
}

function drawImmediately() {
  if (!isRunning()) return;
  if (state.pendingDraw !== null) {
    cancelAnimationFrame(state.pendingDraw);
    state.pendingDraw = null;
  }
  // Le dessin immédiat annule l'image programmée : il doit reprendre à son
  // compte le rafraîchissement d'interface qu'elle portait, sinon il est perdu.
  // C'est ce qui laissait le curseur de position et l'horloge sur l'ancienne
  // position après un saut à l'arrêt (choix d'un passage, passage créé plus
  // loin), alors que le rouleau, lui, avait bien sauté.
  if (state.pendingUiSync) {
    state.pendingUiSync = false;
    syncTransportUI(true);
  }
  draw();
}

function scheduleDraw(syncUi = false) {
  if (!isRunning()) return;
  if (syncUi) state.pendingUiSync = true;
  if (state.pendingDraw !== null) return;

  state.pendingDraw = requestAnimationFrame(() => {
    if (!isRunning()) return;
    state.pendingDraw = null;
    const shouldSyncUi = state.pendingUiSync;
    state.pendingUiSync = false;
    if (shouldSyncUi) syncTransportUI(true);
    draw();
  });
}

// ----------------------------------------------------------------------------
//  Position de lecture (source de vérité) + synchronisation UI
// ----------------------------------------------------------------------------
function songDuration() {
  return state.song ? state.song.duration : 0;
}

// Définit la position courante (clamp [0, durée]) et redessine.
function setTime(t, { fromTransport = false } = {}) {
  state.currentTime = Math.max(0, Math.min(songDuration(), t));

  // Si on déplace manuellement le curseur pendant la lecture, on repositionne
  // le transport audio pour rester synchronisé.
  if (!fromTransport && state.isPlaying) {
    cancelTest(); // sauter ailleurs, ce n'est plus jouer le passage d'un trait
    Tone.Transport.seconds = state.currentTime / state.speed;
  }

  if (fromTransport) {
    syncTransportUI();
    drawImmediately();
  } else {
    scheduleDraw(true);
  }
}

function syncTransportUI(force = false) {
  const seek = document.getElementById("seek");
  const label = document.getElementById("timeLabel");
  const now = performance.now();
  if (
    force ||
    now - state.lastTransportUiUpdate >=
      PERFORMANCE_PROFILE.transportUiInterval
  ) {
    seek.value = String(state.currentTime);
    state.lastTransportUiUpdate = now;
  }

  const text = `${fmt(state.currentTime)} / ${fmt(songDuration())}`;
  if (label.textContent !== text) label.textContent = text;
}

function fmt(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, "0")}`;
}

// ----------------------------------------------------------------------------
//  Audio (Tone.js)
//
//  L'échantillonneur lui-même vit dans `audio.js`, partagé avec les autres
//  fonctionnalités. Reste ici ce qui est propre au mode : la planification du
//  morceau sur le Transport (Tone.Part).
// ----------------------------------------------------------------------------

// (Re)construit le « Part » Tone qui planifie toutes les notes du morceau.
function disposePart() {
  if (state.part) {
    state.part.dispose();
    state.part = null;
  }
  Tone.Transport.cancel();
}

// Coupe le son et libère la chaîne audio de la session : appelée par `stop()`,
// elle garantit qu'aucune note ne continue après un changement de mode.
function disposeAudio() {
  disposePart(); // annule aussi les évènements planifiés sur le Transport
  // Le Transport est partagé par tous les modes : une boucle laissée active
  // ferait rejouer sans fin le premier exercice du mode suivant.
  Tone.Transport.loop = false;
  Tone.Transport.stop();
  state.audio.dispose();
}

function buildPart() {
  const session = state;
  disposePart();
  if (!session.song || !session.audio.ready) return;

  // Les évènements sont planifiés sur l'échelle de temps (dilatée) du Transport :
  // un morceau plus lent étire chaque note sur davantage de secondes réelles.
  const events = session.song.notes
    .filter((n) => isAudibleNote(n, session))
    .map((n) => ({
      time: n.time / session.speed,
      note: midiToNote(n.midi),
      duration: n.duration / session.speed,
      velocity: n.velocity,
    }));

  if (events.length === 0) return;

  session.part = new Tone.Part((time, value) => {
    session.audio.sampler?.triggerAttackRelease(
      value.note,
      value.duration,
      time,
      value.velocity
    );
  }, events);
  session.part.start(0); // les évènements suivent le temps du Transport
}

async function play() {
  const session = state;
  if (!session.song || session.isPlaying || session.playPending) return;
  session.playPending = true;
  try {
    await session.audio.ensureReady();
    // L'utilisateur a pu revenir à l'accueil pendant le chargement audio.
    // Une création de passage demandée entre-temps garde le rouleau immobile.
    // De même pour un bilan : le passage ne repart qu'une fois refermé.
    if (session.stopped || isRollHeld(session.practice)) return;
    if (!state.part) buildPart();

    // Reprise depuis le début si on est à la fin
    if (state.currentTime >= songDuration() - 1e-3) setTime(0);

    // En sous-mode Travail, la lecture est limitée au passage actif : jouer
    // depuis une position hors bornes ramène au début du passage.
    const bounds = sectionBounds();
    if (
      state.practice.enabled &&
      (state.currentTime < bounds.startSeconds ||
        state.currentTime >= bounds.endSeconds - 1e-3)
    ) {
      setTime(bounds.startSeconds);
    }
    beginPracticeRun();

    Tone.Transport.seconds = state.currentTime / state.speed;
    applyLoopPoints();
    Tone.Transport.start();
    state.isPlaying = true;
    state.lastVisualFrame = -Infinity;
    updatePlayButton();
    if (state.animationFrame !== null) {
      cancelAnimationFrame(state.animationFrame);
    }
    state.animationFrame = requestAnimationFrame(tick);
  } catch (error) {
    console.error("Impossible d'initialiser l'audio.", error);
  } finally {
    session.playPending = false;
  }
}

function pause({ refresh = true } = {}) {
  // Une attente en cours a déjà figé la position exacte : relire le Transport
  // la décalerait de la fraction de frame écoulée avant le gel.
  if (state.isPlaying && !state.practice.waiting) {
    state.currentTime = Math.max(
      0,
      Math.min(songDuration(), Tone.Transport.seconds * state.speed)
    );
  }
  leaveWait({ resume: false });
  Tone.Transport.pause();
  state.isPlaying = false;
  if (state.animationFrame !== null) {
    cancelAnimationFrame(state.animationFrame);
    state.animationFrame = null;
  }
  updatePlayButton();
  if (refresh) {
    syncTransportUI(true);
    drawImmediately();
  }
}

function togglePlay() {
  // En Travail, la lecture reste allumée : le bouton ne sert plus à la couper.
  // S'il est encore à l'arrêt (audio pas prêt, morceau qui vient de changer),
  // l'appui la relance.
  if (state.practice.enabled) {
    // La création vise une note : relancer la lecture ferait défiler le rouleau
    // sous le doigt. Annuler ou poser la fin relance.
    if (isRollHeld(state.practice)) return;
    if (!state.isPlaying) play();
    return;
  }
  state.isPlaying ? pause() : play();
}

// Le Travail emporte la lecture avec lui. Appelé à l'ouverture du sous-mode
// et après chaque changement de morceau, tant que le Travail est ouvert.
function ensurePracticePlaying() {
  if (
    !state?.practice.enabled ||
    !state.song ||
    state.isPlaying ||
    state.playPending ||
    isRollHeld(state.practice)
  ) {
    return;
  }
  play();
}

// Change la vitesse de lecture sans perdre la position courante (en temps
// morceau). On replanifie les évènements à la nouvelle échelle et on réaligne
// le Transport.
function setSpeed(speed) {
  // Un test se joue à un seul tempo : en changer l'annule.
  cancelTest();
  state.speed = speed;
  updateSpeedLabel();
  if (state.audio.ready) {
    buildPart();
    Tone.Transport.seconds = state.currentTime / state.speed;
  }
  // Les bornes de boucle sont exprimées en secondes de Transport : elles
  // suivent le tempo de travail.
  applyLoopPoints();
}

// Vitesse de lecture et tempo de travail (06) sont le même réglage : une seule
// commande dans la barre, donc un seul affichage, en pourcentage.
function updateSpeedLabel() {
  const el = document.getElementById("speedValue");
  if (el) el.textContent = `${tempoPercent()} %`;
}

function updatePlayButton() {
  const button = document.getElementById("playBtn");
  if (!button) return;
  const practiceOn = Boolean(state?.practice.enabled);
  // En Travail le bouton reste enfoncé, même pendant le court instant où
  // l'audio n'a pas encore démarré : c'est un état du sous-mode, pas un
  // interrupteur.
  button.textContent = state?.isPlaying || practiceOn ? "⏸" : "▶";
  button.setAttribute("aria-pressed", String(practiceOn));
  button.setAttribute(
    "aria-label",
    practiceOn ? "Lecture en cours" : "Lecture / Pause"
  );
}

// Boucle d'animation pendant la lecture : suit le transport audio
function tick(frameTime) {
  if (!isRunning()) return;
  state.animationFrame = null;
  if (!state.isPlaying || state.practice.waiting) return;

  const transportTime = Math.max(
    0,
    Math.min(songDuration(), Tone.Transport.seconds * state.speed)
  );
  const practice = state.practice;
  const bounds = sectionBounds();

  // --- Sous-mode Travail : bouclage, fin de passage, attente ----------------
  if (practice.enabled) {
    // Le Transport reboucle lui-même (loopStart/loopEnd) : on ne fait que
    // constater le retour en arrière pour compter le tour et le juger.
    if (transportTime < practice.lastTransportTime - 0.05) {
      completeRun();
      beginPracticeRun(bounds.startSeconds);
      state.lastVisualFrame = -Infinity;
    }
    practice.lastTransportTime = transportTime;

    if (isFreeTestRunning()) {
      Tone.Transport.pause(); // plus d'horloge : le tempo est celui des mains
      return;
    }
    if (practice.test?.started) {
      // Non bornée par la durée du morceau : la dernière note a droit au même
      // retard que les autres.
      if (Tone.Transport.seconds * state.speed >= practice.test.endTime) {
        finishTest();
        return;
      }
    } else if (enterWaitIfDue(transportTime)) return;
    else if (isFreeTempo() && !practice.test && practice.groups.length > 0) {
      if (practice.nextGroup < 0 || practice.nextGroup >= practice.groups.length) {
        // Dernière note jouée : rien à attendre du rouleau, on reprend au début.
        completeRun();
        setTime(bounds.startSeconds);
        beginPracticeRun(bounds.startSeconds);
        state.animationFrame = requestAnimationFrame(tick);
        return;
      }
    }
  }

  const reachedEnd =
    !practice.test?.started && transportTime >= songDuration() - 1e-3;

  if (
    reachedEnd ||
    frameTime - state.lastVisualFrame >=
      PERFORMANCE_PROFILE.minFrameInterval
  ) {
    state.lastVisualFrame = frameTime;
    setTime(transportTime, { fromTransport: true });
  } else {
    state.currentTime = transportTime;
  }

  if (reachedEnd) {
    // Un morceau vide n'a pas de début auquel revenir : on s'arrête, sinon
    // chaque image compterait un tour.
    if (practice.enabled && bounds.endSeconds > bounds.startSeconds + 1e-2) {
      // Pas de pause : la lecture fait partie du Travail. On reprend au début
      // du passage (du morceau entier, s'il n'y a pas de passage).
      completeRun();
      const start = bounds.startSeconds;
      state.currentTime = start;
      Tone.Transport.seconds = start / state.speed;
      beginPracticeRun(start);
      syncTransportUI(true);
      drawImmediately();
      state.lastVisualFrame = -Infinity;
      state.animationFrame = requestAnimationFrame(tick);
      return;
    }
    pause({ refresh: false });
    syncTransportUI(true);
    return;
  }
  state.animationFrame = requestAnimationFrame(tick);
}

// ============================================================================
//  Sous-mode Travail — Feature 06
//
//  Passages, main travaillée et tempo de travail, posés sur le lecteur
//  existant (plan/06 § 4). La lecture, la boucle, l'accompagnement et
//  l'attente ne se coupent pas : le rouleau avance, un passage se répète,
//  l'autre main est jouée, et l'on s'arrête sur chaque note de la main
//  travaillée.
//  Ce qui se calcule sans écran vit dans `song-practice.js` ; ce qui suit
//  relie ces règles au Transport, au rouleau et à la barre de commandes.
// ============================================================================

function activeSection() {
  const practice = state.practice;
  if (!practice.enabled || !practice.sectionId) return null;
  return practice.sections.find((s) => s.id === practice.sectionId) ?? null;
}

// Bornes réellement travaillées : celles du passage actif, ou le morceau entier.
function sectionBounds() {
  const section = activeSection();
  const duration = songDuration();
  if (!section) return { startSeconds: 0, endSeconds: duration };
  return {
    startSeconds: Math.min(section.startSeconds, duration),
    endSeconds: Math.min(section.endSeconds, duration),
  };
}

// Le tempo de travail et le curseur de vitesse sont la même chose vue de deux
// façons (plan/06 § 8) : 70 % = 0,7×.
function tempoPercent() {
  return Math.round(state.speed * 100);
}

// L'autre main est jouée par l'application. La main travaillée ne l'est pas :
// c'est l'utilisateur qui la joue, et le rouleau attend sa note.
function isAudibleNote(note, session) {
  const practice = session.practice;
  if (!practice.enabled) return true;
  if (!isWorkedHand(note, practice.hand)) return true;
  return false;
}

// La boucle est toujours voulue, et elle n'a de sens que pour un passage :
// sur « Morceau entier », il n'y a pas de fin à laquelle revenir. Le bilan
// reste muet dans ce cas, faute de tours à compter.
function isLooping() {
  const practice = state.practice;
  return practice.enabled && !practice.test && activeSection() !== null;
}

function applyLoopPoints() {
  if (!isLooping()) {
    Tone.Transport.loop = false;
    return;
  }
  const bounds = sectionBounds();
  if (bounds.endSeconds <= bounds.startSeconds) {
    Tone.Transport.loop = false;
    return;
  }
  // Le bouclage est confié au Transport plutôt qu'à la boucle d'animation :
  // c'est lui qui tient l'horloge audio, et une boucle recalée image par image
  // dériverait de quelques millisecondes à chaque tour (plan/06 § 14).
  Tone.Transport.setLoopPoints(
    bounds.startSeconds / state.speed,
    bounds.endSeconds / state.speed
  );
  Tone.Transport.loop = true;
}

// ----------------------------------------------------------------------------
//  Un tour de passage
// ----------------------------------------------------------------------------
function beginPracticeRun(from = state.currentTime) {
  const practice = state.practice;
  practice.lastTransportTime = from;
  practice.nextGroup = practice.enabled ? firstGateFrom(from) : -1;
}

// Accords attendus du passage, pour la main travaillée uniquement : « les notes
// de la main d'accompagnement ne bloquent jamais le défilement » (plan/06 § 6).
function rebuildGates() {
  const practice = state.practice;
  if (!state.song || !practice.enabled) {
    practice.groups = [];
    practice.nextGroup = -1;
    return;
  }
  practice.groups = groupChords(
    expectedNotes(state.song.notes, sectionBounds(), practice.hand)
  );
  updateHiddenNotes();
  practice.nextGroup = firstGateFrom(state.currentTime);
}

// L'accord exactement à `time` compte encore comme à venir : on s'arrête
// dessus au lieu de le sauter.
function firstGateFrom(time) {
  return nextGroupIndex(state.practice.groups, time, -1e-3);
}

function enterWaitIfDue(transportTime) {
  const practice = state.practice;
  const index = practice.nextGroup;
  if (index < 0 || index >= practice.groups.length) return false;
  const group = practice.groups[index];
  // De mémoire et sans accompagnement, faire patienter jusqu'au passage du
  // rouleau n'aurait aucun sens : on va droit à l'accord suivant.
  if (!isFreeTempo() && transportTime < group.time) return false;

  // Ce qui vient d'être joué un peu en avance compte pour cet accord. S'il est
  // complet, le rouleau ne s'arrête pas du tout.
  const remaining = new Set(group.midis);
  for (const midi of group.midis) {
    if (takeEarlyNote(midi)) remaining.delete(midi);
  }
  if (remaining.size === 0) {
    practice.nextGroup = index + 1;
    startJudging(group);
    return false;
  }

  // Le gel est exact : on ramène le Transport sur l'attaque de l'accord plutôt
  // que de rester à la fraction d'image de dépassement.
  state.currentTime = group.time;
  Tone.Transport.pause();
  Tone.Transport.seconds = group.time / state.speed;
  practice.waiting = { index, remaining, fails: 0 };
  practice.hintKeys.clear();
  if (state.animationFrame !== null) {
    cancelAnimationFrame(state.animationFrame);
    state.animationFrame = null;
  }
  syncTransportUI(true);
  renderPracticeStatus();
  drawImmediately();
  return true;
}

// Reprend le défilement là où il s'était arrêté. `resume: false` sert à
// l'annulation qui s'accompagne d'un arrêt (la pause) : l'attente disparaît
// sans relancer quoi que ce soit. Une annulation qui laisse la lecture en
// cours, elle, doit appeler `resumeFrozenPlayback()` une fois son réglage
// appliqué.
function leaveWait({ resume = true } = {}) {
  const practice = state.practice;
  if (!practice.waiting) return;
  const group = practice.groups[practice.waiting.index];
  if (resume) startJudging(group);
  practice.nextGroup = practice.waiting.index + 1;
  practice.waiting = null;
  practice.hintKeys.clear();
  renderPracticeStatus();
  if (resume) resumeFrozenPlayback();
}

// Relance le Transport et la boucle d'animation qu'une attente avait gelés.
//
// Le gel arrête l'horloge et les images sans toucher à `state.isPlaying` : la
// lecture n'a jamais été interrompue, elle est simplement suspendue à une note.
// Tout ce qui annule l'attente sans passer par la pause — choisir un passage,
// changer de main, éteindre le mode Attente — laissait donc le bouton afficher
// « en lecture » devant un rouleau figé, qu'il fallait débloquer par pause puis
// play. « En lecture sans image programmée » ne peut vouloir dire que ça :
// `tick()` en reprogramme une à chaque passage.
function resumeFrozenPlayback() {
  if (!state.isPlaying || state.animationFrame !== null) return;
  if (isFreeTestRunning()) return; // le rouleau reste immobile jusqu'au bilan
  const practice = state.practice;
  Tone.Transport.seconds = state.currentTime / state.speed;
  Tone.Transport.start();
  state.lastVisualFrame = -Infinity;
  practice.lastTransportTime = state.currentTime;
  state.animationFrame = requestAnimationFrame(tick);
}

// Une note jouée par l'utilisateur, au clavier de l'écran ou au clavier
// physique. En Travail, seule la note attendue fait avancer le rouleau.
function notePlayed(midi, timestamp = performance.now()) {
  const practice = state.practice;
  if (!practice.enabled) return;

  if (isFreeTestRunning()) {
    practice.test.played.push({ midi, time: timestamp / 1000 });
    scheduleFreeEnd();
    return;
  }
  if (practice.test?.started) {
    const lateness = Math.max(0, performance.now() - timestamp) / 1000;
    practice.test.played.push({
      midi,
      time: (Tone.Transport.seconds - lateness) * state.speed,
    });
    return;
  }
  if (!practice.waiting) {
    if (state.isPlaying) practice.recentNotes.set(midi, timestamp);
    return;
  }

  // Mode Attente : la bonne note ouvre la porte, une fausse est signalée sans
  // faire reculer le morceau ni passer la note (plan/06 § 7).
  if (practice.waiting.remaining.delete(midi)) {
    if (practice.waiting.remaining.size === 0) leaveWait();
    else scheduleDraw();
    return;
  }

  practice.waiting.fails++;
  if (practice.waiting.fails >= HELP_AFTER_FAILS) showHint();
  flashWrongKey(midi);
}

// ----------------------------------------------------------------------------
//  Notes effacées par étapes (`song-memory.js`)
// ----------------------------------------------------------------------------

// Le voile se lève pour viser une note et pour lire un bilan : on doit alors
// voir où l'on s'est trompé.
function activeVeil() {
  const practice = state.practice;
  return practice.enabled && !isRollHeld(practice) ? practice.veil : VEIL_NONE;
}

// Plus rien à voir, et pas d'autre main à écouter : personne ne donne le tempo.
function isFreeTempo() {
  const practice = state.practice;
  return practice.enabled && practice.hand === "both" && isFromMemory(practice.veil);
}

function isFreeTestRunning() {
  const { test } = state.practice;
  return Boolean(test?.free && test.started);
}

function updateHiddenNotes() {
  const practice = state.practice;
  if (!state.song) return;
  practice.hidden = hiddenNotes(state.song.notes, {
    veil: practice.veil,
    ...sectionBounds(),
    firstTime: practice.groups[0]?.time ?? 0,
    measures: state.song.measures,
  });
}

function setVeil(veil) {
  state.practice.veil = veil;
  state.practice.lastHints = null;
  restartSection(); // on repart du début : le passage change de règle
  updateHiddenNotes();
  renderPracticeBar();
  drawImmediately();
}

// Montre les touches attendues. Notes effacées, chaque indice est compté : c'est
// ce qui dit si le passage est vraiment su.
function showHint() {
  const practice = state.practice;
  if (!practice.waiting) return;
  const alreadyShown = practice.hintKeys.size > 0;
  for (const midi of practice.waiting.remaining) practice.hintKeys.add(midi);
  if (!alreadyShown && practice.veil !== VEIL_NONE) {
    practice.hints++;
    renderPracticeStatus();
  }
  scheduleDraw();
}

// Une note anticipée ne sert qu'une fois : jouée pour cet accord, elle n'ouvre
// pas aussi le suivant.
function takeEarlyNote(midi) {
  const { recentNotes } = state.practice;
  const playedAt = recentNotes.get(midi);
  if (playedAt === undefined) return false;
  recentNotes.delete(midi);
  return performance.now() - playedAt <= EARLY_NOTE_MS;
}

function flashWrongKey(midi) {
  const session = state;
  session.practice.wrongKeys.add(midi);
  scheduleDraw();
  const timer = setTimeout(() => {
    session.keyPressTimers.delete(timer);
    if (session.stopped) return;
    session.practice.wrongKeys.delete(midi);
    scheduleDraw();
  }, WRONG_FLASH_MS);
  session.keyPressTimers.add(timer);
}

// ----------------------------------------------------------------------------
//  Fin d'un tour : ce qui a été joué, et à quel tempo repartir
// ----------------------------------------------------------------------------
function completeRun() {
  const practice = state.practice;
  if (!practice.enabled || !state.song) return;
  practice.notice = null;
  practice.repetitions++;
  practice.lastHints = practice.veil === VEIL_NONE ? null : practice.hints;
  practice.hints = 0;
  // La porte attend la bonne note : un tour n'est pas une exécution jugée,
  // seulement une répétition.
  recordRunEvent();
  renderPracticeStatus();
}

// ----------------------------------------------------------------------------
//  Test : le passage joué d'un trait, puis son bilan
//
//  Le rouleau attend la première note — on part quand on est prêt, sans
//  décompte —, puis il n'attend plus. C'est la seule façon de savoir si le
//  passage tient tout seul : en Attente, un tour finit toujours juste.
// ----------------------------------------------------------------------------

// Le rouleau reste immobile : on vise une note, ou on lit un bilan.
function isRollHeld(practice) {
  return practice.draft !== null || practice.report !== null;
}

function toggleTest() {
  const practice = state.practice;
  if (isFreeTestRunning()) {
    finishTest(); // ici le bouton dit « Terminer »
    return;
  }
  if (practice.test) {
    cancelTest();
    restartSection();
    return;
  }
  startTest();
}

function startTest() {
  const practice = state.practice;
  if (!state.song || practice.draft) return;
  closeReport();
  restartSection();
  rebuildGates();

  if (practice.groups.length === 0) {
    practice.notice = "Aucune note à jouer ici pour cette main";
    renderPracticeStatus();
    ensurePracticePlaying();
    return;
  }

  // À deux mains, rien ne sonne avant la première note : autant y être déjà,
  // sinon on la joue pendant que le rouleau avance encore vers elle.
  if (practice.hand === "both") {
    setTime(practice.groups[0].time);
    beginPracticeRun();
  }

  const expected = practice.groups.flatMap((group) => group.notes);
  practice.recentNotes.clear();
  practice.test = {
    started: false,
    free: isFreeTempo(),
    timer: null,
    played: [],
    expected,
    endTime:
      expected[expected.length - 1].time +
      judgedWindowSeconds(state.song.meta.bpm),
  };
  applyLoopPoints(); // un test ne reboucle pas
  renderPracticeBar();
  ensurePracticePlaying();
}

// Le premier accord vient d'être joué : à partir d'ici, tout compte. Ses notes
// sont justes par construction, le rouleau les attendait.
function startJudging(group) {
  const test = state.practice.test;
  if (!test || test.started) return;
  test.started = true;
  const now = performance.now() / 1000;
  for (const note of group.notes) {
    test.played.push({ midi: note.midi, time: test.free ? now : note.time });
  }
  if (test.free) scheduleFreeEnd();
  renderPracticeBar();
}

// Un essai de mémoire n'a pas d'horloge pour dire qu'il est fini. La dernière
// note le dit, si l'on a joué à peu près tout le passage : le même accord peut
// revenir plus tôt. Sinon c'est le silence.
function scheduleFreeEnd() {
  const session = state;
  const { test } = session.practice;
  const { expected, played } = test;
  const lastTime = expected[expected.length - 1].time;
  const ending = expected
    .filter((note) => lastTime - note.time <= FREE_CHORD_SECONDS)
    .map((note) => note.midi);
  const recent = played.slice(-(ending.length + 2)).map((note) => note.midi);
  const atEnd =
    played.length >= expected.length * 0.8 &&
    ending.every((midi) => recent.includes(midi));

  let longestGap = 0;
  for (let index = 1; index < expected.length; index++) {
    longestGap = Math.max(longestGap, expected[index].time - expected[index - 1].time);
  }
  clearTimeout(test.timer);
  test.timer = setTimeout(
    () => {
      if (session.stopped || session.practice.test !== test) return;
      finishTest();
    },
    atEnd ? FREE_END_MS : Math.max(FREE_SILENCE_MS, longestGap * 2000)
  );
}

// Abandon sans bilan. Le Travail ordinaire reprend là où en est le rouleau.
function cancelTest() {
  const practice = state.practice;
  if (!practice.test) return;
  clearTimeout(practice.test.timer);
  practice.test = null;
  applyLoopPoints();
  practice.nextGroup = firstGateFrom(state.currentTime);
  resumeFrozenPlayback(); // un essai de mémoire avait arrêté l'horloge
  renderPracticeBar();
}

function finishTest() {
  const practice = state.practice;
  const { expected, played, free, timer } = practice.test;
  clearTimeout(timer);
  const whole = activeSection() === null;
  const fromMemory = isFromMemory(practice.veil);
  const result = free
    ? evaluateFreeRun(
        groupChords(playableNotes(expected, FREE_CHORD_SECONDS), FREE_CHORD_SECONDS),
        played,
        LENIENT_TOLERANCE
      )
    : evaluateRun(expected, played, state.song.meta.bpm, {
        lenient: whole || fromMemory,
      });
  const percent = free ? result.tempoPercent ?? 0 : tempoPercent();
  const measures = measuresToRework(result, state.song.measures);

  practice.test = null;
  practice.repetitions++;
  if (result.outcome === "clean") {
    practice.cleanRuns++;
    practice.flawedStreak = 0;
  } else {
    practice.flawedStreak++;
  }

  state.practiceLog?.record({
    type: "run",
    target: {
      songId: practice.songId,
      sectionId: practice.sectionId ?? WHOLE_SONG_ID,
      hand: practice.hand,
      tempoPercent: percent,
    },
    outcome: result.outcome,
    context: {
      total: result.total,
      correct: result.correct,
      extras: result.extras.length,
      measures: measures.slice(0, 8).map((entry) => entry.measure),
      veil: practice.veil,
    },
  });

  // Une main seule se teste, mais ne valide pas le passage : le savoir, c'est
  // le jouer à deux mains.
  let entry = null;
  let review = null;
  if (practice.hand === "both") {
    entry = sectionStore.recordRun(
      practice.songId,
      practice.sectionId ?? WHOLE_SONG_ID,
      {
        outcome: result.outcome,
        tempoPercent: free && percent >= FREE_TEMPO_PERCENT && percent < 100 ? 100 : percent,
        whole: { endSeconds: songDuration() },
      }
    );
    if (fromMemory) {
      review = sectionStore.recordReview(
        practice.songId,
        practice.sectionId ?? WHOLE_SONG_ID,
        result.outcome === "clean"
      );
    }
    practice.sections = sectionStore.list(practice.songId);
  }

  // Le panneau est posé avant la pause : c'est lui qui tient le rouleau immobile.
  practice.report = buildReport({
    result, measures, percent, whole, entry, free, fromMemory, review,
  });
  container.appendChild(practice.report);
  if (practice.reviewing) offerNextReview(practice.report);
  pause({ refresh: false });
  applyLoopPoints();
  setTime(firstFaultTime(result) ?? sectionBounds().startSeconds);
  renderPracticeBar();
}

function firstFaultTime(result) {
  const times = result.verdicts
    .filter((verdict) => !verdict.correct)
    .map((verdict) => verdict.note.time)
    .concat(result.extras.map((note) => note.time));
  return times.length ? Math.min(...times) : null;
}

function closeReport() {
  const practice = state.practice;
  practice.report?.remove();
  practice.report = null;
}

const MAX_LISTED_MEASURES = 5;

function buildReport({
  result, measures, percent, whole, entry, free, fromMemory, review,
}) {
  const practice = state.practice;
  const clean = result.outcome === "clean";
  const panel = document.createElement("section");
  panel.className = "practice-report";
  panel.dataset.outcome = result.outcome;
  panel.setAttribute("role", "status");

  const line = (className, text) => {
    const p = document.createElement("p");
    p.className = className;
    p.textContent = text;
    panel.appendChild(p);
  };

  const what = whole ? "Morceau" : "Passage";
  line("practice-report-title", clean
    ? `${what} réussi${fromMemory ? " de mémoire" : ""} ✓`
    : `${what} à retravailler`);

  const extras = result.extras.length;
  line(
    "practice-report-score",
    `${result.correct} ${result.correct > 1 ? "notes justes" : "note juste"} sur ${result.total}` +
      (extras ? ` · ${extras} en trop` : "") +
      (free
        ? percent ? ` · tempo moyen ${percent} %, rythme non jugé` : ""
        : ` · tempo ${percent} %`)
  );

  if (measures.length) {
    // Choisies parmi les pires, mais lues dans l'ordre du morceau.
    const listed = measures
      .slice(0, MAX_LISTED_MEASURES)
      .map((item) => item.measure)
      .sort((a, b) => a - b);
    const others = measures.length - listed.length;
    line(
      "practice-report-measures",
      `${measures.length > 1 ? "Mesures" : "Mesure"} à revoir : ${listed.join(", ")}` +
        (others > 0 ? ` (et ${others} autre${others > 1 ? "s" : ""})` : "")
    );
  }

  const next = masteryHint({ clean, percent, whole, entry, free });
  if (next) line("practice-report-next", next);
  if (review) {
    const days = daysBetween(dayKey(Date.now()), review.due);
    line(
      "practice-report-next",
      days <= 1 ? "À revoir demain." : `À revoir dans ${days} jours.`
    );
  }

  const actions = document.createElement("div");
  actions.className = "practice-report-actions";
  const button = (label, primary, onClick) => {
    const node = document.createElement("button");
    node.type = "button";
    node.className = primary ? "btn practice-report-primary" : "btn";
    node.textContent = label;
    node.addEventListener("click", onClick, { signal: listeners.signal });
    actions.appendChild(node);
  };

  // Une seule marche à la fois : le tempo d'abord, puis une aide de moins. Un
  // essai de mémoire n'a pas de tempo imposé, donc rien à y régler.
  const tempo = free
    ? null
    : suggestTempo({
        tempoPercent: percent,
        outcome: result.outcome,
        targetPercent: entry?.targetTempoPercent ?? 100,
        flawedStreak: practice.flawedStreak,
      });
  const hideMore = clean && !tempo && practice.veil < VEIL_BLACK && !practice.reviewing;
  const showMore = !clean && practice.veil > VEIL_NONE && practice.flawedStreak >= 2;
  if (tempo) {
    button(`Refaire à ${tempo.percent} %`, true, () => {
      practice.flawedStreak = 0;
      setTempoPercent(tempo.percent);
      startTest();
    });
  }
  if (hideMore || showMore) {
    button(hideMore ? "Cacher plus de notes" : "Montrer plus de notes", !tempo, () => {
      setVeil(practice.veil + (hideMore ? 1 : -1));
      practice.flawedStreak = 0;
      startTest();
    });
  }
  button("Refaire", !tempo && !hideMore && !showMore, startTest);
  button("Retour au travail", false, () => {
    closeReport();
    restartSection();
    renderPracticeBar();
    ensurePracticePlaying();
  });
  panel.appendChild(actions);
  return panel;
}

// ----------------------------------------------------------------------------
//  Révisions du jour : un essai de mémoire, sans tour de chauffe
//
//  La première note reste visible : elle dit quel passage est demandé, et rien
//  de plus.
// ----------------------------------------------------------------------------
function startReview(sectionId) {
  const practice = state.practice;
  const wanted = sectionId === WHOLE_SONG_ID ? null : sectionId;
  if (wanted && !practice.sections.some((section) => section.id === wanted)) return;
  setPracticeEnabled(true);
  setPracticeHand("both");
  setActiveSection(wanted);
  practice.veil = VEIL_FIRST;
  practice.reviewing = true;
  startTest();
}

async function offerNextReview(panel) {
  const session = state;
  const [next] = await todayReviews();
  // Le bilan a pu être refermé pendant la lecture du catalogue.
  if (session.stopped || session.practice.report !== panel) return;
  if (!next) {
    const done = document.createElement("p");
    done.className = "practice-report-next";
    done.textContent = "Révisions du jour terminées ✓";
    panel.insertBefore(done, panel.lastElementChild);
    return;
  }
  const button = document.createElement("button");
  button.type = "button";
  button.className = "btn practice-report-primary";
  button.textContent = "Révision suivante";
  button.addEventListener(
    "click",
    () => {
      if (next.songId === session.practice.songId) startReview(next.sectionId);
      else switchTo("song", { songFile: next.songFile, reviewSection: next.sectionId });
    },
    { signal: listeners.signal }
  );
  const actions = panel.lastElementChild;
  for (const other of actions.children) other.classList.remove("practice-report-primary");
  actions.prepend(button);
}

// Ce qui manque encore pour que le passage soit acquis, en une phrase.
function masteryHint({ clean, percent, whole, entry, free }) {
  const practice = state.practice;
  if (practice.hand !== "both") {
    return clean ? "Une main seule : à refaire à deux mains pour valider." : null;
  }
  if (sectionStore.learned(practice.songId)) return "Morceau appris ✓";
  if (!clean || !entry) return null;
  const target = free ? FREE_TEMPO_PERCENT : entry.targetTempoPercent;
  if (percent < target) {
    return `Il compte comme acquis à partir de ${target} % du tempo.`;
  }
  if (whole) {
    return practice.sections.length
      ? "Il reste des passages à maîtriser pour que le morceau soit appris."
      : "Découpe-le en passages pour suivre ce qui est appris.";
  }
  if (isMastered(entry)) return "Passage maîtrisé ✓";
  return cleanRunCount(entry) > 0
    ? "Réussis-le encore un autre jour : il sera maîtrisé."
    : null;
}

function recordRunEvent() {
  const practice = state.practice;
  state.practiceLog?.record({
    type: "repetition",
    target: {
      songId: practice.songId,
      sectionId: practice.sectionId ?? WHOLE_SONG_ID,
      hand: practice.hand,
      tempoPercent: tempoPercent(),
      repetition: practice.repetitions,
    },
    outcome: "none",
  });
}

function openPracticeLog() {
  if (state.practiceLog && !state.practiceLog.closed) return;
  const practice = state.practice;
  state.practiceLog = state.progress.openSession(PRACTICE_FEATURE_ID, {
    songId: practice.songId,
    sectionId: practice.sectionId ?? WHOLE_SONG_ID,
    hand: practice.hand,
    tempoPercent: tempoPercent(),
    loop: true,
    wait: true,
  });
}

function flushProgress() {
  state?.progress.flush();
}

function onVisibilityChange() {
  if (document.visibilityState === "hidden") flushProgress();
}

function closePracticeLog() {
  const log = state?.practiceLog;
  if (!log || log.closed) return;
  const practice = state.practice;
  // « Terminée » quand au moins un tour a été fait : sans cela, entrer dans le
  // sous-mode puis en ressortir laisserait une séance fantôme au Programme
  // d'entraînement (04).
  log.close(practice.repetitions > 0 ? "done" : "abandoned", {
    repetitions: practice.repetitions,
    cleanRuns: practice.cleanRuns,
    tempoPercent: tempoPercent(),
  });
  state.practiceLog = null;
}

// ----------------------------------------------------------------------------
//  Barre de commandes du sous-mode (plan/06 § 10)
//
//  Elle n'apparaît qu'une fois le bouton Travail enfoncé : l'écran de lecture
//  simple ne doit pas porter ces réglages.
// ----------------------------------------------------------------------------
function byId(id) {
  return document.getElementById(id);
}

function setPracticeEnabled(enabled) {
  const practice = state.practice;
  if (practice.enabled === enabled) return;
  // La création avait mis la lecture en pause : la quitter doit la rendre,
  // le mode Morceau simple ne s'arrête pas tout seul.
  const resumeAfterDraft = !enabled && isRollHeld(practice);
  cancelTest();
  closeReport();
  practice.enabled = enabled;

  if (enabled) {
    resetPracticeCounters();
    openPracticeLog();
  } else {
    practice.draft = null;
    practice.notice = null;
    closePracticeLog();
    leaveWait({ resume: false });
    practice.hintKeys.clear();
    practice.wrongKeys.clear();
  }

  applyLoopPoints();
  rebuildGates();
  beginPracticeRun();
  resumeFrozenPlayback();
  if (state.audio.ready) buildPart(); // la main muette change avec le sous-mode
  renderPracticeBar(); // remesure le canvas : la barre change la hauteur utile
  drawImmediately();
  if (enabled) ensurePracticePlaying();
  else if (resumeAfterDraft) play();
}

// Rejoue le morceau à partir des réglages : appelée après tout changement qui
// modifie ce que l'application joue ou attend.
function refreshPracticeAudio({ rebuildGate = true } = {}) {
  if (rebuildGate) rebuildGates();
  if (state.audio.ready) {
    buildPart();
    if (state.isPlaying) Tone.Transport.seconds = state.currentTime / state.speed;
  }
  applyLoopPoints();
  beginPracticeRun();
}

function setPracticeHand(hand) {
  const practice = state.practice;
  if (practice.hand === hand) return;
  cancelTest();
  closeReport();
  practice.flawedStreak = 0;
  practice.reviewing = false;
  practice.hand = hand;
  practice.notice = null;
  leaveWait({ resume: false });
  refreshPracticeAudio();
  resumeFrozenPlayback();
  renderPracticeBar();
  scheduleDraw();
  ensurePracticePlaying(); // un bilan refermé avait laissé le rouleau à l'arrêt
}

// Retour immédiat au début du passage travaillé — au début du morceau si aucun
// passage n'est choisi. Ce n'est **pas** un tour de boucle : ce qui vient d'être
// joué est abandonné sans être jugé, sinon un demi-passage compterait comme une
// exécution ratée. `beginPracticeRun` remet `lastTransportTime` en même temps
// que les notes reçues : sans cela, `tick()` verrait le saut en arrière comme un
// bouclage et compterait le tour qu'on vient justement d'annuler.
function restartSection() {
  if (!state.song || state.practice.draft) return;
  const practice = state.practice;
  const wasHeld = practice.report !== null;
  cancelTest();
  closeReport();
  practice.recentNotes.clear();
  practice.hints = 0;
  practice.notice = null;
  const start = sectionBounds().startSeconds;
  // Le gel de l'attente avait mis le Transport en pause : il faut le relancer
  // nous-mêmes, `leaveWait()` reprendrait là où il gelait.
  const wasFrozen = practice.waiting !== null && state.isPlaying;
  practice.waiting = null;
  practice.hintKeys.clear();

  setTime(start); // repositionne aussi le Transport pendant la lecture
  beginPracticeRun(start);

  if (state.isPlaying) {
    if (wasFrozen) Tone.Transport.start();
    state.lastVisualFrame = -Infinity;
    if (state.animationFrame !== null) cancelAnimationFrame(state.animationFrame);
    state.animationFrame = requestAnimationFrame(tick);
  }
  // Le curseur de position et l'horloge suivent : `setTime` l'a demandé,
  // `drawImmediately` l'honore.
  renderPracticeStatus();
  drawImmediately();
  if (wasHeld) ensurePracticePlaying(); // un bilan tenait le rouleau à l'arrêt
}

// Tout ce que le bilan a accumulé sur le passage précédent. Remis à zéro dès
// que « N tours » cesserait de compter la même chose : autre passage, autre
// morceau, ou boucle relancée.
function resetPracticeCounters() {
  state.practice.repetitions = 0;
  state.practice.lastHints = null;
  state.practice.hints = 0;
  state.practice.cleanRuns = 0;
  state.practice.flawedStreak = 0;
}

function setActiveSection(sectionId) {
  const practice = state.practice;
  cancelTest();
  closeReport();
  practice.notice = null;
  practice.sectionId = sectionId || null;
  practice.reviewing = false;
  resetPracticeCounters();
  leaveWait({ resume: false });

  const bounds = sectionBounds();
  if (state.currentTime < bounds.startSeconds || state.currentTime > bounds.endSeconds) {
    setTime(bounds.startSeconds);
  }
  refreshPracticeAudio();
  // Choisir un passage pendant une attente ne met pas la lecture en pause :
  // le rouleau doit repartir seul, depuis la position du nouveau passage.
  resumeFrozenPlayback();
  renderPracticeBar();
  drawImmediately();
}

// Le passage dont on prend la suite : celui qu'on travaille, sinon le dernier
// du morceau. On découpe à la chaîne, un passage après l'autre.
function sectionToContinue() {
  const active = activeSection();
  if (active) return active;
  const sections = state.practice.sections;
  if (!sections.length) return null;
  return sections.reduce((last, section) =>
    section.endSeconds > last.endSeconds ? section : last
  );
}

function hasRoomAfter(seconds) {
  return songDuration() - seconds >= MIN_SECTION_SECONDS;
}

// Le « + » n'enregistre rien. Il pose le début — la fin du passage précédent,
// ou la première note touchée s'il n'y en a pas encore — et attend la fin.
function beginSectionDraft() {
  const practice = state.practice;
  if (!state.song || !practice.songId || practice.draft) return;

  const anchor = sectionToContinue();
  if (anchor && !hasRoomAfter(anchor.endSeconds)) {
    practice.notice = "Le morceau est déjà découpé jusqu'au bout";
    renderPracticeStatus();
    return;
  }

  cancelTest();
  closeReport();
  practice.notice = null;
  if (!anchor) {
    practice.draft = { phase: "start", startSeconds: null, anchorTitle: null };
  } else {
    practice.draft = {
      phase: "end",
      startSeconds: anchor.endSeconds,
      anchorTitle: anchor.title,
    };
  }
  leaveWait({ resume: false });
  // Le rouleau reste immobile le temps de viser une note. La lecture reprend
  // quand le passage est créé, ou si on annule. Le brouillon est posé avant
  // la pause : une lecture encore en cours de démarrage s'arrête en le voyant.
  pause({ refresh: false });
  if (anchor) revealDraftStart(anchor.endSeconds);
  renderPracticeBar();
  drawImmediately();
}

// Laisse voir le trait de début au-dessus du clavier, pas sous la ligne orange.
function revealDraftStart(seconds) {
  setTime(seconds - DRAFT_LEAD_PX / PIXELS_PER_SECOND);
}

function cancelSectionDraft() {
  const practice = state.practice;
  if (!practice.draft) return;
  practice.draft = null;
  renderPracticeBar();
  drawImmediately();
  ensurePracticePlaying();
}

function draftInstruction(draft) {
  if (draft.phase === "start") return "Touche la première note";
  if (draft.anchorTitle) {
    return `À la suite de ${draft.anchorTitle} — touche la dernière note`;
  }
  return "Touche la dernière note";
}

// Note sous le doigt, ou la plus proche dans la même colonne si le tap est
// un peu à côté du rectangle. On vise une note, pas un instant entre deux.
function noteAtPointer(x, y) {
  const notes = state.song?.notes;
  if (!notes?.length) return null;

  const time = screenYToTime(y);
  const slackSeconds = NOTE_TAP_SLACK_PX / PIXELS_PER_SECOND;
  const first = lowerBound(
    notes,
    time - state.song.maxNoteDuration - slackSeconds,
    noteStart
  );
  const after = upperBound(notes, time + slackSeconds, noteStart);

  let best = null;
  let bestDist = Infinity;
  for (let index = first; index < after; index++) {
    const note = notes[index];
    const geometry = noteGeometry(note.midi);
    if (!geometry || x < geometry.x || x > geometry.x + geometry.width) continue;

    const yTop = timeToScreenY(note.endTime);
    const yBottom = timeToScreenY(note.time);
    let dist = 0;
    if (y < yTop) dist = yTop - y;
    else if (y > yBottom) dist = y - yBottom;
    if (dist > NOTE_TAP_SLACK_PX) continue;
    if (best && dist > bestDist) continue;
    best = note;
    bestDist = dist;
  }
  return best;
}

// Fin du passage quand on touche sa dernière note : l'attaque suivante.
// Une note compte si elle commence dans le passage, donc tout l'accord
// touché est dedans, et la note d'après non. Sans note d'après, le passage
// va jusqu'au bout du morceau.
function endAfterNote(note) {
  const notes = state.song.notes;
  const next = notes[upperBound(notes, note.time, noteStart)];
  return next ? next.time : songDuration();
}

// Un tap pendant la création. Rien n'est enregistré avant la fin.
function placeDraftBound(x, y) {
  const practice = state.practice;
  const draft = practice.draft;
  if (!draft || !state.song) return;
  const note = noteAtPointer(x, y);
  if (!note) return;

  if (draft.phase === "start") {
    if (!hasRoomAfter(note.time)) return;
    draft.startSeconds = note.time;
    draft.phase = "end";
    revealDraftStart(note.time);
    renderPracticeBar();
    drawImmediately();
    return;
  }

  if (note.time < draft.startSeconds - 1e-3) return;
  const bounds = clampBounds(
    draft.startSeconds,
    endAfterNote(note),
    songDuration()
  );
  const section = sectionStore.create(practice.songId, bounds);
  practice.draft = null;
  practice.sections = sectionStore.list(practice.songId);
  setTime(bounds.startSeconds);
  setActiveSection(section.id);
  play();
}

function renameActiveSection() {
  const section = activeSection();
  if (!section) return;
  // `prompt` est laid, mais c'est la seule saisie de texte de l'application :
  // un champ dédié encombrerait la barre pour un usage rare.
  const title = window.prompt("Nom du passage", section.title);
  if (!title) return;
  sectionStore.update(state.practice.songId, section.id, { title: title.trim() });
  state.practice.sections = sectionStore.list(state.practice.songId);
  renderPracticeBar();
  scheduleDraw();
}

function deleteActiveSection() {
  const section = activeSection();
  if (!section) return;
  sectionStore.remove(state.practice.songId, section.id);
  state.practice.sections = sectionStore.list(state.practice.songId);
  setActiveSection(null);
  ensurePracticePlaying(); // supprimer depuis un bilan ne doit pas figer le rouleau
}

// Déplace une borne du passage actif, en secondes du morceau. Pendant un
// glissement, on ne persiste qu'au relâchement.
function moveSectionBound(which, time, { persist = true } = {}) {
  const section = activeSection();
  if (!section) return;
  cancelTest();
  const bounds = clampBounds(
    which === "start" ? time : section.startSeconds,
    which === "end" ? time : section.endSeconds,
    songDuration()
  );
  sectionStore.update(state.practice.songId, section.id, bounds, { persist });
  state.practice.sections = sectionStore.list(state.practice.songId);
  applyLoopPoints();
  rebuildGates();
}

// Position actuelle d'une borne du passage actif, en secondes du morceau.
function boundSeconds(which) {
  const section = activeSection();
  if (!section) return null;
  return which === "start" ? section.startSeconds : section.endSeconds;
}

// Borne saisissable sous le pointeur, ou null. Testée avant le défilement du
// rouleau : à moins de 14 px d'une borne, le geste la déplace.
function boundAtY(y) {
  // Pendant la création, le trait de début se pose, il ne se tire pas.
  // L'ajuster vient après, une fois le passage enregistré.
  if (state.practice.draft) return null;
  const section = activeSection();
  if (!section) return null;
  const distanceToStart = Math.abs(y - timeToScreenY(section.startSeconds));
  const distanceToEnd = Math.abs(y - timeToScreenY(section.endSeconds));
  if (distanceToStart <= BOUND_GRAB_PX && distanceToStart <= distanceToEnd) {
    return "start";
  }
  if (distanceToEnd <= BOUND_GRAB_PX) return "end";
  return null;
}

function setTempoPercent(percent) {
  setSpeed(clampTempoPercent(percent) / 100);
}

function renderPracticeBar() {
  const practice = state.practice;
  const toggle = byId("practiceToggle");
  const bar = byId("practiceBar");
  updatePlayButton();
  if (!toggle || !bar) return;

  toggle.setAttribute("aria-pressed", String(practice.enabled));
  bar.hidden = !practice.enabled;
  bar.classList.toggle(
    "practice-drafting",
    Boolean(practice.enabled && practice.draft)
  );
  const cancel = byId("practiceCancel");
  if (cancel) cancel.hidden = !practice.draft;
  // L'en-tête doit pouvoir se replier tant que la barre est là (cf. style.css).
  document
    .querySelector(".topbar")
    ?.classList.toggle("practice-open", practice.enabled);
  if (!practice.enabled) {
    syncCanvasSize();
    return;
  }

  const select = byId("practiceSection");
  if (select) {
    select.length = 1; // on garde « Morceau entier »
    for (const section of practice.sections) {
      const label = isMastered(section) ? `${section.title} ✓` : section.title;
      select.appendChild(new Option(label, section.id));
    }
    select.value = practice.sectionId ?? "";
  }

  const hasSection = activeSection() !== null;
  for (const button of document.querySelectorAll(".practice-hand")) {
    button.setAttribute(
      "aria-pressed",
      String(button.dataset.hand === practice.hand)
    );
  }

  // Le retour au début reste actif sans passage : il ramène alors au début du
  // morceau, ce qui a toujours un sens — inutile de le griser.
  const restart = byId("practiceRestart");
  if (restart) {
    const label = hasSection
      ? "Revenir au début du passage"
      : "Revenir au début du morceau";
    restart.title = label;
    restart.setAttribute("aria-label", label);
  }

  const test = byId("practiceTest");
  if (test) {
    const running = practice.test !== null;
    const finishing = isFreeTestRunning();
    test.textContent = finishing ? "Terminer" : "Test";
    const label = finishing
      ? "Terminer et voir le bilan"
      : running
      ? "Arrêter le test"
      : hasSection
      ? "Tester le passage : le rouleau n'attend plus"
      : "Tester le morceau : le rouleau n'attend plus";
    test.setAttribute("aria-pressed", String(running));
    test.title = label;
    test.setAttribute("aria-label", label);
    test.disabled = Boolean(practice.draft);
  }

  const veil = byId("practiceVeil");
  if (veil) {
    veil.value = String(practice.veil);
    veil.disabled = Boolean(practice.draft);
  }
  const hint = byId("practiceHint");
  if (hint) hint.hidden = practice.veil === VEIL_NONE || practice.test !== null;

  // Le « + » n'ouvre pas un passage au même endroit selon qu'il y en a déjà :
  // le bouton doit le dire avant qu'on clique.
  const add = byId("practiceAdd");
  if (add) {
    const label = practice.sections.length
      ? "Nouveau passage à la suite du précédent"
      : "Nouveau passage : touche la première note, puis la dernière";
    add.title = label;
    add.setAttribute("aria-label", label);
    add.disabled = Boolean(practice.draft);
  }
  for (const id of ["practiceRename", "practiceDelete"]) {
    const button = byId(id);
    if (button) button.disabled = !hasSection || Boolean(practice.draft);
  }

  renderPracticeStatus();
  syncCanvasSize();
}

// Bilan du passage en boucle : le nombre de tours, et ce que le journal des
// passages sait déjà (record, maîtrise). Hors passage, rien à compter — sauf
// le rouleau figé sur une note.
function renderPracticeStatus() {
  const text = byId("practiceStatusText");
  if (!text) return;

  const practice = state.practice;
  if (practice.draft) {
    text.textContent = draftInstruction(practice.draft);
    syncCanvasSize();
    return;
  }
  if (practice.notice) {
    text.textContent = practice.notice;
    syncCanvasSize();
    return;
  }
  if (practice.test) {
    const name = activeSection()?.title ?? "Morceau entier";
    if (practice.test.free) {
      text.textContent = practice.test.started
        ? "De mémoire, à ton tempo. Bloqué ? Appuie sur Terminer"
        : `${name}, de mémoire : joue la première note`;
    } else {
      text.textContent = practice.test.started
        ? "Test en cours : continue, même après une erreur"
        : "Test : joue la première note, le rouleau n'attendra plus";
    }
    syncCanvasSize();
    return;
  }
  const hintCount = (count) =>
    count === 0 ? "aucun indice" : count === 1 ? "1 indice" : `${count} indices`;
  if (!isLooping()) {
    text.textContent = [
      practice.hints ? hintCount(practice.hints) : "",
      practice.waiting ? "en attente de la note…" : "",
    ].filter(Boolean).join(" · ");
    syncCanvasSize();
    return;
  }

  const entry = sectionStore.get(
    practice.songId,
    practice.sectionId ?? WHOLE_SONG_ID
  );
  const parts = [];

  parts.push(
    practice.repetitions === 1 ? "1 tour" : `${practice.repetitions} tours`
  );
  if (practice.hints) parts.push(hintCount(practice.hints));
  else if (practice.lastHints !== null) {
    parts.push(`tour précédent : ${hintCount(practice.lastHints)}`);
  }
  if (entry?.bestCleanTempoPercent) {
    parts.push(`record ${entry.bestCleanTempoPercent} %`);
  }
  if (isMastered(entry)) parts.push("passage maîtrisé ✓");
  if (sectionStore.learned(practice.songId)) parts.push("morceau appris ✓");
  if (practice.waiting) parts.push("en attente de la note…");

  text.textContent = parts.join(" · ");
  syncCanvasSize();
}

// Recharge les passages enregistrés pour le morceau courant.
function loadSectionsForSong(title) {
  const practice = state.practice;
  practice.draft = null;
  clearTimeout(practice.test?.timer);
  practice.test = null;
  practice.veil = VEIL_NONE; // un morceau qu'on découvre se montre en entier
  practice.reviewing = false;
  closeReport();
  practice.notice = null;
  practice.songId = songIdFromTitle(title);
  practice.sections = sectionStore.list(practice.songId);
  practice.sectionId =
    practice.sections.find((s) => s.id === practice.sectionId)?.id ?? null;
  resetPracticeCounters();
  practice.waiting = null;
  rebuildGates();
  beginPracticeRun(0);
  renderPracticeBar();
}

function attachPracticeControls(signal) {
  const on = (id, event, handler) =>
    byId(id)?.addEventListener(event, handler, { signal });

  on("practiceToggle", "click", () =>
    setPracticeEnabled(!state.practice.enabled)
  );
  on("practiceSection", "change", (e) => {
    // Choisir un passage abandonne la création en cours, sans l'enregistrer.
    state.practice.draft = null;
    setActiveSection(e.target.value);
    ensurePracticePlaying();
  });
  on("practiceAdd", "click", beginSectionDraft);
  on("practiceCancel", "click", cancelSectionDraft);
  on("practiceRename", "click", renameActiveSection);
  on("practiceDelete", "click", deleteActiveSection);

  for (const button of document.querySelectorAll(".practice-hand")) {
    button.addEventListener(
      "click",
      () => setPracticeHand(button.dataset.hand),
      { signal }
    );
  }

  on("practiceRestart", "click", restartSection);
  on("practiceTest", "click", toggleTest);
  on("practiceHint", "click", showHint);
  on("practiceVeil", "change", (e) => {
    setVeil(Number(e.target.value));
    ensurePracticePlaying();
  });
}

// ----------------------------------------------------------------------------
//  Redimensionnement / canvas haute densité
// ----------------------------------------------------------------------------
function resizeCanvas() {
  if (!isRunning()) return;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  const nativeDpr = Math.max(1, window.devicePixelRatio || 1);
  const pixelBudgetDpr = Math.sqrt(
    PERFORMANCE_PROFILE.maxCanvasPixels / Math.max(1, w * h)
  );
  const dpr = Math.max(
    1,
    Math.min(
      nativeDpr,
      PERFORMANCE_PROFILE.maxCanvasDpr,
      pixelBudgetDpr
    )
  );
  const bufferW = Math.round(w * dpr);
  const bufferH = Math.round(h * dpr);
  // Même taille CSS et même DPR : ne pas vider le tampon (ça recrée aussi
  // les dégradés du clavier dans `rebuildLayout`).
  if (
    w > 0 &&
    h > 0 &&
    layout.width === w &&
    layout.height === h &&
    state.dpr === dpr &&
    canvas.width === bufferW &&
    canvas.height === bufferH
  ) {
    return;
  }

  state.dpr = dpr;
  canvas.width = bufferW;
  canvas.height = bufferH;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  rebuildLayout(w, h);
  drawImmediately();
}

// Afficher ou masquer la barre de travail change la hauteur de l'en-tête, donc
// celle du canvas — sans qu'aucun `resize` de fenêtre ne soit émis. Sans cela,
// le tampon du canvas resterait à l'ancienne taille : rouleau étiré, et surtout
// touches dessinées ailleurs qu'où le doigt les touche.
function syncCanvasSize() {
  if (!isRunning()) return;
  if (
    canvas.clientWidth === layout.width &&
    canvas.clientHeight === layout.height
  ) {
    return;
  }
  // Immédiat, et non différé : le dessin qui suit doit déjà être aux bonnes
  // mesures. Ce chemin ne part que d'un geste de l'utilisateur, jamais de la
  // boucle d'animation.
  if (state.pendingResize !== null) {
    cancelAnimationFrame(state.pendingResize);
    state.pendingResize = null;
  }
  resizeCanvas();
}

function scheduleCanvasResize() {
  if (!isRunning() || state.pendingResize !== null) return;
  state.pendingResize = requestAnimationFrame(() => {
    if (!isRunning()) return;
    state.pendingResize = null;
    resizeCanvas();
  });
}

// ----------------------------------------------------------------------------
//  Chargement d'un morceau de la bibliothèque / démo
// ----------------------------------------------------------------------------
function resetForNewSong(label) {
  pause({ refresh: false });
  disposePart();
  state.currentTime = 0;
  document.getElementById("seek").max = String(songDuration());
  updateSongInfo(label);
  // Les passages appartiennent au morceau : changer de morceau change de
  // découpage, et le travail en cours n'a plus lieu d'être reporté.
  closePracticeLog();
  loadSectionsForSong(label);
  if (state.practice.enabled) openPracticeLog();
  applyLoopPoints();
  syncTransportUI(true);
  drawImmediately();
  ensurePracticePlaying();
}

async function loadMidiFromUrl(url, displayName) {
  const session = state;
  try {
    updateSongInfo(null, `Chargement de « ${displayName} »…`);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buffer = await res.arrayBuffer();
    if (session.stopped) return;
    const midi = new Midi(buffer);
    session.song = buildSong(midi);
    resetForNewSong(displayName);
  } catch (err) {
    console.error(err);
    updateSongInfo(null, `Erreur : ${err.message}`);
  }
}

// Ce que dit l'option d'invite du <select>, selon la nature de la bibliothèque
// affichée. Le mode est le même lecteur dans les deux cas ; seul son catalogue
// change (cf. `song-library.js`).
const LIBRARY_PROMPT = {
  song: "Bibliothèque de morceaux…",
  exercice: "Bibliothèque d'exercices…",
};

// Entrées visibles dans le <select> : celles de la nature en cours, avec leur
// indice dans le catalogue complet.
let visibleEntries = [];

// Remplit le <select> avec les entrées de nature `kind`. Renvoie true si au
// moins une a été trouvée. Le <select> appartient à index.html et survit au
// changement de mode : on repart de la seule option d'invite pour ne pas
// empiler les morceaux à chaque démarrage du mode.
async function loadSongLibrary(kind) {
  const select = document.getElementById("songSelect");
  await loadSongCatalog();
  visibleEntries = entriesOfKind(kind);

  select.length = 1;
  select.options[0].textContent = LIBRARY_PROMPT[kind] ?? LIBRARY_PROMPT.song;
  for (const { index, song } of visibleEntries) {
    select.appendChild(new Option(song.title, String(index)));
  }
  return visibleEntries.length > 0;
}

// Charge le morceau d'indice `idx` du catalogue et synchronise le <select>.
async function selectSong(idx) {
  const song = songAt(idx);
  if (!song) return;
  document.getElementById("songSelect").value = String(idx);
  if (song.builtin === "demo") {
    loadDemo();
  } else if (song.file) {
    await loadMidiFromUrl(song.file, song.title);
  }
}

function updateSongInfo(fileName, error) {
  const el = document.getElementById("songInfo");
  // Les métadonnées détaillées ne sont plus affichées dans l'en-tête compact.
  // On conserve cette fonction pour les variantes de page qui possèdent encore
  // la zone correspondante, sans interrompre le chargement lorsqu'elle est absente.
  if (!el) return;

  if (error) {
    el.textContent = error;
    return;
  }
  if (!state.song) {
    el.textContent = "Aucun morceau chargé.";
    return;
  }
  const m = state.song.meta;
  const title =
    fileName || (m.name && m.name !== "Sans titre" ? m.name : "Morceau sans titre");
  el.textContent =
    `${title} · ${m.bpm} BPM · mesure ${m.timeSignature[0]}/${m.timeSignature[1]} · ` +
    `${state.song.notes.length} notes · ${state.song.duration.toFixed(1)} s`;
}

// ----------------------------------------------------------------------------
//  Morceau de DÉMO (données MIDI fictives)
// ----------------------------------------------------------------------------
function buildDemoSong() {
  const midi = new Midi();
  midi.name = "Démo — Gamme & accords";
  midi.header.setTempo(96);
  midi.header.update();

  const right = midi.addTrack();
  const left = midi.addTrack();

  const scale = [60, 62, 64, 65, 67, 69, 71, 72, 71, 69, 67, 65, 64, 62, 60];
  let t = 0;
  const beat = 60 / 96;
  for (const midiNote of scale) {
    right.addNote({ midi: midiNote, time: t, duration: beat * 0.9 });
    t += beat;
  }

  const chords = [
    [48, 52, 55], // Do
    [53, 57, 60], // Fa
    [55, 59, 62], // Sol
    [48, 52, 55], // Do
  ];
  let tc = 0;
  const half = beat * 2;
  for (const chord of chords) {
    for (const note of chord) {
      left.addNote({ midi: note, time: tc, duration: half * 0.95 });
    }
    tc += half * 2;
  }

  return buildSong(midi);
}

function loadDemo() {
  state.song = buildDemoSong();
  resetForNewSong(state.song.meta.name);
}

// ----------------------------------------------------------------------------
//  Interactions : molette, glisser, clic-seek, transport, clavier
// ----------------------------------------------------------------------------
// Convertit les coordonnées d'un évènement pointeur (repère écran) vers le
// repère interne du canvas. En « paysage forcé » le canvas est pivoté de 90°
// (sens horaire) par CSS : on inverse alors la rotation. Pour une rotation de
// 90°, les coins de la bounding-box correspondent exactement aux coins du
// canvas, d'où le mapping direct ci-dessous.
function pointerPos(clientX, clientY) {
  const rect = canvas.getBoundingClientRect();
  if (isForcedLandscape()) {
    return { x: clientY - rect.top, y: rect.right - clientX };
  }
  return { x: clientX - rect.left, y: clientY - rect.top };
}

// Tous les écouteurs du mode reçoivent le `signal` de la session : `stop()`
// n'a plus qu'à interrompre l'AbortController pour les retirer d'un bloc,
// y compris ceux posés sur window et document.
function attachInteractions(signal) {
  // Molette : vers le haut = avancer
  canvas.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      setTime(state.currentTime - e.deltaY / PIXELS_PER_SECOND);
    },
    { passive: false, signal }
  );

  // Glisser : vers le bas = reculer, vers le haut = avancer.
  // lastY / downY sont exprimés dans le repère interne du canvas (via
  // pointerPos) pour rester corrects même en paysage forcé (rotation CSS).
  let dragging = false;
  let moved = false;
  let lastY = 0;
  let downY = 0;
  let draggingBound = null; // "start" | "end" en sous-mode Travail
  canvas.addEventListener("pointerdown", (e) => {
    const p = pointerPos(e.clientX, e.clientY);
    // Clic dans la zone clavier : on joue la touche, sans défiler.
    if (p.y >= keyboardTop()) {
      const midi = keyAtPosition(p.x, p.y);
      if (midi != null) pressKey(midi);
      return;
    }
    // Bornes du passage : elles se saisissent avant le défilement, sinon on
    // ne pourrait jamais les attraper.
    draggingBound = boundAtY(p.y);
    if (draggingBound) {
      canvas.style.cursor = "ns-resize";
      canvas.setPointerCapture(e.pointerId);
      return;
    }
    dragging = true;
    moved = false;
    lastY = downY = p.y;
    canvas.style.cursor = "grabbing";
    canvas.setPointerCapture(e.pointerId);
  }, { signal });
  canvas.addEventListener("pointermove", (e) => {
    const p = pointerPos(e.clientX, e.clientY);
    if (draggingBound) {
      const snap = snapBoundTime(screenYToTime(p.y));
      moveSectionBound(draggingBound, snap.time, { persist: false });
      // L'aimant n'est signalé que s'il a vraiment pris : `clampBounds` peut
      // repousser la borne qu'on vient de poser (longueur minimale d'un
      // passage, bord du morceau), et annoncer un calage qui n'a pas eu lieu
      // serait pire que de ne rien annoncer.
      const applied = boundSeconds(draggingBound);
      state.practice.snappedBound =
        snap.snapped && applied !== null && Math.abs(applied - snap.time) < 1e-3
          ? draggingBound
          : null;
      drawImmediately();
      return;
    }
    if (!dragging) {
      // Curseur « main » au survol du clavier, « grab » sur le rouleau, et
      // « redimensionner » sur une borne de passage.
      canvas.style.cursor =
        p.y >= keyboardTop() ? "pointer" : boundAtY(p.y) ? "ns-resize" : "grab";
      return;
    }
    const slop = state.practice.draft ? DRAFT_TAP_SLOP_PX : 3;
    if (Math.abs(p.y - downY) > slop) moved = true;
    setTime(state.currentTime + (p.y - lastY) / PIXELS_PER_SECOND);
    lastY = p.y;
  }, { signal });
  const endDrag = (e) => {
    if (draggingBound) {
      draggingBound = null;
      state.practice.snappedBound = null;
      canvas.style.cursor = "grab";
      sectionStore.flush();
      renderPracticeBar();
      drawImmediately();
      return;
    }
    if (!dragging) return;
    dragging = false;
    canvas.style.cursor = "grab";
    // Clic simple (sans glisser) = placer le curseur à l'endroit cliqué
    if (!moved) {
      const p = pointerPos(e.clientX, e.clientY);
      // Un tap pendant la création pose une borne. Un tap à côté d'une note
      // ne déplace pas la lecture : le rouleau doit rester là où on vise.
      if (state.practice.draft && p.y < keyboardTop()) {
        placeDraftBound(p.x, p.y);
        return;
      }
      setTime(screenYToTime(p.y));
    }
  };
  canvas.addEventListener("pointerup", endDrag, { signal });
  canvas.addEventListener(
    "pointercancel",
    () => {
      dragging = false;
      draggingBound = null;
      state.practice.snappedBound = null;
    },
    { signal }
  );

  // Barre de progression (seek)
  document.getElementById("seek").addEventListener(
    "input",
    (e) => setTime(parseFloat(e.target.value)),
    { signal }
  );

  // Bouton play/pause
  document
    .getElementById("playBtn")
    .addEventListener("click", togglePlay, { signal });

  // Bibliothèque de morceaux
  document.getElementById("songSelect").addEventListener(
    "change",
    (e) => {
      const idx = parseInt(e.target.value, 10);
      if (!isNaN(idx)) selectSong(idx);
    },
    { signal }
  );

  // Vitesse de lecture, par pas de 5 % : un clic = une reconstruction du Part
  // de Tone, là où le curseur d'avant devait attendre le relâché pour ne pas en
  // faire trente pendant un glissé.
  document.getElementById("speedDown").addEventListener(
    "click",
    () => setTempoPercent(tempoPercent() - TEMPO_STEP_PERCENT),
    { signal }
  );
  document.getElementById("speedUp").addEventListener(
    "click",
    () => setTempoPercent(tempoPercent() + TEMPO_STEP_PERCENT),
    { signal }
  );

  // Un chargement du morceau (ou une restauration du Travail) peut avoir
  // tenté de lancer la lecture hors d'un geste : le premier appui dans la
  // page la démarre, puisque le bouton doit rester allumé.
  window.addEventListener(
    "pointerdown",
    () => {
      if (state.practice.enabled && !state.isPlaying && !state.playPending) play();
    },
    { signal }
  );

  // Raccourci clavier : Espace = play/pause (en Travail, la lecture reste)
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.code === "Space" && e.target.tagName !== "INPUT") {
        e.preventDefault();
        togglePlay();
      }
    },
    { signal }
  );

  // Redimensionnement de la fenêtre, et changements de plein écran / paysage
  // signalés par la barre commune (cf. viewport.js).
  window.addEventListener("resize", scheduleCanvasResize, { signal });
  window.addEventListener(VIEWPORT_CHANGE_EVENT, scheduleCanvasResize, {
    signal,
  });
}

// ----------------------------------------------------------------------------
//  Cycle de vie de la fonctionnalité
// ----------------------------------------------------------------------------
// `options.songFile` — chemin d'un fichier du catalogue à ouvrir d'emblée. Le
// mode Exercices s'en sert pour ouvrir un morceau d'étude dans ce lecteur : la
// nature de la bibliothèque affichée suit celle du fichier demandé, si bien que
// le <select> propose ensuite les autres exercices, pas les morceaux.
function start(host, options) {
  container = host;
  state = createSession();
  state.requestedFile = options?.songFile ?? null;
  state.requestedReview = options?.reviewSection ?? null;
  listeners = new AbortController();

  // Les contrôles propres au mode vivent dans index.html, séparés de la barre
  // commune ; le canvas, lui, appartient à la scène de la fonctionnalité.
  const controls = document.getElementById("songControls");
  if (controls) controls.hidden = false;

  canvas = document.createElement("canvas");
  canvas.id = "rollCanvas";
  container.appendChild(canvas);
  ctx = canvas.getContext("2d", { alpha: false });

  // Le journal de progression n'est réécrit que par intervalles : on force
  // l'enregistrement au masquage de la page, comme les autres modes (plan/F3 § 8).
  window.addEventListener("pagehide", flushProgress, { signal: listeners.signal });
  document.addEventListener("visibilitychange", onVisibilityChange, {
    signal: listeners.signal,
  });

  attachInteractions(listeners.signal);
  attachPracticeControls(listeners.signal);
  attachSongBluetooth(listeners.signal);
  attachMidiKeyboard();
  renderPracticeBar();
  resizeCanvas();
  loadInitialSong();
}

// ----------------------------------------------------------------------------
//  Clavier physique (fondation F2)
//
//  L'icône Bluetooth de la barre reprend le bouton de l'accueil : brancher ou
//  débrancher sans quitter le morceau. Le reste du panneau (liste, diagnostic)
//  reste sur l'accueil.
//
//  Une note jouée sur le clavier branché doit produire le **même** retour que
//  la même touche cliquée à l'écran : elle s'allume et elle sonne
//  (plan/F2 § 7) — sauf en Travail, où le piano de l'utilisateur sonne
//  déjà (voir `echoesPlayedNotes`). Savoir si la note était la bonne appartient
//  au travail guidé de plan/06, et n'est pas décidé ici.
//
//  Différence avec le clic : la touche reste allumée tant que la note est
//  tenue, au lieu de se rallumer pendant 220 ms. Un vrai clavier dit quand on
//  relâche, une souris ne le dit pas.
// ----------------------------------------------------------------------------
function attachSongBluetooth(signal) {
  const button = document.getElementById("songBluetoothBtn");
  if (!button) return;
  button.addEventListener("click", () => toggleBluetooth(), { signal });
  const render = (midiState) => syncBluetoothButton(button, midiState);
  const unsubscribe = midiInput.onStateChange(render);
  signal.addEventListener("abort", unsubscribe, { once: true });
  render(midiInput.state());
}

function attachMidiKeyboard() {
  const session = state;
  session.stopMidi = midiInput.onNote((event) => {
    if (!isRunning() || session.stopped) return;
    if (event.type !== "noteon") {
      releaseKey(event.midi);
      return;
    }
    holdKey(event.midi, event.timestamp);
  });
}

function holdKey(midi, timestamp) {
  const session = state;
  notePlayed(midi, timestamp);
  if (session.pressedKeys.has(midi)) return;
  session.pressedKeys.add(midi);
  scheduleDraw();
  if (!echoesPlayedNotes(session)) return;
  session.audio.playNote(midi).catch((error) => {
    console.error("Impossible de jouer la note reçue du clavier MIDI.", error);
  });
}

// En Travail, la note vient d'un vrai piano : elle a déjà sonné sous les
// doigts. La rejouer ferait entendre la même note deux fois à quelques
// millisecondes d'écart — le doublon est d'autant plus gênant que c'est
// justement le mode où l'application se tait sur la main travaillée
// (`isAudibleNote`). Ne concerne que le clavier physique : une touche cliquée à
// l'écran n'a pas d'autre source de son que l'application.
function echoesPlayedNotes(session) {
  return !session.practice.enabled;
}

function releaseKey(midi) {
  const session = state;
  if (!session.pressedKeys.delete(midi)) return;
  scheduleDraw();
}

function stop() {
  if (!state) return;
  const session = state;

  // 1. Figer la position lue sur le Transport, puis la mémoriser : revenir
  //    dans le mode reprend là où l'utilisateur s'était arrêté. La séance de
  //    travail éventuellement ouverte est refermée ici, jamais laissée en l'air.
  pause({ refresh: false });
  closePracticeLog();
  session.progress.flush();
  saveSettings();
  stopAutoSave();

  // 2. Couper le son (Transport, Part et échantillonneur).
  disposeAudio();

  // 3. Marquer la session morte avant d'annuler ses rappels : les promesses
  //    encore en vol s'arrêteront d'elles-mêmes.
  session.stopped = true;
  cancelPendingFrames(session);
  for (const timer of session.keyPressTimers) clearTimeout(timer);
  session.keyPressTimers.clear();

  // 4. Retirer les écouteurs (canvas, contrôles, window, document), et se
  //    désabonner du clavier physique — qui reste connecté, étant partagé.
  session.stopMidi?.();
  session.stopMidi = null;
  listeners.abort();
  listeners = null;

  // 5. Rendre la scène et masquer les contrôles du mode, sous-mode compris.
  const controls = document.getElementById("songControls");
  if (controls) controls.hidden = true;
  const practiceBar = document.getElementById("practiceBar");
  if (practiceBar) practiceBar.hidden = true;
  document.querySelector(".topbar")?.classList.remove("practice-open");
  container?.replaceChildren();

  container = null;
  canvas = null;
  ctx = null;
  state = null;
}

function cancelPendingFrames(session) {
  for (const frame of [
    session.pendingDraw,
    session.pendingResize,
    session.animationFrame,
  ]) {
    if (frame !== null) cancelAnimationFrame(frame);
  }
  session.pendingDraw = null;
  session.pendingResize = null;
  session.animationFrame = null;
}

// Au démarrage du mode : on charge la bibliothèque puis le morceau retenu ; si
// elle est vide ou introuvable, on retombe sur la démo générée en interne.
async function loadInitialSong() {
  const session = state;
  const saved = loadSettings();

  // La nature de la bibliothèque est décidée avant tout le reste : elle dit
  // quelles entrées peuplent le <select>, et donc lesquelles peuvent être
  // restaurées. Sans demande explicite, c'est le répertoire.
  await loadSongCatalog();
  if (session.stopped) return;
  const requestedIndex = session.requestedFile ? indexOfFile(session.requestedFile) : -1;
  session.libraryKind =
    requestedIndex >= 0 ? kindOf(songAt(requestedIndex)) : "song";

  const hasLibrary = await loadSongLibrary(session.libraryKind);
  if (session.stopped) return;

  // Réglages indépendants du morceau : applicables immédiatement.
  if (saved) {
    if (typeof saved.speed === "number") {
      setSpeed(clampTempoPercent(saved.speed * 100) / 100);
    }
  }

  // Choix du morceau à charger : celui qu'on demande, sinon le dernier ouvert
  // dans cette bibliothèque, sinon sa première entrée.
  const remembered = saved?.library?.[session.libraryKind];
  const rememberedIndex =
    remembered &&
    Number.isInteger(remembered.index) &&
    songAt(remembered.index)?.title === remembered.title &&
    kindOf(songAt(remembered.index)) === session.libraryKind
      ? remembered.index
      : -1;

  let loadedIndex = -1;
  if (requestedIndex >= 0) {
    loadedIndex = requestedIndex;
  } else if (rememberedIndex >= 0) {
    loadedIndex = rememberedIndex;
  } else if (hasLibrary) {
    loadedIndex = visibleEntries[0].index;
  }

  if (loadedIndex >= 0) {
    await selectSong(loadedIndex);
    if (session.stopped) return;
  } else {
    loadDemo();
  }

  // La position de lecture est restaurée après coup — le chargement du morceau
  // (resetForNewSong) remet currentTime à 0 —, et seulement si c'est bien le
  // morceau qu'on avait quitté : la position d'un autre n'a aucun sens ici.
  if (loadedIndex === rememberedIndex && remembered.currentTime > 0) {
    setTime(remembered.currentTime);
  }

  // Le sous-mode Travail est restauré en dernier : ses passages n'existent
  // qu'une fois le morceau chargé (resetForNewSong les a relus).
  if (session.requestedReview) startReview(session.requestedReview);
  else restorePracticeSettings(saved?.practice);

  startAutoSave();
}

function restorePracticeSettings(saved) {
  if (!saved) return;
  const practice = state.practice;
  if (saved.hand === "left" || saved.hand === "right" || saved.hand === "both") {
    practice.hand = saved.hand;
  }
  if (practice.sections.some((section) => section.id === saved.sectionId)) {
    practice.sectionId = saved.sectionId;
  }
  if (saved.enabled) setPracticeEnabled(true);
  else renderPracticeBar();
}
