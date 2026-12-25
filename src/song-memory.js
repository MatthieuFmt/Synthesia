// ============================================================================
//  Mémoire d'un morceau — partie sans interface
//
//  Deux questions que le Travail (`song-practice.js`) ne pose pas :
//    - sait-on jouer le passage sans le voir ? Les notes s'effacent par étapes,
//      puis un essai se juge sans horloge, au tempo de l'utilisateur ;
//    - le sait-on encore plus tard ? Un passage su de mémoire revient à des
//      intervalles qui s'allongent.
//
//  Ni DOM, ni Canvas, ni Tone.js, ni stockage : tout se teste dans Node.
// ============================================================================

// ---- Notes effacées par étapes ----
export const VEIL_NONE = 0;        // toutes les notes
export const VEIL_ALTERNATE = 1;   // une mesure sur deux
export const VEIL_FIRST = 2;       // la première note du passage seulement
export const VEIL_BLACK = 3;       // plus rien

// À partir d'ici, l'écran ne donne plus rien à suivre : on joue de mémoire.
export function isFromMemory(veil) {
  return veil >= VEIL_FIRST;
}

// Un drapeau par note du morceau, calculé une fois par réglage : la boucle de
// rendu ne fait plus que le lire. `measures` : débuts de mesure, triés.
export function hiddenNotes(notes, { veil, startSeconds, endSeconds, firstTime, measures }) {
  const hidden = new Uint8Array(notes.length);
  if (veil === VEIL_NONE) return hidden;

  let measure = 0;
  let firstMeasure = null;
  notes.forEach((note, index) => {
    while (measure < measures.length && measures[measure] <= note.time + 1e-3) measure++;
    const inside = note.time >= startSeconds && note.time < endSeconds;
    if (inside && firstMeasure === null) firstMeasure = measure;

    if (veil === VEIL_BLACK) hidden[index] = 1;
    else if (veil === VEIL_FIRST) hidden[index] = Math.abs(note.time - firstTime) > 0.03 ? 1 : 0;
    else hidden[index] = inside && (measure - firstMeasure) % 2 === 1 ? 1 : 0;
  });
  return hidden;
}

// ----------------------------------------------------------------------------
//  Essai de mémoire : l'ordre des notes, pas leur instant
//
//  Sans rouleau ni accompagnement, personne ne tient un tempo à 0,2 s près
//  pendant un passage entier. On cherche donc le meilleur alignement entre les
//  accords attendus et la suite des notes jouées : hésiter ou ralentir n'est pas
//  une faute, sauter ou se tromper en est une.
//
//  Programmation dynamique : `best[p][g]` = notes justes au mieux avec les `p`
//  premières notes jouées et les `g` premiers accords. Un accord prend une suite
//  de notes voisines, dans n'importe quel ordre, avec un peu de place pour une
//  fausse note au milieu.
//
//  `groups` : { time, midis, notes } (cf. `groupChords`), `played` : { midi, time }
//  dans l'ordre joué, en secondes réelles.
// ----------------------------------------------------------------------------
const SLACK_IN_CHORD = 2;
const SKIP_PLAYED = 255;

function countInGroup(midis, played, from, to) {
  let count = 0;
  for (const midi of midis) {
    for (let index = from; index < to; index++) {
      if (played[index].midi !== midi) continue;
      count++;
      break;
    }
  }
  return count;
}

export function alignRun(groups, played) {
  const width = played.length + 1;
  // Une ligne suffit pour les scores ; seuls les choix servent au retour.
  let previous = new Uint16Array(width);
  let current = new Uint16Array(width);
  const choices = new Uint8Array((groups.length + 1) * width);

  groups.forEach((group, index) => {
    const row = (index + 1) * width;
    const size = group.midis.length;
    const longest = size === 1 ? 1 : Math.min(size + SLACK_IN_CHORD, SKIP_PLAYED - 1);
    const wanted = new Set(group.midis);
    current[0] = 0;
    for (let p = 1; p < width; p++) {
      let best = previous[p]; // accord sauté
      let choice = 0;
      if (current[p - 1] > best) {
        best = current[p - 1]; // note jouée en trop
        choice = SKIP_PLAYED;
      }
      if (wanted.has(played[p - 1].midi)) {
        for (let length = 1; length <= longest && length <= p; length++) {
          const score =
            previous[p - length] + countInGroup(group.midis, played, p - length, p);
          if (score > best) {
            best = score;
            choice = length;
          }
        }
      }
      current[p] = best;
      choices[row + p] = choice;
    }
    [previous, current] = [current, previous];
  });

  // Retour : quelle note jouée revient à quelle note attendue.
  const matches = groups.map(() => new Map()); // midi → rang dans `played`
  const used = new Uint8Array(played.length);
  let g = groups.length;
  let p = played.length;
  while (g > 0 && p > 0) {
    const choice = choices[g * width + p];
    if (choice === 0) {
      g--;
    } else if (choice === SKIP_PLAYED) {
      p--;
    } else {
      for (let index = p - choice; index < p; index++) {
        const { midi } = played[index];
        if (!groups[g - 1].midis.includes(midi) || matches[g - 1].has(midi)) continue;
        matches[g - 1].set(midi, index);
        used[index] = 1;
      }
      p -= choice;
      g--;
    }
  }
  return { matches, used };
}

// Même forme de résultat que `evaluateRun` (song-practice.js), plus le tempo
// moyen tenu, en pourcentage de celui du morceau (`null` si non mesurable).
export function evaluateFreeRun(groups, played, tolerance) {
  const { matches, used } = alignRun(groups, played);
  const verdicts = [];
  const groupOfPlayed = new Map();
  let first = null;
  let last = null;

  groups.forEach((group, index) => {
    for (const note of group.notes) {
      const playedIndex = matches[index].get(note.midi);
      const correct = playedIndex !== undefined;
      verdicts.push({ note, correct });
      if (!correct) continue;
      groupOfPlayed.set(playedIndex, group);
      const anchor = { expected: group.time, played: played[playedIndex].time };
      first ??= anchor;
      last = anchor;
    }
  });

  // Une note en trop n'a pas d'instant dans le morceau : on la situe après la
  // dernière note juste qui la précède.
  const extras = [];
  let where = groups[0]?.time ?? 0;
  played.forEach((note, index) => {
    if (used[index]) where = groupOfPlayed.get(index).time;
    else extras.push({ midi: note.midi, time: where });
  });

  const total = verdicts.length;
  const correct = verdicts.filter((verdict) => verdict.correct).length;
  const allowed = Math.floor(total * tolerance);
  const span = last ? last.played - first.played : 0;
  return {
    verdicts,
    extras,
    total,
    correct,
    missed: total - correct,
    outcome:
      total > 0 && total - correct <= allowed && extras.length <= allowed
        ? "clean"
        : "flawed",
    tempoPercent:
      span > 0 ? Math.round(((last.expected - first.expected) / span) * 100) : null,
  };
}

// ----------------------------------------------------------------------------
//  Révisions espacées
//
//  Personne ne connaît les délais idéaux pour un morceau de piano. Ce qu'on
//  sait : l'écart utile grandit avec la durée visée (Cepeda et al., 2008), et
//  quelques minutes d'écart ne changent rien (Wiseheart et al., 2017). D'où des
//  jours, qui doublent à peu près à chaque réussite.
//
//  `review` = { step, due, last } : `due` et `last` sont des jours AAAA-MM-JJ,
//  qui se comparent comme du texte. `last` = dernière révision faite à l'heure.
// ----------------------------------------------------------------------------
export const REVIEW_INTERVALS_DAYS = [1, 3, 7, 16, 35, 70];
export const REVIEWS_PER_DAY = 3;

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export function addDays(day, count) {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, date + count)).toISOString().slice(0, 10);
}

export function daysBetween(from, to) {
  return Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);
}

export function isDue(review, today) {
  return Boolean(review) && review.due <= today;
}

// La première réussite de mémoire fait entrer le passage dans les révisions.
// Le rejouer avant l'heure ne l'éloigne pas : c'est l'attente qui fait la
// preuve. Le rater le ramène au lendemain, à l'heure ou pas.
export function nextReview(review, clean, today) {
  if (!review) return clean ? { step: 0, due: addDays(today, 1), last: null } : null;
  const last = isDue(review, today) ? today : review.last;
  if (!clean) return { step: 0, due: addDays(today, 1), last };
  if (!isDue(review, today)) return review;
  const step = Math.min(review.step + 1, REVIEW_INTERVALS_DAYS.length - 1);
  return { step, due: addDays(today, REVIEW_INTERVALS_DAYS[step]), last };
}

export function sanitizeReview(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (!Number.isInteger(raw.step) || raw.step < 0) return null;
  if (typeof raw.due !== "string" || !DAY.test(raw.due) || Number.isNaN(Date.parse(raw.due))) {
    return null;
  }
  return {
    step: Math.min(raw.step, REVIEW_INTERVALS_DAYS.length - 1),
    due: raw.due,
    last: typeof raw.last === "string" && DAY.test(raw.last) ? raw.last : null,
  };
}
